import { utimesSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBlockStore, createStuckSnapshotStore } from "../src/core/block-store";
import { resolveConfig } from "../src/core/config";
import { createChangedFileTracker } from "../src/core/gate";
import {
  evaluateCompletion,
  inspectCompletion,
  REVIEW_ARTIFACT_REL,
  readReviewAssessment,
} from "../src/core/harness";
import type { CommandResult, RunCommand } from "../src/core/host";
import type { LogFn, LogLevel } from "../src/core/logger";
import { REVIEW_FRESHNESS_REL } from "../src/core/paths";
import {
  assessReviewContent,
  findUncoveredFiles,
  isDocsOnlyScope,
  normalizeReviewPath,
  REVIEW_MIN_CHARS,
  REVIEW_MIN_WORDS,
  reviewerGateBrief,
  reviewSkeletonPrefill,
  staleReviewMessage,
  templateReviewMessage,
  thinReviewMessage,
} from "../src/core/review";
import type { Config } from "../src/core/types";
import { expectGolden } from "./snapshot";

const GITLESS_RESULT = {
  stdout: "",
  stderr: "not a git repository",
  exitCode: 128,
  timedOut: false,
};

function resolve(raw: Config) {
  return resolveConfig(raw, "/project/.opencode-dev-framework.yml");
}

const REVIEW_BODY =
  "Scope: src/a.ts changed to fix the completion gate test fixture. " +
  "Findings: style-enforcer reported no violations on the changed file; " +
  "test-grounder confirmed the new test fails without the change and passes with it; " +
  "code-reviewer found no correctness defects; pattern-guardian confirmed no new abstractions. " +
  "Resolution: all findings addressed and the gate suite is green.";

describe("assessReviewContent", () => {
  it("reports empty for blank content", () => {
    expect(assessReviewContent("  \n")).toBe("empty");
  });

  it("reports thin for checkbox notes", () => {
    expect(assessReviewContent("looks good")).toBe("thin");
    expect(assessReviewContent("done")).toBe("thin");
    expect(assessReviewContent("reviewed")).toBe("thin");
  });

  it("reports thin when either floor is missed", () => {
    // Long single token: chars pass, words fail.
    expect(assessReviewContent(`${"a".repeat(REVIEW_MIN_CHARS + 50)}`)).toBe("thin");
    // Many tiny words: words pass, chars fail.
    expect(
      assessReviewContent(
        Array(REVIEW_MIN_WORDS + 5)
          .fill("ok")
          .join(" "),
      ),
    ).toBe("thin");
  });

  it("reports present for a substantive review", () => {
    expect(REVIEW_BODY.length).toBeGreaterThan(REVIEW_MIN_CHARS);
    expect(assessReviewContent(REVIEW_BODY)).toBe("present");
  });

  it("reports template for unfinished markers even in long content", () => {
    expect(assessReviewContent(`${REVIEW_BODY} TODO: double-check the edge case`)).toBe("template");
    expect(assessReviewContent(`${REVIEW_BODY} TBD on the second finding`)).toBe("template");
    expect(assessReviewContent(`${REVIEW_BODY} FIXME later`)).toBe("template");
    expect(assessReviewContent(`${REVIEW_BODY}\nFindings: placeholder`)).toBe("template");
    expect(assessReviewContent(`${REVIEW_BODY}\nNotes: placeholder`)).toBe("template");
    expect(assessReviewContent(`${REVIEW_BODY}\nPlaceholder: summarize findings`)).toBe("template");
    expect(assessReviewContent(`${REVIEW_BODY}\n<placeholder>`)).toBe("template");
  });

  it("allows placeholder as ordinary meta-vocabulary in a substantive review", () => {
    expect(
      assessReviewContent(
        `${REVIEW_BODY} The .dev-framework/rules/.gitkeep file is an empty placeholder ` +
          "that keeps the directory present; it is not unfinished review content.",
      ),
    ).toBe("present");
    expect(
      assessReviewContent(
        `${REVIEW_BODY} Removed the old "Placeholder:" marker from the template as part of ` +
          "the cleanup; no unfinished scaffolding remains.",
      ),
    ).toBe("present");
  });

  it("reports template for an unfilled checklist", () => {
    const checklist =
      "- [ ] scope reviewed in depth and breadth across the changed files\n" +
      "- [ ] findings recorded with evidence and resolutions for each one\n" +
      "- [ ] resolutions verified by re-running the full gate suite until green\n" +
      "filler ".repeat(20);
    expect(assessReviewContent(checklist)).toBe("template");
  });

  it("reports present for a checked checklist with substance", () => {
    const checked = `${REVIEW_BODY}\n- [x] scope\n- [x] findings\n- [x] resolutions`;
    expect(assessReviewContent(checked)).toBe("present");
  });

  it("pins the message contracts", () => {
    expect(thinReviewMessage(["src/a.ts"])).toContain(`${REVIEW_MIN_CHARS}`);
    expect(thinReviewMessage(["src/a.ts"])).toContain("has no substance");
    expect(templateReviewMessage(["src/a.ts"])).toContain("placeholders");
    for (const message of [
      thinReviewMessage(["src/a.ts"]),
      templateReviewMessage(["src/a.ts"]),
      staleReviewMessage(["src/a.ts"], ["src/a.ts"]),
    ]) {
      expect(message).toContain("reuse that report");
      expect(message).toContain("only re-run what your fixes invalidate");
      expect(message).toContain("call `dev_framework_verify`");
      expect(message).toContain("instead of predicting the next idle evaluation");
    }
    // Constitution-agnostic: no citation of bundled rule text that a
    // superseded constitution may not contain.
    expect(thinReviewMessage(["src/a.ts"])).not.toContain("40-delegation");
    expect(templateReviewMessage(["src/a.ts"])).not.toContain("40-delegation");
    const temporal = staleReviewMessage(["src/a.ts"], []);
    expect(temporal).toContain("not written after");
    expect(temporal).not.toContain("Not mentioned:");
    expect(temporal).not.toContain("does not cover");
  });
});

describe("reviewSkeletonPrefill", () => {
  it("names exactly the coverable candidates in Scope", () => {
    const prefill = reviewSkeletonPrefill(["src/a.ts", "preflight.md"]);
    expect(prefill).toContain("`src/a.ts`");
    expect(prefill).toContain("`preflight.md`");
    expect(prefill).not.toContain(".dev-framework/review.md");
  });

  it("grades template on verbatim copy even with a long file list", () => {
    const files = Array.from({ length: 30 }, (_, i) => `src/file-${i}.ts`);
    const prefill = reviewSkeletonPrefill(files);
    for (const file of files) expect(prefill).toContain(`\`${file}\``);
    expect(assessReviewContent(prefill)).toBe("template");
  });

  it("matches the golden two-file skeleton", () => {
    expectGolden(
      reviewSkeletonPrefill(["src/a.ts", "preflight.md"]),
      "review/skeleton-two-files.txt",
    );
  });

  it("matches the golden thirty-file skeleton", () => {
    const files = Array.from({ length: 30 }, (_, i) => `src/file-${i}.ts`);
    expectGolden(reviewSkeletonPrefill(files), "review/skeleton-thirty-files.txt");
  });

  it("keeps instructional prose free of accidental tripwires", () => {
    const prefill = reviewSkeletonPrefill(["src/a.ts"]);
    const prose = prefill.replaceAll("[ ]", "").replaceAll("`src/a.ts`", "file");
    for (const word of [
      "todo",
      "tbd",
      "fixme",
      "xxx",
      "lorem ipsum",
      "[insert",
      "fill in",
      "unfilled",
    ]) {
      expect(prose.toLowerCase()).not.toContain(word);
    }
    expect(prose.toLowerCase()).not.toMatch(
      /placeholder\s+(text|content|scope|findings?|resolutions?|summary)/,
    );
  });
});

describe("findUncoveredFiles", () => {
  it("covers files named by relative path", () => {
    expect(
      findUncoveredFiles("Scope: changed src/a.ts and src/b.ts.", ["src/a.ts", "src/b.ts"]),
    ).toEqual([]);
  });

  it("covers files named by absolute path", () => {
    expect(findUncoveredFiles("Scope: changed /project/src/a.ts.", ["src/a.ts"])).toEqual([]);
  });

  it("reports files the review never mentions", () => {
    expect(findUncoveredFiles(REVIEW_BODY, ["src/a.ts", "src/b.ts"])).toEqual(["src/b.ts"]);
  });

  it("does not let b-a.ts cover a.ts", () => {
    expect(findUncoveredFiles("Scope: changed src/b-a.ts.", ["src/a.ts"])).toEqual(["src/a.ts"]);
  });

  it("does not let a.tsx cover a.ts", () => {
    expect(findUncoveredFiles("Scope: changed src/a.tsx.", ["src/a.ts"])).toEqual(["src/a.ts"]);
  });

  it("matches case-sensitively like the filesystem", () => {
    expect(findUncoveredFiles("Scope: changed src/A.ts.", ["src/a.ts"])).toEqual(["src/a.ts"]);
  });

  it("pins the stale message contract", () => {
    const message = staleReviewMessage(["src/a.ts", "src/b.ts"], ["src/b.ts"]);
    expect(message).toContain("stale");
    expect(message).toContain("src/b.ts");
    expect(message).toContain("naming every file");
    expect(message).not.toContain("40-delegation");
  });
});

describe("normalizeReviewPath", () => {
  it("relativizes absolute paths under the directory", () => {
    expect(normalizeReviewPath("/project/src/a.ts", "/project")).toBe("src/a.ts");
  });

  it("leaves repo-relative and outside paths alone, normalizing separators", () => {
    expect(normalizeReviewPath("src\\a.ts", "/project")).toBe("src/a.ts");
    expect(normalizeReviewPath("src/a.ts", "/project")).toBe("src/a.ts");
    expect(normalizeReviewPath("/elsewhere/a.ts", "/project")).toBe("/elsewhere/a.ts");
  });

  it("collapses dot and dot-dot spellings", () => {
    expect(normalizeReviewPath("././src/a.ts", "/project")).toBe("src/a.ts");
    expect(normalizeReviewPath("sub/../src/a.ts", "/project")).toBe("src/a.ts");
    expect(normalizeReviewPath("/project/./src/../src/a.ts", "/project")).toBe("src/a.ts");
  });
});

describe("review substance at the gate", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "df-review-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function stubRun(resultFor: (command: string[]) => Partial<CommandResult> = () => ({})) {
    const run: RunCommand = async (command) => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      ...resultFor(command),
    });
    return { run };
  }

  const GITLESS_PASS = (cmd: string[]) =>
    cmd[0] === "git" ? { stderr: "not a git repository", exitCode: 128 } : {};

  function makeDeps(raw: Config) {
    const { run } = stubRun(GITLESS_PASS);
    const entries: { level: LogLevel; message: string }[] = [];
    const log: LogFn = async (level, message) => {
      entries.push({ level, message });
    };
    const tracker = createChangedFileTracker();
    tracker.add("src/a.ts");
    return {
      entries,
      deps: {
        run,
        config: resolve(raw),
        directory: dir,
        sessionID: "s1",
        tracker,
        blockCounts: createBlockStore(undefined),
        stuckSnapshots: createStuckSnapshotStore(undefined),
        log,
      },
    };
  }

  async function writeReview(content: string) {
    await mkdir(dirname(join(dir, REVIEW_ARTIFACT_REL)), { recursive: true });
    await writeFile(join(dir, REVIEW_ARTIFACT_REL), content);
  }

  const GREEN = {
    profile: "standard",
    commands: { typecheck: "true", test: "true" },
  } as const;

  it("blocks a thin review with reason review", async () => {
    await writeReview("looks good");
    const { deps } = makeDeps(GREEN);
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision === "blocked") {
      expect(verdict.reason).toBe("review");
      expect(verdict.summary).toContain("has no substance");
    }
  });

  it("blocks a template review and names placeholders", async () => {
    await writeReview(`${REVIEW_BODY} TODO: verify the edge case`);
    const { deps } = makeDeps(GREEN);
    const inspection = await inspectCompletion({
      run: deps.run,
      config: deps.config,
      directory: deps.directory,
      trackerFiles: ["src/a.ts"],
    });
    expect(inspection.ok).toBe(false);
    expect(inspection.reviewState).toBe("template");
    expect(inspection.summary).toContain("placeholders");
  });

  it("keeps short template diagnostics concise", async () => {
    await writeReview("TODO: looks good");
    const { deps } = makeDeps(GREEN);
    const inspection = await inspectCompletion({
      run: deps.run,
      config: deps.config,
      directory: deps.directory,
      trackerFiles: ["src/a.ts", "src/b.ts"],
    });
    expect(inspection.reviewState).toBe("template");
    expect(inspection.summary).toContain("placeholders");
    expect(inspection.summary).not.toContain("Additional artifact problems:");
  });

  it("reports placeholders, missing coverage, and staleness together", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    const sourceA = join(dir, "src/a.ts");
    const sourceB = join(dir, "src/b.ts");
    await writeFile(sourceA, "export const a = true;\n");
    await writeFile(sourceB, "export const b = true;\n");
    await writeReview(`${REVIEW_BODY} TODO: record the final reviewer result.`);
    const review = join(dir, REVIEW_ARTIFACT_REL);
    const old = new Date("2026-01-01T00:00:00Z");
    const recent = new Date("2026-01-02T00:00:00Z");
    await utimes(review, old, old);
    await utimes(sourceA, recent, recent);
    await utimes(sourceB, recent, recent);

    const { deps } = makeDeps(GREEN);
    const inspection = await inspectCompletion({
      run: deps.run,
      config: deps.config,
      directory: deps.directory,
      trackerFiles: ["src/a.ts", "src/b.ts"],
    });
    expect(inspection.reviewState).toBe("template");
    expect(inspection.summary).toContain("placeholders");
    expect(inspection.summary).toContain("Additional artifact problems:");
    expect(inspection.summary).toMatch(/Not mentioned:\n\s+- src\/b\.ts/);
    expect(inspection.summary).toContain("not written after");
    expect(inspection.summary.match(/Before declaring done/g)).toHaveLength(1);
  });

  it("reports stale coverage and temporal freshness together", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    const sourceA = join(dir, "src/a.ts");
    const sourceB = join(dir, "src/b.ts");
    await writeFile(sourceA, "export const a = true;\n");
    await writeFile(sourceB, "export const b = true;\n");
    await writeReview(REVIEW_BODY);
    const review = join(dir, REVIEW_ARTIFACT_REL);
    const old = new Date("2026-01-01T00:00:00Z");
    const recent = new Date("2026-01-02T00:00:00Z");
    await utimes(review, old, old);
    await utimes(sourceA, recent, recent);
    await utimes(sourceB, recent, recent);

    const { deps } = makeDeps(GREEN);
    const inspection = await inspectCompletion({
      run: deps.run,
      config: deps.config,
      directory: deps.directory,
      trackerFiles: ["src/a.ts", "src/b.ts"],
    });
    expect(inspection.reviewState).toBe("stale");
    expect(inspection.summary).toMatch(/Not mentioned:\n\s+- src\/b\.ts/);
    expect(inspection.summary).toContain("not written after");
    expect(inspection.summary.match(/Before declaring done/g)).toHaveLength(1);
  });

  it("passes a substantive review", async () => {
    await writeReview(REVIEW_BODY);
    const { deps } = makeDeps(GREEN);
    expect((await evaluateCompletion(deps)).decision).toBe("pass");
  });

  it("blocks a substantive review of the wrong task as stale", async () => {
    await writeReview(REVIEW_BODY);
    const { deps } = makeDeps(GREEN);
    deps.tracker.add("src/b.ts");
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision === "blocked") {
      expect(verdict.reason).toBe("review");
      expect(verdict.summary).toContain("stale");
      expect(verdict.summary).toContain("src/b.ts");
    }
    const inspection = await inspectCompletion({
      run: deps.run,
      config: deps.config,
      directory: deps.directory,
      trackerFiles: ["src/a.ts", "src/b.ts"],
    });
    expect(inspection.reviewState).toBe("stale");
  });

  it("passes when the review names every changed file", async () => {
    await writeReview(
      `${REVIEW_BODY} Also covered: src/b.ts was a one-line import fix, reviewed alongside.`,
    );
    const { deps } = makeDeps(GREEN);
    deps.tracker.add("src/b.ts");
    expect((await evaluateCompletion(deps)).decision).toBe("pass");
  });

  it("blocks when a same-file review predates the latest edit", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    const source = join(dir, "src/a.ts");
    const review = join(dir, REVIEW_ARTIFACT_REL);
    await writeFile(source, "export const after = true;\n");
    await writeReview(REVIEW_BODY);
    const old = new Date("2026-01-01T00:00:00Z");
    const recent = new Date("2026-01-02T00:00:00Z");
    await utimes(review, old, old);
    await utimes(source, recent, recent);

    const { deps } = makeDeps(GREEN);
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision === "blocked") {
      expect(verdict.reason).toBe("review");
      expect(verdict.summary).toContain("stale");
      expect(verdict.summary).toContain("not written after");
    }
  });

  it("keeps a fresh review fresh when a gate command only touches a covered file", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    const source = join(dir, "src/a.ts");
    await writeFile(source, "export const a = 1;\n");
    await writeReview(REVIEW_BODY);
    const old = new Date("2026-01-01T00:00:00Z");
    const recent = new Date("2026-01-02T00:00:00Z");
    const touched = new Date("2026-01-03T00:00:00Z");
    await utimes(source, old, old);
    await utimes(join(dir, REVIEW_ARTIFACT_REL), recent, recent);
    let gateRan = false;
    const run: RunCommand = async (command) => {
      if (command[0] === "git") return GITLESS_RESULT;
      gateRan = true;
      utimesSync(source, touched, touched); // identical bytes, new mtime
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };
    const inspection = await inspectCompletion({
      run,
      config: resolve(GREEN),
      directory: dir,
      trackerFiles: ["src/a.ts"],
    });
    expect(gateRan).toBe(true);
    expect(inspection.reviewState).toBe("present");
    expect(inspection.ok).toBe(true);
  });

  it("keeps a fresh review fresh across an identical-content touch between evaluations", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    const source = join(dir, "src/a.ts");
    await writeFile(source, "export const a = 1;\n");
    await writeReview(REVIEW_BODY);
    const old = new Date("2026-01-01T00:00:00Z");
    const recent = new Date("2026-01-02T00:00:00Z");
    const touched = new Date("2026-01-03T00:00:00Z");
    await utimes(source, old, old);
    await utimes(join(dir, REVIEW_ARTIFACT_REL), recent, recent);
    const run: RunCommand = async (command) =>
      command[0] === "git"
        ? GITLESS_RESULT
        : { stdout: "", stderr: "", exitCode: 0, timedOut: false };

    const first = await inspectCompletion({
      run,
      config: resolve(GREEN),
      directory: dir,
      trackerFiles: ["src/a.ts"],
    });
    expect(first.reviewState).toBe("present");
    expect(first.ok).toBe(true);

    // Same bytes, newer mtime: e.g. a scanner's git reset --hard rewrote the
    // worktree between evaluations. Content identity still proves freshness.
    await utimes(source, touched, touched);
    const second = await inspectCompletion({
      run,
      config: resolve(GREEN),
      directory: dir,
      trackerFiles: ["src/a.ts"],
    });
    expect(second.reviewState).toBe("present");
    expect(second.ok).toBe(true);
  });

  it("still treats a content change during the gate as staleness", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    const source = join(dir, "src/a.ts");
    await writeFile(source, "export const a = 1;\n");
    await writeReview(REVIEW_BODY);
    const old = new Date("2026-01-01T00:00:00Z");
    const recent = new Date("2026-01-02T00:00:00Z");
    const touched = new Date("2026-01-03T00:00:00Z");
    await utimes(source, old, old);
    await utimes(join(dir, REVIEW_ARTIFACT_REL), recent, recent);
    const run: RunCommand = async (command) => {
      if (command[0] === "git") return GITLESS_RESULT;
      writeFileSync(source, "export const a = 2;\n");
      utimesSync(source, touched, touched);
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };
    const inspection = await inspectCompletion({
      run,
      config: resolve(GREEN),
      directory: dir,
      trackerFiles: ["src/a.ts"],
    });
    expect(inspection.reviewState).toBe("stale");
    expect(inspection.ok).toBe(false);
  });

  it("invalidates a recorded fresh review when a covered file's content changes", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    const source = join(dir, "src/a.ts");
    await writeFile(source, "export const a = 1;\n");
    await writeReview(REVIEW_BODY);
    const old = new Date("2026-01-01T00:00:00Z");
    const recent = new Date("2026-01-02T00:00:00Z");
    const touched = new Date("2026-01-03T00:00:00Z");
    await utimes(source, old, old);
    await utimes(join(dir, REVIEW_ARTIFACT_REL), recent, recent);
    const run: RunCommand = async (command) =>
      command[0] === "git"
        ? GITLESS_RESULT
        : { stdout: "", stderr: "", exitCode: 0, timedOut: false };

    const first = await inspectCompletion({
      run,
      config: resolve(GREEN),
      directory: dir,
      trackerFiles: ["src/a.ts"],
    });
    expect(first.ok).toBe(true);

    await writeFile(source, "export const a = 2;\n");
    await utimes(source, touched, touched);
    const second = await inspectCompletion({
      run,
      config: resolve(GREEN),
      directory: dir,
      trackerFiles: ["src/a.ts"],
    });
    expect(second.reviewState).toBe("stale");
    expect(second.ok).toBe(false);
  });

  it("falls back to mtime freshness when the freshness record is corrupt", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    const source = join(dir, "src/a.ts");
    await writeFile(source, "export const a = 1;\n");
    await writeReview(REVIEW_BODY);
    const recent = new Date("2026-01-02T00:00:00Z");
    const touched = new Date("2026-01-03T00:00:00Z");
    await utimes(source, touched, touched);
    await utimes(join(dir, REVIEW_ARTIFACT_REL), recent, recent);
    await writeFile(join(dir, REVIEW_FRESHNESS_REL), "{not json");
    const run: RunCommand = async (command) =>
      command[0] === "git"
        ? GITLESS_RESULT
        : { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    const inspection = await inspectCompletion({
      run,
      config: resolve(GREEN),
      directory: dir,
      trackerFiles: ["src/a.ts"],
    });
    expect(inspection.reviewState).toBe("stale");
    expect(inspection.ok).toBe(false);
  });

  it("does not record freshness for an aborted assessment", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src/a.ts"), "export const a = 1;\n");
    await writeReview(REVIEW_BODY);
    const old = new Date("2026-01-01T00:00:00Z");
    const recent = new Date("2026-01-02T00:00:00Z");
    await utimes(join(dir, "src/a.ts"), old, old);
    await utimes(join(dir, REVIEW_ARTIFACT_REL), recent, recent);
    const controller = new AbortController();
    controller.abort();
    expect((await readReviewAssessment(dir, ["src/a.ts"], controller.signal)).state).toBe(
      "present",
    );
    await expect(stat(join(dir, REVIEW_FRESHNESS_REL))).rejects.toThrow();
  });

  it("keeps a fresh review passing when the freshness record cannot be written", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src/a.ts"), "export const a = 1;\n");
    await writeReview(REVIEW_BODY);
    const old = new Date("2026-01-01T00:00:00Z");
    const recent = new Date("2026-01-02T00:00:00Z");
    await utimes(join(dir, "src/a.ts"), old, old);
    await utimes(join(dir, REVIEW_ARTIFACT_REL), recent, recent);
    // A directory at the record path makes the best-effort write fail.
    await mkdir(join(dir, REVIEW_FRESHNESS_REL), { recursive: true });
    const run: RunCommand = async (command) =>
      command[0] === "git"
        ? GITLESS_RESULT
        : { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    const inspection = await inspectCompletion({
      run,
      config: resolve(GREEN),
      directory: dir,
      trackerFiles: ["src/a.ts"],
    });
    expect(inspection.reviewState).toBe("present");
    expect(inspection.ok).toBe(true);
  });

  it("passes when the review is newer than every existing covered edit", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    const source = join(dir, "src/a.ts");
    const review = join(dir, REVIEW_ARTIFACT_REL);
    await writeFile(source, "export const before = true;\n");
    await writeReview(REVIEW_BODY);
    const old = new Date("2026-01-01T00:00:00Z");
    const recent = new Date("2026-01-02T00:00:00Z");
    await utimes(source, old, old);
    await utimes(review, recent, recent);

    const { deps } = makeDeps(GREEN);
    expect((await evaluateCompletion(deps)).decision).toBe("pass");
  });

  it("accepts equal review and edit timestamps on coarse filesystems", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    const source = join(dir, "src/a.ts");
    const review = join(dir, REVIEW_ARTIFACT_REL);
    await writeFile(source, "export const sameTick = true;\n");
    await writeReview(REVIEW_BODY);
    const same = new Date("2026-01-01T00:00:00Z");
    await utimes(source, same, same);
    await utimes(review, same, same);

    const { deps } = makeDeps(GREEN);
    expect((await evaluateCompletion(deps)).decision).toBe("pass");
  });

  it("accepts absolute paths in the review for relative changed files", async () => {
    await writeReview(REVIEW_BODY.replaceAll("src/a.ts", `${dir}/src/a.ts`));
    const { deps } = makeDeps(GREEN);
    expect((await evaluateCompletion(deps)).decision).toBe("pass");
  });

  it("does not demand the review mention itself", async () => {
    await writeReview(REVIEW_BODY);
    const { deps } = makeDeps(GREEN);
    deps.tracker.add(REVIEW_ARTIFACT_REL);
    expect((await evaluateCompletion(deps)).decision).toBe("pass");
  });

  it("does not demand the review mention the plugin runtime snapshot", async () => {
    await writeReview(REVIEW_BODY);
    const { deps } = makeDeps(GREEN);
    deps.tracker.add(".dev-framework/runtime-status.json");
    expect((await evaluateCompletion(deps)).decision).toBe("pass");
  });

  it("warns and passes on stale reviews in advisory", async () => {
    await writeReview(REVIEW_BODY);
    const { deps, entries } = makeDeps({ ...GREEN, profile: "advisory" });
    deps.tracker.add("src/b.ts");
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("pass");
    if (verdict.decision === "pass") {
      expect(verdict.note).toContain("stale");
    }
    expect(entries.some((e) => e.level === "error" && e.message.includes("advisory"))).toBe(true);
  });

  it("tracks stale and thin as distinct stuck signatures", async () => {
    await writeReview("looks good");
    const first = makeDeps(GREEN);
    expect((await evaluateCompletion(first.deps)).decision).toBe("blocked");
    expect((await first.deps.stuckSnapshots.get("s1"))?.repeats).toBe(0);
    // Same changed files, but the review graduates from thin to
    // substantive-yet-wrong-task: still blocked, but a different signature,
    // so the no-progress streak resets instead of counting a repeat.
    await writeReview(REVIEW_BODY.replaceAll("src/a.ts", "src/z.ts"));
    const second = makeDeps(GREEN);
    second.deps.blockCounts = first.deps.blockCounts;
    second.deps.stuckSnapshots = first.deps.stuckSnapshots;
    expect((await evaluateCompletion(second.deps)).decision).toBe("blocked");
    expect((await second.deps.stuckSnapshots.get("s1"))?.repeats).toBe(0);
  });

  it("warns and passes on thin reviews in advisory", async () => {
    await writeReview("looks good");
    const { deps, entries } = makeDeps({ ...GREEN, profile: "advisory" });
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("pass");
    if (verdict.decision === "pass") {
      expect(verdict.note).toContain("has no substance");
    }
    expect(entries.some((e) => e.level === "error" && e.message.includes("advisory"))).toBe(true);
  });

  it("tells the lead to reuse fresh reports when the review is missing", async () => {
    const { deps } = makeDeps(GREEN);
    const inspection = await inspectCompletion({
      run: deps.run,
      config: deps.config,
      directory: deps.directory,
      trackerFiles: ["src/a.ts"],
    });
    expect(inspection.reviewState).toBe("missing");
    expect(inspection.summary).toContain("reuse that report");
  });

  it("tracks thin and missing as distinct stuck signatures", async () => {
    // Two identical missing evaluations: one investigate cycle tolerated.
    const first = makeDeps(GREEN);
    expect((await evaluateCompletion(first.deps)).decision).toBe("blocked");
    expect((await evaluateCompletion(first.deps)).decision).toBe("blocked");
    expect((await first.deps.stuckSnapshots.get("s1"))?.repeats).toBe(1);

    // Progress (a thin review where none existed) resets the streak even
    // though the verdict is still blocked.
    await writeReview("looks good");
    const second = makeDeps(GREEN);
    second.deps.blockCounts = first.deps.blockCounts;
    second.deps.stuckSnapshots = first.deps.stuckSnapshots;
    expect((await evaluateCompletion(second.deps)).decision).toBe("blocked");
    expect((await second.deps.stuckSnapshots.get("s1"))?.repeats).toBe(0);
  });
});

describe("reviewerGateBrief (plan 33 WP-12)", () => {
  it("strips the skeleton prefill but keeps the gate diagnostics", () => {
    const brief = reviewerGateBrief(
      `opencode-dev-framework completion gate — the peer-review artifact is missing.\n\nWorking-tree changed files:\n  - src/a.ts\n\n${reviewSkeletonPrefill(["src/a.ts"])}`,
    );
    expect(brief).toContain("peer-review artifact is missing");
    expect(brief).toContain("src/a.ts");
    expect(brief).not.toContain("Suggested review skeleton");
    expect(brief).not.toContain("Review battery");
  });

  it("passes messages without a skeleton through unchanged", () => {
    expect(reviewerGateBrief("gate red: test failed")).toBe("gate red: test failed");
    expect(reviewerGateBrief("")).toBe("");
  });

  it("emits lint-clean markdown (blank lines around headings)", () => {
    const skeleton = reviewSkeletonPrefill(["src/a.ts"]);
    // MD022/MD032: headings must be surrounded by blank lines so a verbatim
    // copy does not fail the repo's own `lint:md`.
    expect(skeleton).toContain(
      "## Scope (this session) — candidates, not ground truth: confirm, add, or remove\n\n- `src/a.ts`",
    );
    expect(skeleton).toContain("## Review battery\n\n- [ ] pattern-guardian");
    expect(skeleton).toContain("## Verification\n\n- `<command>`");
  });
});

describe("isDocsOnlyScope", () => {
  it("is true for framework-owned mirrors", () => {
    expect(
      isDocsOnlyScope([
        ".opencode/agents/code-reviewer.md",
        ".opencode/skills/project-config/SKILL.md",
        ".dsh/skills/project-config/SKILL.md",
        ".dev-framework/review.md",
      ]),
    ).toBe(true);
  });

  it("is true for prose plus gitignore", () => {
    expect(isDocsOnlyScope(["README.md", ".gitignore", "docs/plan.md"])).toBe(true);
  });

  it("is true for an empty scope", () => {
    expect(isDocsOnlyScope([])).toBe(true);
  });

  it("is false when product code is present", () => {
    expect(isDocsOnlyScope([".opencode/agents/code-reviewer.md", "src/core/gate.ts"])).toBe(false);
    expect(isDocsOnlyScope(["scripts/smoke-review.mjs"])).toBe(false);
  });

  it("normalizes aliased paths before classifying framework files", () => {
    expect(isDocsOnlyScope([".opencode/agents/helper.ts"])).toBe(true);
    expect(isDocsOnlyScope(["././.opencode/agents/helper.ts"])).toBe(true);
    expect(isDocsOnlyScope([".opencode/../src/core/gate.ts"])).toBe(false);
  });
});
