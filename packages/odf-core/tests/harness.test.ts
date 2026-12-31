import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Finding, findingKey } from "../src/core/attribution";
import { createBlockStore, createStuckSnapshotStore } from "../src/core/block-store";
import { sessionVerifyCache } from "../src/core/commands";
import { resolveConfig } from "../src/core/config";
import { createChangedFileTracker } from "../src/core/gate";
import {
  artifactState,
  artifactStateFirst,
  coverableChangedFiles,
  createFailureMemo,
  createPassCache,
  evaluateCompletion,
  filterGateIgnored,
  formatAttributionHints,
  gitChangedFiles,
  inspectCompletion,
  LEGACY_PREFLIGHT_ARTIFACT_REL,
  LEGACY_REVIEW_ARTIFACT_REL,
  matchGateIgnore,
  mergeChangedFiles,
  type PassCache,
  PREFLIGHT_ARTIFACT_REL,
  parseGitStatusPorcelain,
  preflightBlockReason,
  preflightCheckNeeded,
  REVIEW_ARTIFACT_REL,
  readReviewState,
} from "../src/core/harness";
import type { CommandResult, RunCommand, RunCommandOptions } from "../src/core/host";
import type { LogFn, LogLevel } from "../src/core/logger";
import { REVIEW_FRESHNESS_REL } from "../src/core/paths";
import { continuationMessage } from "../src/core/run-hooks";
import type { Config } from "../src/core/types";
import type { EnforceableSnapshot } from "../src/core/weakening.js";
import { expectGolden } from "./snapshot";

function resolve(raw: Config) {
  return resolveConfig(raw, "/project/.opencode-dev-framework.yml");
}

/**
 * Substantive review body (plan 17 §3): over both floors
 * (`REVIEW_MIN_CHARS` / `REVIEW_MIN_WORDS`) with no template
 * markers. Short bodies like "done" now correctly fail.
 */
const REVIEW_BODY =
  "Scope: src/a.ts changed to fix the completion gate test fixture. " +
  "Findings: style-enforcer reported no violations on the changed file; " +
  "test-grounder confirmed the new test fails without the change and passes with it; " +
  "code-reviewer found no correctness defects; pattern-guardian confirmed no new abstractions. " +
  "Resolution: all findings addressed and the gate suite is green.";

interface RunCall {
  command: string[];
  options?: RunCommandOptions;
}

/**
 * Filesystem rendezvous for fingerprint race tests (plan 33 WP-11): null
 * by default (every existing test passes through untouched); armed by a
 * single test to park one `stat`/`readFile` while a mutation lands.
 */
const fpGate = vi.hoisted(() => ({
  gate: null as null | ((path: string, op: "stat" | "readFile" | "writeFile") => Promise<void>),
  failReads: new Set<string>(),
  failWrites: new Set<string>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const passthrough = (
    fn: (...args: unknown[]) => Promise<unknown>,
    op: "stat" | "readFile" | "writeFile",
  ) => {
    return async (...args: unknown[]) => {
      const gate = fpGate.gate;
      // The plan-33 rendezvous gates reads only: gating writes would park
      // the very mutation a test stages mid-read (self-deadlock).
      if (op !== "writeFile" && gate !== null && typeof args[0] === "string") {
        await gate(args[0], op);
      }
      if (typeof args[0] === "string" && fpGate.failReads.has(args[0])) {
        throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
      }
      if (op === "writeFile" && typeof args[0] === "string" && fpGate.failWrites.has(args[0])) {
        throw Object.assign(new Error("simulated ENOSPC"), { code: "ENOSPC" });
      }
      return fn(...args);
    };
  };
  return {
    ...original,
    stat: passthrough(
      original.stat as (...args: unknown[]) => Promise<unknown>,
      "stat",
    ) as typeof original.stat,
    readFile: passthrough(
      original.readFile as (...args: unknown[]) => Promise<unknown>,
      "readFile",
    ) as typeof original.readFile,
    writeFile: passthrough(
      original.writeFile as (...args: unknown[]) => Promise<unknown>,
      "writeFile",
    ) as typeof original.writeFile,
  };
});

/** Reset the fingerprint rendezvous between tests: the mock wraps every
 * stat/readFile in this file, so armed state must never leak past its test. */
afterEach(() => {
  fpGate.gate = null;
  fpGate.failReads.clear();
  fpGate.failWrites.clear();
});

/** Stubbed runner; `resultFor` customizes results per command. */
function stubRun(resultFor: (command: string[]) => Partial<CommandResult> = () => ({})) {
  const calls: RunCall[] = [];
  const run: RunCommand = async (command, options) => {
    calls.push({ command, options });
    return { stdout: "", stderr: "", exitCode: 0, timedOut: false, ...resultFor(command) };
  };
  return { calls, run };
}

interface LogEntry {
  level: LogLevel;
  message: string;
  extra?: Record<string, unknown>;
}

function stubLog() {
  const entries: LogEntry[] = [];
  const log: LogFn = async (level, message, extra) => {
    entries.push({ level, message, extra });
  };
  return { entries, log };
}

const NO_GIT = () => ({ stderr: "not a git repository", exitCode: 128 });

/** Default stub: git fails (no work tree), everything else passes. */
const GITLESS_PASS = (cmd: string[]) => (cmd[0] === "git" ? NO_GIT() : {});

/** Stub where the `false` binary fails (mimics /bin/false). */
const FAIL_FALSE = (cmd: string[]) => {
  if (cmd[0] === "git") return NO_GIT();
  if (cmd[0] === "false") return { exitCode: 1 };
  return {};
};

describe("artifactState", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "df-harness-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reports missing for absent files", async () => {
    expect(await artifactState(dir, "nope.md")).toBe("missing");
  });

  it("reports empty for blank files", async () => {
    await writeFile(join(dir, "blank.md"), "  \n");
    expect(await artifactState(dir, "blank.md")).toBe("empty");
  });

  it("reports present for non-trivial files", async () => {
    await writeFile(join(dir, "full.md"), "findings here");
    expect(await artifactState(dir, "full.md")).toBe("present");
  });
});

describe("dual-home artifacts (neutral home with legacy fallback)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "df-harness-dual-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeLegacyReview(content: string) {
    await mkdir(dirname(join(dir, LEGACY_REVIEW_ARTIFACT_REL)), { recursive: true });
    await writeFile(join(dir, LEGACY_REVIEW_ARTIFACT_REL), content);
  }

  async function writeNewReview(content: string) {
    await mkdir(dirname(join(dir, REVIEW_ARTIFACT_REL)), { recursive: true });
    await writeFile(join(dir, REVIEW_ARTIFACT_REL), content);
  }

  it("reads a legacy-home review when no new review exists", async () => {
    await writeLegacyReview(`${REVIEW_BODY}\n`);
    expect(await readReviewState(dir, [])).toBe("present");
  });

  it("prefers the new home when both reviews exist", async () => {
    await writeLegacyReview(`${REVIEW_BODY}\n`);
    await writeNewReview("short");
    expect(await readReviewState(dir, [])).toBe("thin");
  });

  it("uses the selected new-path review's mtime in both directions", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    const source = join(dir, "src/a.ts");
    await writeFile(source, "export const changed = true;\n");
    await writeLegacyReview(`${REVIEW_BODY}\n`);
    await writeNewReview(`${REVIEW_BODY}\n`);
    const old = new Date("2026-01-01T00:00:00Z");
    const middle = new Date("2026-01-02T00:00:00Z");
    const recent = new Date("2026-01-03T00:00:00Z");
    await utimes(source, middle, middle);

    await utimes(join(dir, REVIEW_ARTIFACT_REL), old, old);
    await utimes(join(dir, LEGACY_REVIEW_ARTIFACT_REL), recent, recent);
    expect(await readReviewState(dir, ["src/a.ts"])).toBe("stale");

    await utimes(join(dir, REVIEW_ARTIFACT_REL), recent, recent);
    await utimes(join(dir, LEGACY_REVIEW_ARTIFACT_REL), old, old);
    expect(await readReviewState(dir, ["src/a.ts"])).toBe("present");
  });

  it("artifactStateFirst finds the legacy pre-flight artifact", async () => {
    await mkdir(dirname(join(dir, LEGACY_PREFLIGHT_ARTIFACT_REL)), { recursive: true });
    await writeFile(join(dir, LEGACY_PREFLIGHT_ARTIFACT_REL), "# Preflight\n\n- [x] done\n");
    expect(
      await artifactStateFirst(dir, [PREFLIGHT_ARTIFACT_REL, LEGACY_PREFLIGHT_ARTIFACT_REL]),
    ).toBe("present");
  });

  it("artifactStateFirst reports missing when neither home has the file", async () => {
    expect(
      await artifactStateFirst(dir, [PREFLIGHT_ARTIFACT_REL, LEGACY_PREFLIGHT_ARTIFACT_REL]),
    ).toBe("missing");
  });
});

describe("coverableChangedFiles", () => {
  it("excludes git-internal bookkeeping the agent did not author", () => {
    expect(
      coverableChangedFiles("/repo", [
        "src/a.ts",
        ".git/worktrees/odf-live-check/HEAD",
        ".git/index.lock",
        ".git",
        ".dev-framework/review.md",
        ".dev-framework/review-freshness.json",
      ]),
    ).toEqual(["src/a.ts"]);
  });

  it("keeps dotfile paths that merely start with a similar prefix", () => {
    expect(coverableChangedFiles("/repo", [".github/workflows/ci.yml", ".gitignore"])).toEqual([
      ".github/workflows/ci.yml",
      ".gitignore",
    ]);
  });
});

describe("parseGitStatusPorcelain (via gitChangedFiles)", () => {
  it("parses modified, staged, untracked, and renamed entries", async () => {
    const { run } = stubRun((cmd) =>
      cmd[0] === "git"
        ? {
            stdout: [
              " M src/a.ts",
              "M  src/b.ts",
              "A  src/c.ts",
              "?? src/new.ts",
              "R  src/renamed.ts",
              "old/name.ts",
              "!! ignored.tmp",
            ].join("\0"),
          }
        : NO_GIT(),
    );
    const files = await gitChangedFiles(run, "/project");
    expect(files).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/new.ts", "src/renamed.ts"]);
  });

  it("requests NUL-delimited porcelain output", async () => {
    const { calls, run } = stubRun((cmd) => (cmd[0] === "git" ? { stdout: "" } : NO_GIT()));
    await gitChangedFiles(run, "/project");
    expect(calls[0]?.command).toContain("-z");
  });

  it("returns empty when git fails (not a work tree)", async () => {
    const { run } = stubRun(NO_GIT);
    expect(await gitChangedFiles(run, "/project")).toEqual([]);
  });

  it("preserves arbitrary NUL-delimited paths and consumes rename origins", () => {
    const fixture = [
      "R  d/new -> x.txt",
      "d/old -> x.txt",
      "R  c.txt",
      "a b.txt",
      "?? ta\tb.txt",
      '?? q"uote.txt',
      "?? src/café.ts",
      "?? literal -> arrow.txt",
    ].join("\0");
    expect(parseGitStatusPorcelain(fixture)).toEqual([
      "c.txt",
      "d/new -> x.txt",
      "literal -> arrow.txt",
      'q"uote.txt',
      "src/café.ts",
      "ta\tb.txt",
    ]);
  });

  it("preserves leading and trailing spaces in unquoted paths", () => {
    const fixture = ["??  leading space.txt", "A  trailing space.txt ", " M src/a.ts"].join("\0");
    expect(parseGitStatusPorcelain(fixture)).toEqual([
      " leading space.txt",
      "src/a.ts",
      "trailing space.txt ",
    ]);
  });

  it("unions and dedupes tracker and git files", () => {
    expect(mergeChangedFiles(["b.ts", "a.ts"], ["c.ts", "a.ts"])).toEqual(["a.ts", "b.ts", "c.ts"]);
  });
});

describe("parseGitStatusPorcelain untrackedOnly", () => {
  const fixture = [
    " M src/a.ts",
    "M  src/b.ts",
    "A  src/c.ts",
    "?? src/new.ts",
    "?? scratch/",
    "R  src/renamed.ts",
    "old/name.ts",
    "!! ignored.tmp",
  ].join("\0");

  it("returns only untracked files and directories, sorted", () => {
    expect(parseGitStatusPorcelain(fixture, true)).toEqual(["scratch/", "src/new.ts"]);
  });

  it("keeps spaces in untracked names", () => {
    expect(parseGitStatusPorcelain("?? my file.ts\0?? scratch dir/\0", true)).toEqual([
      "my file.ts",
      "scratch dir/",
    ]);
  });

  it("returns empty when nothing is untracked", () => {
    expect(parseGitStatusPorcelain(" M src/a.ts\0", true)).toEqual([]);
    expect(parseGitStatusPorcelain("", true)).toEqual([]);
  });
});

describe("formatAttributionHints", () => {
  const finding = (path: string, startLine = 1): Finding => ({
    path,
    startLine,
    endLine: startLine,
    ruleId: "no-eval",
    message: "m",
  });
  const clean = {
    session: [finding("app.py")],
    raced: new Set<string>(),
    untracked: [] as string[],
    notARepo: false,
  };

  it("returns empty when there is nothing to diagnose", () => {
    expect(formatAttributionHints(clean)).toBe("");
  });

  it("names uncommitted files with blocking findings and points at remedies", () => {
    const out = formatAttributionHints({
      ...clean,
      session: [finding("new.py"), finding("src/ok.py")],
      untracked: ["new.py"],
    });
    expect(out).toContain("Uncommitted files with blocking findings");
    expect(out).toContain("- new.py");
    expect(out).toContain("df-ignore");
    expect(out).not.toContain("src/ok.py");
  });

  it("matches findings under untracked directories", () => {
    const out = formatAttributionHints({
      ...clean,
      session: [finding("scratch/a.py")],
      untracked: ["scratch/"],
    });
    expect(out).toContain("- scratch/a.py");
  });

  it("does not match tracked-looking prefixes", () => {
    const out = formatAttributionHints({
      ...clean,
      session: [finding("scratchpad/a.py")],
      untracked: ["scratch"],
    });
    expect(out).toBe("");
  });

  it("names files raced during the gate and steers to a re-run", () => {
    const raced = finding("app.py", 5);
    const out = formatAttributionHints({
      ...clean,
      session: [raced, finding("src/ok.py")],
      raced: new Set([findingKey(raced)]),
    });
    expect(out).toContain("changed while the gate ran");
    expect(out).toContain("re-run");
    expect(out).toContain("- app.py");
    expect(out).not.toContain("src/ok.py");
  });

  it("states the non-git diagnosis plainly", () => {
    const out = formatAttributionHints({ ...clean, notARepo: true });
    expect(out).toContain("not a git work tree");
    expect(out).toContain("blocking on the check's original merits");
  });

  it("combines all three sections", () => {
    const raced = finding("app.py", 2);
    const out = formatAttributionHints({
      session: [finding("new.py"), raced],
      raced: new Set([findingKey(raced)]),
      untracked: ["new.py"],
      notARepo: true,
    });
    expect(out).toContain("Uncommitted files with blocking findings");
    expect(out).toContain("changed while the gate ran");
    expect(out).toContain("not a git work tree");
  });
});

describe("preflightBlockReason", () => {
  const config = resolve({ preflight: ["Task one", "Task two"] });

  it("blocks edit tools when the artifact is missing", () => {
    const reason = preflightBlockReason(config, "edit", "src/a.ts", "missing");
    expect(reason).toContain("pre-flight check is not complete");
    expect(reason).toContain("1. Task one");
    expect(reason).toContain(PREFLIGHT_ARTIFACT_REL);
  });

  it("blocks when the artifact is empty", () => {
    expect(preflightBlockReason(config, "write", "src/a.ts", "empty")).not.toBeNull();
  });

  it("allows edit tools once the artifact is present", () => {
    expect(preflightBlockReason(config, "edit", "src/a.ts", "present")).toBeNull();
  });

  it("always allows writing the artifact itself", () => {
    expect(preflightBlockReason(config, "write", PREFLIGHT_ARTIFACT_REL, "missing")).toBeNull();
  });

  it("allows the artifact by absolute spelling too", () => {
    const abs = join("/project", PREFLIGHT_ARTIFACT_REL);
    expect(preflightBlockReason(config, "write", abs, "missing", "/project")).toBeNull();
    expect(preflightBlockReason(config, "write", "src/a.ts", "missing", "/project")).not.toBeNull();
  });

  it("never blocks read-only tools", () => {
    for (const tool of ["read", "grep", "glob", "bash", "task"]) {
      expect(preflightBlockReason(config, tool, undefined, "missing")).toBeNull();
    }
  });

  it("is disabled when no preflight tasks are configured", () => {
    const bare = resolve({});
    expect(bare.preflight).toEqual([]);
    expect(preflightBlockReason(bare, "edit", "src/a.ts", "missing")).toBeNull();
  });

  it("is disabled in the off profile", () => {
    const off = resolve({ profile: "off", preflight: ["Task one"] });
    expect(preflightBlockReason(off, "edit", "src/a.ts", "missing")).toBeNull();
  });
});

describe("preflightCheckNeeded", () => {
  const config = resolve({ preflight: ["Task one", "Task two"] });

  it("needs a check for file tools with a product target", () => {
    for (const tool of ["edit", "write", "patch"]) {
      expect(preflightCheckNeeded(config, tool, "src/a.ts")).toBe(true);
    }
  });

  it("needs a check for file tools without a target path", () => {
    expect(preflightCheckNeeded(config, "edit", undefined)).toBe(true);
  });

  it("normalizes DSH apply_patch to the core patch tool", () => {
    expect(preflightCheckNeeded(config, "apply_patch", "src/a.ts")).toBe(true);
  });

  it("skips read-only, shell, and unknown tools", () => {
    for (const tool of ["read", "grep", "glob", "bash", "shell", "task", "custom-widget"]) {
      expect(preflightCheckNeeded(config, tool, "src/a.ts")).toBe(false);
      expect(preflightCheckNeeded(config, tool, undefined)).toBe(false);
    }
  });

  it("skips writes to the artifact itself, either location, either spelling", () => {
    for (const rel of [PREFLIGHT_ARTIFACT_REL, LEGACY_PREFLIGHT_ARTIFACT_REL]) {
      expect(preflightCheckNeeded(config, "write", rel)).toBe(false);
      expect(preflightCheckNeeded(config, "write", join("/project", rel), "/project")).toBe(false);
    }
    expect(preflightCheckNeeded(config, "write", "src/a.ts")).toBe(true);
  });

  it("skips when no preflight tasks are configured or the profile is off", () => {
    const bare = resolve({});
    expect(preflightCheckNeeded(bare, "edit", "src/a.ts")).toBe(false);
    const off = resolve({ profile: "off", preflight: ["Task one"] });
    expect(preflightCheckNeeded(off, "edit", "src/a.ts")).toBe(false);
  });
});

describe("evaluateCompletion", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "df-harness-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const writeArtifact = async (rel: string, content = REVIEW_BODY) => {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), content);
  };

  function makeDeps(
    raw: Config,
    opts: {
      resultFor?: (command: string[]) => Partial<CommandResult>;
      trackerFiles?: string[];
      sessionID?: string;
      signal?: AbortSignal;
    } = {},
  ) {
    const { run } = stubRun(opts.resultFor ?? GITLESS_PASS);
    const { entries, log } = stubLog();
    const tracker = createChangedFileTracker();
    for (const f of opts.trackerFiles ?? []) tracker.add(f);
    // Memory-backed store (no ctx.storage in unit tests).
    const blockCounts = createBlockStore(undefined);
    const stuckSnapshots = createStuckSnapshotStore(undefined);
    const config = resolve(raw);
    const deps = {
      run,
      config,
      directory: dir,
      sessionID: opts.sessionID ?? "s1",
      tracker,
      blockCounts,
      stuckSnapshots,
      log,
      signal: opts.signal,
    };
    return { deps, entries, tracker, blockCounts, stuckSnapshots };
  }

  it("passes with no changed files (skip_unchanged) even without a review artifact", async () => {
    const { deps, entries } = makeDeps({ profile: "standard" });
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("pass");
    expect(verdict.note).toContain("no changed files");
    expect(entries).toHaveLength(0);
  });

  it("passes when the gate is green and the review artifact exists", async () => {
    await writeArtifact(REVIEW_ARTIFACT_REL);
    const { deps, tracker, blockCounts } = makeDeps(
      {
        profile: "standard",
        commands: { typecheck: "true", test: "true" },
      },
      { trackerFiles: ["src/a.ts"] },
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("pass");
    expect(tracker.getChangedFiles()).toEqual([]);
    expect(blockCounts.size).toBe(0);
  });

  it("blocks (reason=review) when files changed but the review artifact is missing", async () => {
    const { deps, blockCounts } = makeDeps(
      { profile: "standard", commands: { typecheck: "true", test: "true" } },
      { trackerFiles: ["src/a.ts"] },
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision === "blocked") {
      expect(verdict.reason).toBe("review");
      expect(verdict.summary).toContain("peer-review loop has not run");
      expect(verdict.blockCount).toBe(1);
    }
    expect(await blockCounts.get("s1")).toBe(1);
  });

  it("a pre-aborted evaluation decides nothing: no commands, no counts, no cache (plan 33 WP-13)", async () => {
    await writeFile(join(dir, "a.ts"), "const x = 1;\n");
    const { calls, run } = stubRun(GITLESS_PASS);
    const { entries, log } = stubLog();
    const tracker = createChangedFileTracker();
    tracker.add("a.ts", dir);
    const blockCounts = createBlockStore(undefined);
    const stuckSnapshots = createStuckSnapshotStore(undefined);
    const controller = new AbortController();
    controller.abort();
    const passCache = createPassCache();
    passCache.key = "prior-key";
    passCache.summary = "prior-summary";
    const verdict = await evaluateCompletion({
      run,
      config: resolve({ profile: "standard", commands: { test: "true" } }),
      directory: dir,
      sessionID: "s1",
      tracker,
      blockCounts,
      stuckSnapshots,
      log,
      passCache,
      signal: controller.signal,
    });
    expect(verdict.decision).toBe("cancelled");
    expect(calls).toHaveLength(0);
    expect(entries).toHaveLength(0);
    expect(await blockCounts.get("s1")).toBe(0);
    expect(passCache).toEqual({ key: "prior-key", summary: "prior-summary" });
    // The tracker is untouched: nothing was proven about these files.
    expect(tracker.getChangedFiles()).toEqual(["a.ts"]);
  });

  it("an abort mid-git ends the evaluation with no verdict and no accounting (plan 33 WP-13)", async () => {
    await writeFile(join(dir, "a.ts"), "const x = 1;\n");
    const controller = new AbortController();
    let releaseGit!: () => void;
    const gitHeld = new Promise<void>((resolve) => {
      releaseGit = resolve;
    });
    const calls: RunCall[] = [];
    const run: RunCommand = async (command, options) => {
      calls.push({ command, options });
      if (command[0] === "git") {
        // Park the discovery read until the abort lands, like a real
        // child killed mid-command.
        await gitHeld;
        return { stdout: "", stderr: "", exitCode: 0, timedOut: false, cancelled: true };
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };
    const { entries, log } = stubLog();
    const tracker = createChangedFileTracker();
    tracker.add("a.ts", dir);
    const blockCounts = createBlockStore(undefined);
    const stuckSnapshots = createStuckSnapshotStore(undefined);
    const passCache = createPassCache();
    passCache.key = "prior-key";
    passCache.summary = "prior-summary";
    const pending = evaluateCompletion({
      run,
      config: resolve({ profile: "standard", commands: { test: "true" } }),
      directory: dir,
      sessionID: "s1",
      tracker,
      blockCounts,
      stuckSnapshots,
      log,
      passCache,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    releaseGit();
    const verdict = await pending;
    expect(verdict.decision).toBe("cancelled");
    if (verdict.decision === "cancelled") {
      expect(verdict.summary).toContain("cancelled");
    }
    expect(await blockCounts.get("s1")).toBe(0);
    expect(passCache).toEqual({ key: "prior-key", summary: "prior-summary" });
    expect(tracker.getChangedFiles()).toEqual(["a.ts"]);
    expect(entries).toHaveLength(0);
    // Only the discovery read ran: the abort ended everything after it.
    expect(calls.map((c) => c.command[0])).toEqual(["git"]);
    expect(calls[0]?.options?.signal).toBe(controller.signal);
  });

  it("forwards the evaluation signal to initial and trailing Git discovery", async () => {
    await writeFile(join(dir, "a.ts"), "const x = 1;\n");
    const controller = new AbortController();
    const { calls, run } = stubRun(GITLESS_PASS);
    const tracker = createChangedFileTracker();
    tracker.add("a.ts", dir);
    const inspection = await inspectCompletion({
      run,
      config: resolve({
        profile: "standard",
        commands: { test: "true" },
        gate: { require_review: false },
      }),
      directory: dir,
      trackerFiles: tracker.getChangedFiles(),
      getTrackerFiles: () => tracker.getChangedFiles(),
      getTrackerGeneration: () => tracker.getGeneration(),
      passCache: createPassCache(),
      signal: controller.signal,
    });
    expect(inspection.ok).toBe(true);
    const gitCalls = calls.filter((call) => call.command[0] === "git");
    expect(gitCalls).toHaveLength(2);
    expect(gitCalls.every((call) => call.options?.signal === controller.signal)).toBe(true);
  });

  it("forwards the signal through review-first Git revalidation", async () => {
    await writeFile(join(dir, "a.ts"), "const x = 1;\n");
    const controller = new AbortController();
    const { calls, run } = stubRun(GITLESS_PASS);
    const tracker = createChangedFileTracker();
    tracker.add("a.ts", dir);
    const inspection = await inspectCompletion({
      run,
      config: resolve({ profile: "standard", commands: { test: "true" } }),
      directory: dir,
      trackerFiles: tracker.getChangedFiles(),
      getTrackerFiles: () => tracker.getChangedFiles(),
      getTrackerGeneration: () => tracker.getGeneration(),
      passCache: createPassCache(),
      reviewFirst: true,
      signal: controller.signal,
    });
    expect(inspection.report.ran).toBe(false);
    expect(inspection.reviewMissing).toBe(true);
    const gitCalls = calls.filter((call) => call.command[0] === "git");
    expect(gitCalls).toHaveLength(2);
    expect(gitCalls.every((call) => call.options?.signal === controller.signal)).toBe(true);
    expect(calls.filter((call) => call.command[0] !== "git")).toEqual([]);
  });

  it("an abort during block accounting restores the prior session state", async () => {
    await writeFile(join(dir, "a.ts"), "const x = 1;\n");
    const controller = new AbortController();
    const { run } = stubRun(GITLESS_PASS);
    const { entries, log } = stubLog();
    const tracker = createChangedFileTracker();
    tracker.add("a.ts", dir);
    const counts = createBlockStore(undefined);
    await counts.increment("s1");
    const snapshots = createStuckSnapshotStore(undefined);
    const previousSnapshot = { signature: "gate:test", files: ["old.ts"], repeats: 0 };
    await snapshots.record("s1", previousSnapshot);
    let enteredIncrement!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredIncrement = resolve;
    });
    let releaseIncrement!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseIncrement = resolve;
    });
    const blockCounts = {
      ...counts,
      increment: async (sessionID: string) => {
        enteredIncrement();
        await held;
        return counts.increment(sessionID);
      },
    };
    const passCache = createPassCache();
    passCache.key = "prior-key";
    passCache.summary = "prior-summary";
    const pending = evaluateCompletion({
      run,
      config: resolve({ profile: "standard", commands: { test: "true" } }),
      directory: dir,
      sessionID: "s1",
      tracker,
      blockCounts,
      stuckSnapshots: snapshots,
      log,
      passCache,
      signal: controller.signal,
    });
    await entered;
    controller.abort();
    releaseIncrement();
    const verdict = await pending;
    expect(verdict.decision).toBe("cancelled");
    expect(await counts.get("s1")).toBe(1);
    expect(await snapshots.get("s1")).toEqual(previousSnapshot);
    expect(passCache).toEqual({ key: "prior-key", summary: "prior-summary" });
    expect(tracker.getChangedFiles()).toEqual(["a.ts"]);
    expect(entries).toEqual([]);
  });

  it("an abort during pass cleanup restores counts, snapshots, and tracked files", async () => {
    await writeFile(join(dir, "a.ts"), "const x = 1;\n");
    const controller = new AbortController();
    const { deps, entries, tracker, blockCounts, stuckSnapshots } = makeDeps(
      {
        profile: "standard",
        commands: { test: "true" },
        gate: { require_review: false },
      },
      { trackerFiles: ["a.ts"], signal: controller.signal },
    );
    await blockCounts.increment("s1");
    const previousSnapshot = { signature: "review:missing", files: ["a.ts"], repeats: 0 };
    await stuckSnapshots.record("s1", previousSnapshot);
    let enteredClear!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredClear = resolve;
    });
    let releaseClear!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });
    deps.blockCounts = {
      ...blockCounts,
      clear: async (sessionID: string) => {
        enteredClear();
        await held;
        return blockCounts.clear(sessionID);
      },
    };
    const pending = evaluateCompletion(deps);
    await entered;
    controller.abort();
    releaseClear();
    expect((await pending).decision).toBe("cancelled");
    expect(await blockCounts.get("s1")).toBe(1);
    expect(await stuckSnapshots.get("s1")).toEqual(previousSnapshot);
    expect(tracker.getChangedFiles()).toEqual(["a.ts"]);
    expect(entries).toEqual([]);
  });

  it("does not let a post-inspection accounting read hide a same-file re-edit", async () => {
    await writeFile(join(dir, "a.ts"), "const x = 1;\n");
    const { deps, tracker, stuckSnapshots } = makeDeps(
      {
        profile: "standard",
        commands: { test: "true" },
        gate: { require_review: false },
      },
      { trackerFiles: ["a.ts"] },
    );
    let testedGeneration: number | undefined;
    deps.run = async (command, _options) => {
      if (command[0] !== "git") testedGeneration ??= tracker.getGeneration();
      return command[0] === "git"
        ? { stdout: "", stderr: "not a git repository", exitCode: 128, timedOut: false }
        : { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };
    let accountingEditGeneration: number | undefined;
    deps.stuckSnapshots = {
      ...stuckSnapshots,
      get: async (sessionID: string) => {
        // Duplicate additions advance generation without changing the file
        // set. If this read happens after inspection, the command evidence
        // covers an older generation than the edit the pass would clean up.
        tracker.add("a.ts", dir);
        accountingEditGeneration = tracker.getGeneration();
        return stuckSnapshots.get(sessionID);
      },
    };
    expect((await evaluateCompletion(deps)).decision).toBe("pass");
    expect(accountingEditGeneration).toBe(testedGeneration);
  });

  it("includes the review skeleton prefill on blocked review verdicts", async () => {
    const { deps } = makeDeps(
      { profile: "standard", commands: { typecheck: "true", test: "true" } },
      { trackerFiles: ["src/a.ts"] },
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision === "blocked") {
      expect(verdict.reason).toBe("review");
      expect(verdict.summary).toContain("Suggested review skeleton");
      expect(verdict.summary).toContain("`src/a.ts`");
    }
  });

  it("omits the prefill on gate-reason blocks and advisory/manual paths", async () => {
    await writeArtifact(REVIEW_ARTIFACT_REL);
    const gateDeps = makeDeps(
      {
        profile: "standard",
        commands: { typecheck: "false", test: "true" },
      },
      { trackerFiles: ["src/a.ts"], resultFor: FAIL_FALSE },
    );
    const gateVerdict = await evaluateCompletion(gateDeps.deps);
    expect(gateVerdict.decision).toBe("blocked");
    if (gateVerdict.decision === "blocked") {
      expect(gateVerdict.reason).toBe("gate");
      expect(gateVerdict.summary).not.toContain("Suggested review skeleton");
    }

    const advisoryDeps = makeDeps(
      { profile: "advisory", commands: { typecheck: "true", test: "true" } },
      { trackerFiles: ["src/a.ts"] },
    );
    const advisoryVerdict = await evaluateCompletion(advisoryDeps.deps);
    expect(advisoryVerdict.decision).toBe("pass");
    if (advisoryVerdict.decision === "pass") {
      expect(advisoryVerdict.note ?? "").not.toContain("Suggested review skeleton");
    }

    const inspection = await inspectCompletion({
      run: advisoryDeps.deps.run,
      config: advisoryDeps.deps.config,
      directory: dir,
      trackerFiles: ["src/a.ts"],
    });
    expect(inspection.summary).not.toContain("Suggested review skeleton");
  });

  it("blocks (reason=gate) on failing checks even when the review artifact exists", async () => {
    await writeArtifact(REVIEW_ARTIFACT_REL);
    const { deps } = makeDeps(
      {
        profile: "standard",
        commands: { typecheck: "false", test: "true" },
      },
      { trackerFiles: ["src/a.ts"], resultFor: FAIL_FALSE },
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision === "blocked") expect(verdict.reason).toBe("gate");
  });

  it("names the captured failure text so diagnosis needs no re-run", async () => {
    await writeArtifact(REVIEW_ARTIFACT_REL);
    const { deps } = makeDeps(
      { profile: "standard", commands: { typecheck: "true", test: "npm test" } },
      {
        trackerFiles: ["src/a.ts"],
        resultFor: (command) =>
          command.join(" ").includes("npm test")
            ? { stdout: "FAIL src/a.test.ts\nexpected 1 to be 2", exitCode: 1 }
            : {},
      },
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision !== "blocked") return;
    // One run directory per failing evaluation, hashed step file name.
    const pointer =
      /output: (\.dev-framework\/gate-output\/[0-9a-f]{8}\/test-[0-9a-f]{8}\.log)/.exec(
        verdict.summary,
      );
    expect(pointer?.[1]).toBeDefined();
    const written = await readFile(join(dir, pointer?.[1] ?? ""), "utf8");
    expect(written).toContain("expected 1 to be 2");
    expect(written).toContain("# command: npm test");
  });

  describe("settle-time pre-flight backstop", () => {
    const PREFLIGHT_BODY =
      "Tasks: read the module and its tests. Findings: add() is off by one; fix it and keep the suite green.";

    it("blocks (reason=preflight) when files changed but the artifact is missing", async () => {
      await writeArtifact(REVIEW_ARTIFACT_REL);
      const { deps, blockCounts } = makeDeps(
        {
          profile: "standard",
          commands: { typecheck: "true", test: "true" },
          preflight: ["Read the module and its tests"],
        },
        { trackerFiles: ["src/a.ts"] },
      );
      const inspection = await inspectCompletion({
        run: deps.run,
        config: deps.config,
        directory: dir,
        trackerFiles: ["src/a.ts"],
      });
      expect(inspection.preflightOpen).toBe(true);
      expect(inspection.ok).toBe(false);
      const verdict = await evaluateCompletion(deps);
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") {
        expect(verdict.reason).toBe("preflight");
        expect(verdict.summary).toContain("pre-flight tasks are not complete");
        expect(verdict.summary).toContain("Read the module and its tests");
        expect(verdict.blockCount).toBe(1);
      }
      expect(await blockCounts.get("s1")).toBe(1);
    });

    it("catches edits the hook never saw (git-detected, shell-made) once the artifact exists it passes", async () => {
      await writeArtifact(REVIEW_ARTIFACT_REL, REVIEW_BODY.replace("src/a.ts", "src/via-shell.ts"));
      await writeArtifact(PREFLIGHT_ARTIFACT_REL, PREFLIGHT_BODY);
      const { deps } = makeDeps(
        {
          profile: "standard",
          commands: { typecheck: "true", test: "true" },
          preflight: ["Read the module and its tests"],
        },
        {
          trackerFiles: [],
          resultFor: (cmd) => (cmd[0] === "git" ? { stdout: " M src/via-shell.ts\0" } : {}),
        },
      );
      const verdict = await evaluateCompletion(deps);
      expect(verdict.decision).toBe("pass");
    });

    it("blocks git-detected shell edits when the artifact is missing", async () => {
      await writeArtifact(REVIEW_ARTIFACT_REL, REVIEW_BODY.replace("src/a.ts", "src/via-shell.ts"));
      const { deps } = makeDeps(
        {
          profile: "standard",
          commands: { typecheck: "true", test: "true" },
          preflight: ["Read the module and its tests"],
        },
        {
          trackerFiles: [],
          resultFor: (cmd) => (cmd[0] === "git" ? { stdout: " M src/via-shell.ts\0" } : {}),
        },
      );
      const verdict = await evaluateCompletion(deps);
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") expect(verdict.reason).toBe("preflight");
    });

    it("does not owe pre-flight with no changed files", async () => {
      const { deps } = makeDeps({
        profile: "standard",
        preflight: ["Read the module and its tests"],
      });
      const verdict = await evaluateCompletion(deps);
      expect(verdict.decision).toBe("pass");
      if (verdict.decision === "pass") expect(verdict.note).toContain("no changed files");
    });

    it("stays inert under off even with changes and no artifact", async () => {
      const { deps } = makeDeps(
        { profile: "off", preflight: ["Read the module and its tests"] },
        { trackerFiles: ["src/a.ts"] },
      );
      const verdict = await evaluateCompletion(deps);
      expect(verdict.decision).toBe("pass");
    });

    it("weakened contract outranks an open pre-flight record", async () => {
      await writeArtifact(REVIEW_ARTIFACT_REL);
      const { deps } = makeDeps(
        {
          profile: "standard",
          commands: { typecheck: "true", test: "true" },
          gate: { require_review: false },
          preflight: ["Read the module and its tests"],
        },
        { trackerFiles: ["src/a.ts"] },
      );
      const before = resolve({
        profile: "standard",
        commands: { typecheck: "true", test: "true" },
      });
      const { snapshotEnforceable } = await import("../src/core/weakening.js");
      const verdict = await evaluateCompletion({
        ...deps,
        baseline: snapshotEnforceable(before),
      });
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") {
        expect(verdict.reason).toBe("weakened");
        expect(verdict.summary).toContain("weakened mid-session");
      }
    });

    it("orders a weakened block as lead, base, findings trailer (plan 40)", async () => {
      await writeArtifact(REVIEW_ARTIFACT_REL);
      const { deps } = makeDeps(
        {
          profile: "standard",
          commands: { test: "false" },
          gate: { require_review: false },
        },
        {
          trackerFiles: ["src/a.ts"],
          resultFor: (cmd) => (cmd[0] === "git" ? NO_GIT() : { exitCode: 1 }),
        },
      );
      const before = resolve({
        profile: "standard",
        commands: { typecheck: "true", test: "true" },
      });
      const { snapshotEnforceable } = await import("../src/core/weakening.js");
      const verdict = await evaluateCompletion({
        ...deps,
        baseline: snapshotEnforceable(before),
      });
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") {
        expect(verdict.reason).toBe("weakened");
        const lead = verdict.summary.indexOf("weakened mid-session");
        const base = verdict.summary.indexOf("completion gate FAILED");
        const findings = verdict.summary.indexOf("Findings (");
        expect(lead).toBeGreaterThanOrEqual(0);
        expect(base).toBeGreaterThanOrEqual(0);
        expect(findings).toBeGreaterThanOrEqual(0);
        expect(lead).toBeLessThan(base);
        expect(base).toBeLessThan(findings);
        expect(verdict.summary).toContain("- [gate] test failed (exit 1)");
        expect(verdict.summary).toContain("- [weakened]");
        // Weakened is a second reason: no Rerun line.
        expect(verdict.summary).not.toContain("Rerun:");
      }
    });

    it("documents the gateless boundary: no settle backstop without a gate section", async () => {
      const { deps } = makeDeps(
        {
          profile: "standard",
          commands: { typecheck: "true", test: "true" },
          preflight: ["Read the module and its tests"],
        },
        { trackerFiles: ["src/a.ts"] },
      );
      const inspection = await inspectCompletion({
        run: deps.run,
        config: { ...deps.config, gate: undefined },
        directory: dir,
        trackerFiles: ["src/a.ts"],
      });
      expect(inspection.preflightOpen).toBe(false);
      expect(inspection.ok).toBe(true);
    });
  });

  describe("review-first deferral (Plan 31 Proposal B)", () => {
    const BLOCKING = {
      profile: "standard",
      commands: { typecheck: "true", test: "true" },
    } as const;

    function makeReviewFirstDeps(
      raw: Config,
      opts: {
        resultFor?: (command: string[]) => Partial<CommandResult>;
        trackerFiles?: string[];
        sessionID?: string;
        passCache?: PassCache;
        baseline?: EnforceableSnapshot;
        getTrackerFiles?: () => string[];
      } = {},
    ) {
      const stub = stubRun(opts.resultFor ?? GITLESS_PASS);
      const { entries, log } = stubLog();
      const tracker = createChangedFileTracker();
      for (const f of opts.trackerFiles ?? []) tracker.add(f);
      const blockCounts = createBlockStore(undefined);
      const stuckSnapshots = createStuckSnapshotStore(undefined);
      const config = resolve(raw);
      const deps = {
        run: stub.run,
        config,
        directory: dir,
        sessionID: opts.sessionID ?? "s1",
        tracker,
        blockCounts,
        stuckSnapshots,
        log,
        passCache: opts.passCache,
        baseline: opts.baseline,
      };
      const getTrackerFiles = opts.getTrackerFiles ?? (() => tracker.getChangedFiles());
      return {
        deps,
        calls: stub.calls,
        entries,
        tracker,
        blockCounts,
        stuckSnapshots,
        getTrackerFiles,
      };
    }

    /** Gate subprocesses: every run call that is not a git status probe. */
    function gateCalls(calls: RunCall[]) {
      return calls.filter((c) => c.command[0] !== "git");
    }

    it("defers commands on a missing review under blocking evaluateCompletion", async () => {
      const { deps, calls } = makeReviewFirstDeps(BLOCKING, { trackerFiles: ["src/a.ts"] });
      const verdict = await evaluateCompletion(deps);
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") {
        expect(verdict.reason).toBe("review");
        expect(verdict.summary).toContain("deferred");
        expect(verdict.summary).toContain("unknown");
        // Proposal A prefill still rides the deferred block.
        expect(verdict.summary).toContain("Suggested review skeleton");
      }
      expect(gateCalls(calls)).toEqual([]);
    });

    it("deferred review block carries the review row and no Rerun (plan 40)", async () => {
      const { deps, calls } = makeReviewFirstDeps(BLOCKING, { trackerFiles: ["src/a.ts"] });
      const verdict = await evaluateCompletion(deps);
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") {
        expect(verdict.reason).toBe("review");
        expect(verdict.summary).toContain("Findings (1 blocking):\n- [review] artifact missing");
        // Deferred runs nothing: the gate never ran, so no rerun target exists.
        expect(verdict.summary).not.toContain("Rerun:");
      }
      expect(gateCalls(calls)).toEqual([]);
    });

    it("defers for every non-present review state with ran:false and the deferral reason", async () => {
      await mkdir(join(dir, "src"), { recursive: true });
      const source = join(dir, "src/a.ts");
      await writeFile(source, "export const changed = true;\n");
      const review = join(dir, REVIEW_ARTIFACT_REL);
      const old = new Date("2026-01-01T00:00:00Z");
      const recent = new Date("2026-01-02T00:00:00Z");

      const states: Array<{ name: string; write: () => Promise<void>; state: string }> = [
        { name: "missing", write: async () => {}, state: "missing" },
        { name: "empty", write: () => writeArtifact(REVIEW_ARTIFACT_REL, "  \n"), state: "empty" },
        {
          name: "thin",
          write: () => writeArtifact(REVIEW_ARTIFACT_REL, "looks good"),
          state: "thin",
        },
        {
          name: "template",
          write: () =>
            writeArtifact(REVIEW_ARTIFACT_REL, `${REVIEW_BODY} TODO: verify the edge case`),
          state: "template",
        },
        {
          name: "stale-uncovered",
          write: () =>
            writeArtifact(REVIEW_ARTIFACT_REL, REVIEW_BODY.replaceAll("src/a.ts", "src/b.ts")),
          state: "stale",
        },
        {
          name: "stale-predates",
          write: async () => {
            await writeArtifact(REVIEW_ARTIFACT_REL, REVIEW_BODY);
            await utimes(review, old, old);
            await utimes(source, recent, recent);
          },
          state: "stale",
        },
      ];

      for (const { name, write, state } of states) {
        await rm(review, { force: true });
        await utimes(source, old, old);
        await write();
        const { deps } = makeReviewFirstDeps(BLOCKING, { trackerFiles: ["src/a.ts"] });
        const inspection = await inspectCompletion({
          run: deps.run,
          config: deps.config,
          directory: dir,
          trackerFiles: ["src/a.ts"],
          getTrackerFiles: () => deps.tracker.getChangedFiles(),
          getTrackerGeneration: () => deps.tracker.getGeneration(),
          reviewFirst: true,
        });
        expect({ state: name, reviewState: inspection.reviewState }).toEqual({
          state: name,
          reviewState: state,
        });
        expect(inspection.ok).toBe(false);
        expect(inspection.reviewMissing).toBe(true);
        expect(inspection.report.ran).toBe(false);
        expect(inspection.report.reason).toBe("deferred: review unmet");
        expect(inspection.summary).toContain("deferred");
        expect(inspection.summary).toContain("unknown");
      }
    });

    it("runs commands when the review is valid, for PASS and command-FAIL alike", async () => {
      await writeArtifact(REVIEW_ARTIFACT_REL);
      const pass = makeReviewFirstDeps(BLOCKING, { trackerFiles: ["src/a.ts"] });
      const passVerdict = await evaluateCompletion(pass.deps);
      expect(passVerdict.decision).toBe("pass");
      expect(gateCalls(pass.calls).length).toBeGreaterThan(0);

      await writeArtifact(REVIEW_ARTIFACT_REL);
      const fail = makeReviewFirstDeps(
        { profile: "standard", commands: { typecheck: "false", test: "true" } },
        {
          trackerFiles: ["src/a.ts"],
          resultFor: FAIL_FALSE,
        },
      );
      const failInspection = await inspectCompletion({
        run: fail.deps.run,
        config: fail.deps.config,
        directory: dir,
        trackerFiles: ["src/a.ts"],
        getTrackerFiles: () => fail.deps.tracker.getChangedFiles(),
        getTrackerGeneration: () => fail.deps.tracker.getGeneration(),
        reviewFirst: true,
      });
      expect(failInspection.report.ran).toBe(true);
      expect(failInspection.ok).toBe(false);
      expect(gateCalls(fail.calls).length).toBeGreaterThan(0);
    });

    it("reports review first when review and commands both fail", async () => {
      const { deps, calls } = makeReviewFirstDeps(
        { profile: "standard", commands: { typecheck: "false", test: "true" } },
        { trackerFiles: ["src/a.ts"], resultFor: FAIL_FALSE },
      );
      const verdict = await evaluateCompletion(deps);
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") {
        expect(verdict.reason).toBe("review");
      }
      expect(gateCalls(calls)).toEqual([]);

      await writeArtifact(REVIEW_ARTIFACT_REL);
      const repaired = await evaluateCompletion(deps);
      expect(repaired.decision).toBe("blocked");
      if (repaired.decision === "blocked") {
        expect(repaired.reason).toBe("gate");
      }
      expect(gateCalls(calls).length).toBeGreaterThan(0);
    });

    it("preserves precedence: an open pre-flight still runs commands", async () => {
      const { deps, calls } = makeReviewFirstDeps(
        {
          profile: "standard",
          commands: { typecheck: "true", test: "true" },
          preflight: ["Read the module and its tests"],
        },
        { trackerFiles: ["src/a.ts"] },
      );
      const verdict = await evaluateCompletion(deps);
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") {
        expect(verdict.reason).toBe("preflight");
      }
      expect(gateCalls(calls).length).toBeGreaterThan(0);
    });

    it("preserves precedence: a weakened contract still runs commands", async () => {
      const { deps, calls } = makeReviewFirstDeps(
        {
          profile: "standard",
          commands: { typecheck: "true", test: "true" },
          gate: { require_review: false },
        },
        { trackerFiles: ["src/a.ts"] },
      );
      const { snapshotEnforceable } = await import("../src/core/weakening.js");
      const before = resolve(BLOCKING);
      const verdict = await evaluateCompletion({ ...deps, baseline: snapshotEnforceable(before) });
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") {
        expect(verdict.reason).toBe("weakened");
      }
      expect(gateCalls(calls).length).toBeGreaterThan(0);
    });

    it("advisory still runs commands when review is unmet", async () => {
      const { deps, calls } = makeReviewFirstDeps(
        { profile: "advisory", commands: { typecheck: "false", test: "true" } },
        { trackerFiles: ["src/a.ts"], resultFor: FAIL_FALSE },
      );
      const verdict = await evaluateCompletion(deps);
      expect(verdict.decision).toBe("pass");
      expect(gateCalls(calls).length).toBeGreaterThan(0);
    });

    it("manual verifyGate still runs commands when review is unmet", async () => {
      const { deps, calls } = makeReviewFirstDeps(
        { profile: "standard", commands: { typecheck: "false", test: "true" } },
        { trackerFiles: ["src/a.ts"], resultFor: FAIL_FALSE },
      );
      const { verifyGate } = await import("../src/core/commands.js");
      const result = await verifyGate(deps.run, dir, deps.config, ["src/a.ts"]);
      expect(result.verdict).toBe("FAIL");
      expect(result.report.ran).toBe(true);
      expect(gateCalls(calls).length).toBeGreaterThan(0);
    });

    it("falls back to the full path when the tree changes during cheap assessment", async () => {
      const built = makeReviewFirstDeps(BLOCKING, { trackerFiles: ["src/a.ts"] });
      const original = built.tracker.getChangedFiles.bind(built.tracker);
      // An edit landing after the inspection snapshot: the live tracker
      // already names a file the snapshot never saw.
      built.tracker.getChangedFiles = () => [...original(), "src/b.ts"];
      const inspection = await inspectCompletion({
        run: built.deps.run,
        config: built.deps.config,
        directory: dir,
        trackerFiles: ["src/a.ts"],
        getTrackerFiles: () => built.tracker.getChangedFiles(),
        getTrackerGeneration: () => built.tracker.getGeneration(),
        reviewFirst: true,
      });
      expect(inspection.ok).toBe(false);
      expect(gateCalls(built.calls).length).toBeGreaterThan(0);
    });

    it("falls back to the full path when the review appears during cheap assessment", async () => {
      await rm(join(dir, REVIEW_ARTIFACT_REL), { force: true, recursive: true });
      let gitCalls = 0;
      const { deps, calls } = makeReviewFirstDeps(BLOCKING, {
        trackerFiles: ["src/a.ts"],
        resultFor: (cmd) => {
          if (cmd[0] !== "git") return {};
          gitCalls += 1;
          if (gitCalls === 2) {
            // Synchronous so the duty re-read below observes it: the review
            // lands between the early assessment and the revalidation read.
            mkdirSync(dirname(join(dir, REVIEW_ARTIFACT_REL)), { recursive: true });
            writeFileSync(join(dir, REVIEW_ARTIFACT_REL), REVIEW_BODY);
          }
          return NO_GIT();
        },
      });
      const verdict = await evaluateCompletion(deps);
      expect(verdict.decision).toBe("pass");
      expect(gateCalls(calls).length).toBeGreaterThan(0);
    });

    it("clears a cached pass when the review is deleted, without replaying it", async () => {
      await writeArtifact(REVIEW_ARTIFACT_REL);
      const passCache = createPassCache();
      const first = makeReviewFirstDeps(BLOCKING, { trackerFiles: ["src/a.ts"], passCache });
      expect((await evaluateCompletion(first.deps)).decision).toBe("pass");
      expect(passCache.key).not.toBeNull();

      await rm(join(dir, REVIEW_ARTIFACT_REL), { force: true });
      const second = makeReviewFirstDeps(BLOCKING, { trackerFiles: ["src/a.ts"], passCache });
      const verdict = await evaluateCompletion(second.deps);
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") {
        expect(verdict.reason).toBe("review");
      }
      expect(passCache.key).toBeNull();
      expect(gateCalls(second.calls)).toEqual([]);
    });

    it("stands down on repeated invalid review with zero command executions", async () => {
      const { deps, calls } = makeReviewFirstDeps(
        { profile: "standard", commands: { typecheck: "false", test: "true" } },
        { trackerFiles: ["src/a.ts"], sessionID: "rf-standdown", resultFor: FAIL_FALSE },
      );
      expect((await evaluateCompletion(deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(deps)).decision).toBe("blocked");
      const third = await evaluateCompletion(deps);
      expect(third.decision).toBe("standdown");
      if (third.decision === "standdown") {
        expect(third.reason).toBe("review");
        expect(third.summary).toContain("deferred");
        expect(third.summary).toContain("unknown");
      }
      expect(gateCalls(calls)).toEqual([]);
    });

    it("defers multi-file sessions regardless of tracker insertion order", async () => {
      // Regression: the tracker returns insertion order while changedFiles
      // is sorted — an index-wise comparison never deferred [b.ts, a.ts].
      const { deps, calls } = makeReviewFirstDeps(BLOCKING, {
        trackerFiles: ["src/b.ts", "src/a.ts"],
      });
      const verdict = await evaluateCompletion(deps);
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") {
        expect(verdict.reason).toBe("review");
        expect(verdict.summary).toContain("deferred");
      }
      expect(gateCalls(calls)).toEqual([]);
    });

    it("falls through when the tracker moves during the final assessment", async () => {
      // The trailing generation check: stable through the early
      // revalidation, bumped across the final review read → full path.
      const built = makeReviewFirstDeps(BLOCKING, { trackerFiles: ["src/a.ts"] });
      let reads = 0;
      const movingGeneration = () => {
        reads += 1;
        return reads <= 2 ? built.tracker.getGeneration() : built.tracker.getGeneration() + 1;
      };
      const inspection = await inspectCompletion({
        run: built.deps.run,
        config: built.deps.config,
        directory: dir,
        trackerFiles: ["src/a.ts"],
        getTrackerFiles: () => built.tracker.getChangedFiles(),
        getTrackerGeneration: movingGeneration,
        reviewFirst: true,
      });
      // Fell through to the full path: commands ran, no deferral reason.
      expect(inspection.report.ran).toBe(true);
      expect(inspection.report.reason).not.toBe("deferred: review unmet");
    });

    it("never defers the skipped inspection", async () => {
      const { deps } = makeReviewFirstDeps(BLOCKING, { trackerFiles: [] });
      const inspection = await inspectCompletion({
        run: deps.run,
        config: deps.config,
        directory: dir,
        trackerFiles: [],
        reviewFirst: true,
      });
      expect(inspection.skipped).toBe(true);
      expect(inspection.ok).toBe(true);
      expect(inspection.summary).toContain("no changed files");
    });
  });

  it("detects changed files from git when the event tracker is empty", async () => {
    const { deps } = makeDeps(
      { profile: "standard", commands: { typecheck: "true", test: "true" } },
      {
        resultFor: (cmd) =>
          cmd[0] === "git"
            ? { stdout: " M src/from-git.ts\0" }
            : cmd.join(" ") === "true"
              ? {}
              : { exitCode: 1 },
      },
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision === "blocked") {
      expect(verdict.changedFiles).toEqual(["src/from-git.ts"]);
    }
  });

  it("counts blocks per session and stands down after max_blocks", async () => {
    const raw: Config = {
      profile: "standard",
      commands: { typecheck: "false", test: "true" },
      gate: { max_blocks: 2 },
    };
    const first = makeDeps(raw, {
      trackerFiles: ["src/a.ts"],
      sessionID: "sess",
      resultFor: FAIL_FALSE,
    });
    const v1 = await evaluateCompletion(first.deps);
    expect(v1.decision).toBe("blocked");
    expect(await first.blockCounts.get("sess")).toBe(1);

    const second = makeDeps(raw, {
      trackerFiles: ["src/a.ts"],
      sessionID: "sess",
      resultFor: FAIL_FALSE,
    });
    await second.blockCounts.increment("sess"); // continue the same session's count
    const v2 = await evaluateCompletion(second.deps);
    expect(v2.decision).toBe("blocked");
    expect(await second.blockCounts.get("sess")).toBe(2);

    const third = makeDeps(raw, {
      trackerFiles: ["src/a.ts"],
      sessionID: "sess",
      resultFor: FAIL_FALSE,
    });
    await third.blockCounts.increment("sess");
    await third.blockCounts.increment("sess");
    const v3 = await evaluateCompletion(third.deps);
    expect(v3.decision).toBe("standdown");
    if (v3.decision === "standdown") {
      expect(v3.summary).toContain("standing down");
      expect(v3.summary).toContain("Do not claim the work is complete");
    }
    // standdown resets state
    expect(third.blockCounts.size).toBe(0);
    expect(third.tracker.getChangedFiles()).toEqual([]);
  });

  it("advisory never blocks: reports loudly and passes", async () => {
    const { deps, entries } = makeDeps(
      { profile: "advisory", commands: { typecheck: "false", test: "true" } },
      { trackerFiles: ["src/a.ts"], resultFor: FAIL_FALSE },
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("pass");
    expect(verdict.note).toContain("advisory");
    expect(entries.some((e) => e.level === "error")).toBe(true);
  });

  it("advisory also reports the missing review artifact without blocking", async () => {
    const { deps } = makeDeps(
      { profile: "advisory", commands: { typecheck: "true", test: "true" } },
      { trackerFiles: ["src/a.ts"] },
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("pass");
    expect(verdict.note).toContain("peer-review loop has not run");
  });

  it("off profile always passes without running anything", async () => {
    const { deps, entries } = makeDeps(
      { profile: "off", commands: { typecheck: "false", test: "false" } },
      { trackerFiles: ["src/a.ts"] },
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("pass");
    expect(entries).toHaveLength(0);
  });

  it("gate.require_review: false disables the review requirement", async () => {
    const { deps } = makeDeps(
      {
        profile: "standard",
        commands: { typecheck: "true", test: "true" },
        gate: { require_review: false },
      },
      { trackerFiles: ["src/a.ts"] },
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("pass");
  });

  describe("no-progress early stand-down (Phase 30)", () => {
    const RED = {
      profile: "standard",
      commands: { typecheck: "false", test: "true" },
      gate: { require_review: false, max_blocks: 10 },
    } as const;

    async function redDeps(files: string[]) {
      await writeArtifact(REVIEW_ARTIFACT_REL);
      return makeDeps({ ...RED }, { trackerFiles: files, resultFor: FAIL_FALSE });
    }

    it("stands down on the third identical evaluation with no new edits", async () => {
      const { deps, tracker, blockCounts, stuckSnapshots } = await redDeps(["src/a.ts"]);
      expect((await evaluateCompletion(deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(deps)).decision).toBe("blocked");
      const third = await evaluateCompletion(deps);
      expect(third.decision).toBe("standdown");
      if (third.decision === "standdown") {
        expect(third.reason).toBe("gate");
        expect(third.summary).toContain("identical failure");
        expect(third.summary).toContain("STILL unmet");
      }
      // Early stand-down clears working state but records the standdown
      // memory (plan 35): identical follow-up idles stay silent.
      expect(tracker.getChangedFiles()).toEqual([]);
      expect(await blockCounts.get("s1")).toBe(0);
      const memory = await stuckSnapshots.get("s1");
      expect(memory?.stoodDownKey).toMatch(/^[0-9a-f]{64}$/);
      expect(memory?.reuses).toBe(0);
    });

    it("a second identical evaluation still blocks (one investigate cycle tolerated)", async () => {
      const { deps } = await redDeps(["src/a.ts"]);
      expect((await evaluateCompletion(deps)).decision).toBe("blocked");
      const second = await evaluateCompletion(deps);
      expect(second.decision).toBe("blocked");
      if (second.decision === "blocked") expect(second.blockCount).toBe(2);
    });

    it("a moved tree resets the repeat count", async () => {
      const { deps, tracker } = await redDeps(["src/a.ts"]);
      expect((await evaluateCompletion(deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(deps)).decision).toBe("blocked");
      tracker.add("src/b.ts");
      expect((await evaluateCompletion(deps)).decision).toBe("blocked");
      // One more identical round is still only the first repeat of the new streak.
      expect((await evaluateCompletion(deps)).decision).toBe("blocked");
    });

    it("a changed failure signature resets the repeat count", async () => {
      // Mutable results: fail typecheck twice, then fail test instead.
      const results = new Map([
        ["check-a", 1],
        ["check-b", 0],
      ]);
      const resultFor = (cmd: string[]) =>
        cmd[0] === "git" ? NO_GIT() : { exitCode: results.get(cmd[0]) ?? 0 };
      await writeArtifact(REVIEW_ARTIFACT_REL);
      const { deps } = makeDeps(
        {
          profile: "standard",
          commands: { typecheck: "check-a", test: "check-b" },
          gate: { require_review: false, max_blocks: 10 },
        },
        { trackerFiles: ["src/a.ts"], resultFor },
      );
      expect((await evaluateCompletion(deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(deps)).decision).toBe("blocked");
      // Same tree, but the failing step changes typecheck -> test.
      results.set("check-a", 0);
      results.set("check-b", 1);
      const changed = await evaluateCompletion(deps);
      expect(changed.decision).toBe("blocked");
      // A further identical round is only the first repeat of the new streak.
      expect((await evaluateCompletion(deps)).decision).toBe("blocked");
    });

    it("a pass clears the snapshot (no phantom stand-down later)", async () => {
      const first = await redDeps(["src/a.ts"]);
      expect((await evaluateCompletion(first.deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(first.deps)).decision).toBe("blocked");
      // Fix the tree, reusing the same stores: the pass must clear them.
      const green = makeDeps(
        {
          profile: "standard",
          commands: { typecheck: "true", test: "true" },
          gate: { require_review: false, max_blocks: 10 },
        },
        { trackerFiles: ["src/a.ts"] },
      );
      green.deps.blockCounts = first.blockCounts;
      green.deps.stuckSnapshots = first.stuckSnapshots;
      expect((await evaluateCompletion(green.deps)).decision).toBe("pass");
      // Back to red with the same files and stores: fresh streak, blocks again.
      const redAgain = makeDeps({ ...RED }, { trackerFiles: ["src/a.ts"], resultFor: FAIL_FALSE });
      redAgain.deps.blockCounts = first.blockCounts;
      redAgain.deps.stuckSnapshots = first.stuckSnapshots;
      const verdict = await evaluateCompletion(redAgain.deps);
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") expect(verdict.blockCount).toBe(1);
    });

    it("advisory never records snapshots", async () => {
      const { deps, stuckSnapshots } = makeDeps(
        { profile: "advisory", commands: { typecheck: "false" } },
        { trackerFiles: ["src/a.ts"], resultFor: FAIL_FALSE },
      );
      expect((await evaluateCompletion(deps)).decision).toBe("pass");
      expect((await evaluateCompletion(deps)).decision).toBe("pass");
      expect((await evaluateCompletion(deps)).decision).toBe("pass");
      expect(await stuckSnapshots.get("s1")).toBeUndefined();
    });

    it("applies to the review-missing reason too", async () => {
      const { deps } = makeDeps(
        { profile: "standard", commands: { typecheck: "true", test: "true" } },
        { trackerFiles: ["src/a.ts"] },
      );
      expect((await evaluateCompletion(deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(deps)).decision).toBe("blocked");
      const third = await evaluateCompletion(deps);
      expect(third.decision).toBe("standdown");
      if (third.decision === "standdown") expect(third.reason).toBe("review");
    });
  });

  const RED35 = {
    profile: "standard",
    commands: { typecheck: "false", test: "true" },
    gate: { require_review: false, max_blocks: 10 },
  } as const;

  /**
   * Shared failing-gate deps (plan 35): git keeps reporting the dirt so a
   * post-standdown tracker clear still rediscovers the same tree; results
   * are mutable for flake tests; `memo` wires a failure memo. `gitFiles`
   * overrides what git reports (default: `files`) — pass `[]` to simulate
   * git-silent (gitignored) dirt the tracker alone can see.
   */
  async function failDeps(
    opts: {
      files?: string[];
      gitFiles?: string[];
      results?: Map<string, number>;
      advisory?: boolean;
      memo?: boolean;
    } = {},
  ) {
    const files = opts.files ?? ["src/a.ts"];
    await writeArtifact(REVIEW_ARTIFACT_REL);
    const { calls, run } = stubRun((cmd) =>
      cmd[0] === "git"
        ? { stdout: (opts.gitFiles ?? files).map((f) => ` M ${f}\0`).join("") }
        : cmd[0] === "false"
          ? { exitCode: opts.results?.get("false") ?? 1 }
          : {},
    );
    const { entries, log } = stubLog();
    const tracker = createChangedFileTracker();
    for (const f of files) tracker.add(f);
    const raw = opts.advisory ? { ...RED35, profile: "advisory" as const } : { ...RED35 };
    return {
      deps: {
        run,
        config: resolve(raw),
        directory: dir,
        sessionID: "s1",
        tracker,
        blockCounts: createBlockStore(undefined),
        stuckSnapshots: createStuckSnapshotStore(undefined),
        log,
        failureMemo: opts.memo === true ? createFailureMemo() : undefined,
      },
      entries,
      gateRuns: () => calls.filter((c) => c.command[0] !== "git").length,
      tracker,
    };
  }

  describe("standdown memory (plan 35)", () => {
    async function standDown() {
      const built = await failDeps({ files: ["src/a.ts"] });
      expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
      const third = await evaluateCompletion(built.deps);
      expect(third.decision).toBe("standdown");
      return built;
    }

    it("stays silent on the identical tree after standdown", async () => {
      const built = await standDown();
      const runsBefore = built.gateRuns();
      const countersBefore = built.entries.filter((e) => e.message === "gate-counters").length;
      const fourth = await evaluateCompletion(built.deps);
      expect(fourth.decision).toBe("standdown");
      expect(built.gateRuns()).toBe(runsBefore);
      expect(built.entries.filter((e) => e.message === "gate-counters")).toHaveLength(
        countersBefore,
      );
      if (fourth.decision === "standdown") {
        expect(fourth.reason).toBe("gate");
        expect(fourth.summary).toContain("STILL unmet");
      }
    });

    it("re-evaluates after an edit", async () => {
      const built = await standDown();
      const runsBefore = built.gateRuns();
      built.tracker.add("src/b.ts");
      const next = await evaluateCompletion(built.deps);
      expect(next.decision).toBe("blocked");
      expect(built.gateRuns()).toBeGreaterThan(runsBefore);
    });

    it("forces a full re-run after two suppressions", async () => {
      const built = await standDown();
      expect((await evaluateCompletion(built.deps)).decision).toBe("standdown");
      expect((await evaluateCompletion(built.deps)).decision).toBe("standdown");
      const runsBefore = built.gateRuns();
      // Cap exhausted: commands run again to confirm the failure is real.
      const sixth = await evaluateCompletion(built.deps);
      expect(built.gateRuns()).toBeGreaterThan(runsBefore);
      expect(sixth.decision).toBe("standdown");
      if (sixth.decision === "standdown") expect(sixth.reason).toBe("gate");
    });

    it("stays silent on an identical tracker-only tree after standdown", async () => {
      const ignored = "scratch/notes.md";
      await mkdir(join(dir, "scratch"), { recursive: true });
      await writeFile(join(dir, ignored), "session scratch\n");
      const built = await failDeps({ files: [ignored], gitFiles: [] });
      expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(built.deps)).decision).toBe("standdown");
      // The memory's file list is the snapshot's files: the key is computed
      // over it, so the check can reunite it with the rediscovery.
      const snapshot = await built.deps.stuckSnapshots.get("s1");
      expect(snapshot?.stoodDownKey).toMatch(/^[0-9a-f]{64}$/);
      expect(snapshot?.files).toEqual([ignored]);
      // Tracker cleared at standdown and git is silent: the tree is identical,
      // so the memory must settle before the empty-tree skip can pass it.
      expect(built.tracker.getChangedFiles()).toEqual([]);
      const runsBefore = built.gateRuns();
      const countersBefore = built.entries.filter((e) => e.message === "gate-counters").length;
      const fourth = await evaluateCompletion(built.deps);
      expect(fourth.decision).toBe("standdown");
      expect(built.gateRuns()).toBe(runsBefore);
      expect(built.entries.filter((e) => e.message === "gate-counters")).toHaveLength(
        countersBefore,
      );
      if (fourth.decision === "standdown") {
        expect(fourth.reason).toBe("gate");
        expect(fourth.summary).toContain("STILL unmet");
      }
      // The memory survives the silent reuse instead of being cleared.
      expect((await built.deps.stuckSnapshots.get("s1"))?.stoodDownKey).toBe(
        snapshot?.stoodDownKey,
      );
    });

    it("re-evaluates after the ignored file changes", async () => {
      const ignored = "scratch/notes.md";
      await mkdir(join(dir, "scratch"), { recursive: true });
      await writeFile(join(dir, ignored), "session scratch\n");
      const built = await failDeps({ files: [ignored], gitFiles: [] });
      expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(built.deps)).decision).toBe("standdown");
      const runsBefore = built.gateRuns();
      await writeFile(join(dir, ignored), "changed\n");
      // A session edit reaches the tracker through the tool hooks; the disk
      // write above bypasses them, so re-add the file like a hook would.
      built.tracker.add(ignored);
      const next = await evaluateCompletion(built.deps);
      expect(built.gateRuns()).toBeGreaterThan(runsBefore);
      // Same failure, no progress: live commands re-run, then stand down again.
      expect(next.decision).toBe("standdown");
    });

    it("re-evaluates after the ignored file is deleted", async () => {
      const ignored = "scratch/notes.md";
      await mkdir(join(dir, "scratch"), { recursive: true });
      await writeFile(join(dir, ignored), "session scratch\n");
      const built = await failDeps({ files: [ignored], gitFiles: [] });
      expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(built.deps)).decision).toBe("standdown");
      const runsBefore = built.gateRuns();
      await rm(join(dir, ignored));
      // Same hook simulation as above: the tracker reports the deletion even
      // though git cannot see it.
      built.tracker.add(ignored);
      const next = await evaluateCompletion(built.deps);
      // A deletion fingerprints differently from the recorded content, so the
      // memory misses and the tree re-evaluates instead of staying silent.
      expect(built.gateRuns()).toBeGreaterThan(runsBefore);
      expect(next.decision).toBe("standdown");
    });
  });

  describe("failure baseline (plan 38)", () => {
    const BASELINE_REL = ".dev-framework/baseline.json";

    /** Lint-red deps: lint fails per file (`lint:<path>` steps, plan 38 §7). */
    async function lintDeps(
      opts: {
        files?: string[];
        gitFiles?: string[];
        lintExit?: number;
        testExit?: number;
        baseline?: object | "corrupt" | "missing";
        stale?: "notify" | "fail";
        prune?: "manual" | "auto";
        checks?: string[];
        requireReview?: boolean;
        preflight?: string[];
        maxBlocks?: number;
        advisory?: boolean;
        passCache?: boolean;
      } = {},
    ) {
      const files = opts.files ?? ["src/a.ts"];
      for (const f of files) {
        await mkdir(dirname(join(dir, f)), { recursive: true });
        await writeFile(join(dir, f), "export const x = 1;\n");
      }
      const gitFiles = opts.gitFiles ?? [...files];
      const { calls, run } = stubRun((cmd) => {
        if (cmd[0] === "git") return { stdout: gitFiles.map((f) => ` M ${f}\0`).join("") };
        if (cmd[0] === "false") return { exitCode: opts.lintExit ?? 1 };
        if (cmd[0] === "never-fails") return { exitCode: opts.testExit ?? 1 };
        return {};
      });
      const { entries, log } = stubLog();
      const tracker = createChangedFileTracker();
      for (const f of files) tracker.add(f);
      const baselineFile = join(dir, BASELINE_REL);
      if (opts.baseline !== undefined && opts.baseline !== "missing") {
        await mkdir(dirname(baselineFile), { recursive: true });
        await writeFile(
          baselineFile,
          opts.baseline === "corrupt" ? "{ not json" : JSON.stringify(opts.baseline),
        );
      }
      const raw = {
        profile: (opts.advisory === true ? "advisory" : "standard") as "advisory" | "standard",
        commands: {
          test: "true",
          lint: "false",
          ...(opts.testExit !== undefined ? { test: "never-fails" } : {}),
        },
        gate: {
          run_typecheck: false,
          require_review: opts.requireReview ?? false,
          max_blocks: opts.maxBlocks ?? 10,
          lint_changed: true,
          ...(opts.baseline === undefined
            ? {}
            : {
                baseline: {
                  file: BASELINE_REL,
                  checks: opts.checks ?? ["lint"],
                  ...(opts.stale === undefined ? {} : { stale: opts.stale }),
                  ...(opts.prune === undefined ? {} : { prune: opts.prune }),
                },
              }),
        },
        ...(opts.preflight === undefined ? {} : { preflight: opts.preflight }),
      };
      const deps = {
        run,
        config: resolve(raw),
        directory: dir,
        sessionID: "s1",
        tracker,
        blockCounts: createBlockStore(undefined),
        stuckSnapshots: createStuckSnapshotStore(undefined),
        log,
        ...(opts.passCache === true ? { passCache: createPassCache() } : {}),
      };
      const gateRuns = () => calls.filter((c) => c.command[0] !== "git").length;
      const counters = () => entries.filter((e) => e.message === "gate-counters");
      const baselined = () => counters().filter((e) => e.extra?.baselined === true);
      return { deps, entries, tracker, gateRuns, counters, baselined, gitFiles, baselineFile };
    }

    const pairEntry = (signature: string, files: string[]) => ({
      version: 1 as const,
      entries: [
        {
          signature,
          files,
          acceptedAt: "2026-12-10",
          by: "X",
          reason: "legacy lint debt",
        },
      ],
    });

    it("passes with a naming note on a baselined pair, running live", async () => {
      const built = await lintDeps({ baseline: pairEntry("gate:lint:src/a.ts", ["src/a.ts"]) });
      const first = await evaluateCompletion(built.deps);
      expect(first.decision).toBe("pass");
      if (first.decision === "pass") {
        expect(first.note).toContain("Known failures accepted in baseline");
        expect(first.note).toContain("gate:lint:src/a.ts");
        expect(first.note).toContain("legacy lint debt");
        expect(first.note).toContain("0 new failures");
      }
      expect(built.gateRuns()).toBe(2);
      expect(built.baselined()).toHaveLength(1);
      expect(await built.deps.blockCounts.get("s1")).toBe(0);
    });

    it("re-runs live (no pass-cache replay) after a baselined pass", async () => {
      const built = await lintDeps({
        baseline: pairEntry("gate:lint:src/a.ts", ["src/a.ts"]),
        passCache: true,
      });
      expect((await evaluateCompletion(built.deps)).decision).toBe("pass");
      const second = await evaluateCompletion(built.deps);
      expect(second.decision).toBe("pass");
      expect(built.gateRuns()).toBe(4);
      expect(built.baselined()).toHaveLength(2);
      expect(built.deps.passCache?.key).toBeNull();
    });

    it("blocks on a new failing file and names re-baselining", async () => {
      const built = await lintDeps({ baseline: pairEntry("gate:lint:src/a.ts", ["src/a.ts"]) });
      await mkdir(dirname(join(dir, "src/b.ts")), { recursive: true });
      await writeFile(join(dir, "src/b.ts"), "export const y = 2;\n");
      built.gitFiles.push("src/b.ts");
      built.tracker.add("src/b.ts");
      const verdict = await evaluateCompletion(built.deps);
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") {
        expect(verdict.summary).toContain("df baseline --write");
      }
      expect(built.baselined()).toHaveLength(0);
    });

    it("reports a fixed failure on the pass note without touching the file", async () => {
      const file = pairEntry("gate:lint:src/a.ts", ["src/a.ts"]);
      const built = await lintDeps({ baseline: file, lintExit: 0 });
      const verdict = await evaluateCompletion(built.deps);
      expect(verdict.decision).toBe("pass");
      if (verdict.decision === "pass") {
        expect(verdict.note).toContain("no longer fails");
        expect(verdict.note).toContain("df baseline --prune");
      }
      expect(JSON.parse(readFileSync(built.baselineFile, "utf8"))).toEqual(file);
    });

    it("fails closed on a corrupt baseline file", async () => {
      const built = await lintDeps({ baseline: "corrupt" });
      const verdict = await evaluateCompletion(built.deps);
      expect(verdict.decision).toBe("blocked");
      expect(
        built.entries.some((e) => e.level === "error" && e.message.includes(BASELINE_REL)),
      ).toBe(true);
    });

    it("falls through with a one-line log when the file is missing", async () => {
      const built = await lintDeps({ baseline: "missing" });
      const verdict = await evaluateCompletion(built.deps);
      expect(verdict.decision).toBe("blocked");
      expect(
        built.entries.some((e) => e.level === "error" && e.message.includes("df baseline --write")),
      ).toBe(true);
    });

    it("blocks with a prune notice on a stale entry in notify mode", async () => {
      const stale = pairEntry("gate:lint:src/old.ts", ["src/old.ts"]);
      const built = await lintDeps({ baseline: stale, lintExit: 0, testExit: 1 });
      const verdict = await evaluateCompletion(built.deps);
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") {
        expect(verdict.summary).toContain("no longer fails");
        expect(verdict.summary).toContain("df baseline --prune");
      }
      expect(JSON.parse(readFileSync(built.baselineFile, "utf8"))).toEqual(stale);
    });

    it("blocks on a stale entry in fail mode, downgrades in advisory", async () => {
      const stale = pairEntry("gate:lint:src/old.ts", ["src/old.ts"]);
      const failing = await lintDeps({ baseline: stale, stale: "fail", lintExit: 0, testExit: 1 });
      const blocked = await evaluateCompletion(failing.deps);
      expect(blocked.decision).toBe("blocked");
      if (blocked.decision === "blocked") {
        expect(blocked.summary).toContain("df baseline --prune");
      }
      const notified = await lintDeps({ baseline: stale, testExit: 1, advisory: true });
      const passed = await evaluateCompletion(notified.deps);
      expect(passed.decision).toBe("pass");
    });

    it("auto-prunes a stale entry, logs it, and still blocks on merits", async () => {
      const stale = pairEntry("gate:lint:src/old.ts", ["src/old.ts"]);
      const built = await lintDeps({ baseline: stale, prune: "auto", lintExit: 0, testExit: 1 });
      const verdict = await evaluateCompletion(built.deps);
      expect(verdict.decision).toBe("blocked");
      expect(JSON.parse(readFileSync(built.baselineFile, "utf8"))).toEqual({
        version: 1,
        entries: [],
      });
      expect(built.entries.some((e) => e.message.includes("gate:lint:src/old.ts"))).toBe(true);
    });

    it("never prunes a partially stale entry", async () => {
      const partial = pairEntry("gate:lint:src/a.ts,test", ["src/a.ts"]);
      const built = await lintDeps({ baseline: partial, prune: "auto" });
      const verdict = await evaluateCompletion(built.deps);
      expect(verdict.decision).toBe("blocked");
      expect(JSON.parse(readFileSync(built.baselineFile, "utf8"))).toEqual(partial);
    });

    it("blocks on merits when the prune write fails", async () => {
      const stale = pairEntry("gate:lint:src/old.ts", ["src/old.ts"]);
      const built = await lintDeps({ baseline: stale, prune: "auto", lintExit: 0, testExit: 1 });
      fpGate.failWrites.add(built.baselineFile);
      const verdict = await evaluateCompletion(built.deps);
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") expect(verdict.reason).toBe("gate");
      expect(
        built.entries.some(
          (e) => e.level === "error" && e.message.includes("baseline prune failed"),
        ),
      ).toBe(true);
      expect(JSON.parse(readFileSync(built.baselineFile, "utf8"))).toEqual(stale);
    });

    it("never consults the baseline for review, preflight, or weakened failures", async () => {
      const entry = pairEntry("gate:lint:src/a.ts", ["src/a.ts"]);
      const review = await lintDeps({ baseline: entry, requireReview: true });
      const reviewVerdict = await evaluateCompletion(review.deps);
      expect(reviewVerdict.decision).toBe("blocked");
      if (reviewVerdict.decision === "blocked") expect(reviewVerdict.reason).toBe("review");

      const preflight = await lintDeps({ baseline: entry, preflight: ["Survey the module"] });
      const preflightVerdict = await evaluateCompletion(preflight.deps);
      // Preflight-open outranks the gate failure in the guard, so the
      // baseline is never consulted: still blocked, never a baselined pass.
      expect(preflightVerdict.decision).toBe("blocked");
      expect(preflight.baselined()).toHaveLength(0);

      const weak = await lintDeps({ baseline: entry, maxBlocks: 3 });
      const { snapshotEnforceable } = await import("../src/core/weakening.js");
      const strong = resolve({
        profile: "standard",
        commands: { test: "true", lint: "false" },
        gate: { run_typecheck: false, require_review: false, max_blocks: 10, lint_changed: true },
      });
      const weakenedVerdict = await evaluateCompletion({
        ...weak.deps,
        baseline: snapshotEnforceable(strong),
      });
      expect(weakenedVerdict.decision).toBe("blocked");
      if (weakenedVerdict.decision === "blocked") expect(weakenedVerdict.reason).toBe("weakened");
    });

    it("stays silent on pre-existing standdown memory, then honors the baseline", async () => {
      const built = await lintDeps({ baseline: "missing" });
      expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
      expect((await evaluateCompletion(built.deps)).decision).toBe("standdown");
      await mkdir(dirname(built.baselineFile), { recursive: true });
      await writeFile(
        built.baselineFile,
        JSON.stringify(pairEntry("gate:lint:src/a.ts", ["src/a.ts"])),
      );
      const runsBefore = built.gateRuns();
      expect((await evaluateCompletion(built.deps)).decision).toBe("standdown");
      expect(built.gateRuns()).toBe(runsBefore);
      expect(built.baselined()).toHaveLength(0);
      expect((await evaluateCompletion(built.deps)).decision).toBe("standdown");
      const sixth = await evaluateCompletion(built.deps);
      expect(sixth.decision).toBe("pass");
      if (sixth.decision === "pass") expect(sixth.note).toContain("0 new failures");
      expect(built.baselined()).toHaveLength(1);
    });
  });

  describe("failure memo (plan 35)", () => {
    it("replays identical failures without re-running commands", async () => {
      const built = await failDeps({ results: new Map([["false", 1]]), memo: true });
      const first = await evaluateCompletion(built.deps);
      expect(first.decision).toBe("blocked");
      const runsBefore = built.gateRuns();
      expect(runsBefore).toBeGreaterThan(0);
      const second = await evaluateCompletion(built.deps);
      expect(second.decision).toBe("blocked");
      expect(built.gateRuns()).toBe(runsBefore);
      if (second.decision === "blocked" && first.decision === "blocked") {
        expect(second.reason).toBe(first.reason);
        // The trailing block-count line is policy state, not inspection
        // content — strip it before comparing replay equality.
        const stripBlocks = (summary: string) =>
          summary.replace(/\n\(Block \d+\/\d+ this session\.\)$/, "");
        expect(stripBlocks(second.summary)).toBe(stripBlocks(first.summary));
      }
    });

    it("marks replayed evaluations in the counters", async () => {
      const built = await failDeps({ results: new Map([["false", 1]]), memo: true });
      await evaluateCompletion(built.deps);
      await evaluateCompletion(built.deps);
      const counters = built.entries.filter((e) => e.message === "gate-counters");
      expect(counters).toHaveLength(2);
      expect(counters[0]?.extra).not.toHaveProperty("replayed");
      expect(counters[1]?.extra).toMatchObject({ replayed: true });
    });

    it("advisory evaluations always run live commands", async () => {
      const built = await failDeps({
        results: new Map([["false", 1]]),
        memo: true,
        advisory: true,
      });
      expect((await evaluateCompletion(built.deps)).decision).toBe("pass");
      const runsBefore = built.gateRuns();
      expect((await evaluateCompletion(built.deps)).decision).toBe("pass");
      expect(built.gateRuns()).toBeGreaterThan(runsBefore);
    });

    it("re-runs after a content change (memo invalidation)", async () => {
      const built = await failDeps({ results: new Map([["false", 1]]), memo: true });
      expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
      const runsBefore = built.gateRuns();
      // Same names, new bytes: the fingerprint misses and commands re-run.
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(join(dir, "src/a.ts"), "changed\n");
      const next = await evaluateCompletion(built.deps);
      expect(next.decision).toBe("blocked");
      expect(built.gateRuns()).toBeGreaterThan(runsBefore);
    });

    it("manual verifyGate always runs live commands", async () => {
      const built = await failDeps({ results: new Map([["false", 1]]), memo: true });
      const { verifyGate } = await import("../src/core/commands.js");
      const before = built.gateRuns();
      const first = await verifyGate(built.deps.run, dir, built.deps.config, ["src/a.ts"]);
      expect(first.verdict).toBe("FAIL");
      const second = await verifyGate(built.deps.run, dir, built.deps.config, ["src/a.ts"]);
      expect(second.verdict).toBe("FAIL");
      // Both spawned suites; a memo hit would have held runs at before + 2.
      expect(built.gateRuns()).toBeGreaterThan(before + 2);
    });

    it("neither replays nor records when the tree is unreadable", async () => {
      const built = await failDeps({ results: new Map([["false", 1]]), memo: true });
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(join(dir, "src/a.ts"), "x\n");
      await chmod(join(dir, "src/a.ts"), 0o000);
      try {
        expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
        expect(built.deps.failureMemo?.fingerprint).toBeNull();
        const runsBefore = built.gateRuns();
        expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
        expect(built.gateRuns()).toBeGreaterThan(runsBefore);
      } finally {
        await chmod(join(dir, "src/a.ts"), 0o644);
      }
    });

    it("forces a full re-run after two replays, recovering from flakes", async () => {
      await writeArtifact(REVIEW_ARTIFACT_REL);
      const results = new Map([["false", 1]]);
      const { calls, run } = stubRun((cmd) =>
        cmd[0] === "git"
          ? { stdout: " M src/a.ts\0" }
          : cmd[0] === "false"
            ? { exitCode: results.get("false") ?? 1 }
            : {},
      );
      const inspectionDeps = {
        run,
        config: resolve({ ...RED35 }),
        directory: dir,
        trackerFiles: ["src/a.ts"],
        failureMemo: createFailureMemo(),
      };
      const gateRuns = () => calls.filter((c) => c.command[0] !== "git").length;
      expect((await inspectCompletion(inspectionDeps)).ok).toBe(false);
      expect((await inspectCompletion(inspectionDeps)).ok).toBe(false);
      expect(gateRuns()).toBe(2);
      // The flake clears while one replay remains: the replay still reports
      // the recorded failure without spawning anything…
      results.set("false", 0);
      expect((await inspectCompletion(inspectionDeps)).ok).toBe(false);
      expect(gateRuns()).toBe(2);
      // …until the budget forces a live re-run, which passes and clears the memo.
      const recovered = await inspectCompletion(inspectionDeps);
      expect(recovered.ok).toBe(true);
      expect(gateRuns()).toBeGreaterThan(2);
      expect((await inspectCompletion(inspectionDeps)).ok).toBe(true);
    });

    it("falls back to live re-runs when the tree is unreadable", async () => {
      const built = await failDeps({ files: ["src/a.ts"] });
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(join(dir, "src/a.ts"), "x\n");
      await chmod(join(dir, "src/a.ts"), 0o000);
      try {
        expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
        expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
        const third = await evaluateCompletion(built.deps);
        expect(third.decision).toBe("standdown");
        // Unprovable tree: no memory recorded, so the next idle re-runs live.
        const snapshot = await built.deps.stuckSnapshots.get("s1");
        expect(snapshot?.stoodDownKey).toBeUndefined();
        const runsBefore = built.gateRuns();
        expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
        expect(built.gateRuns()).toBeGreaterThan(runsBefore);
      } finally {
        await chmod(join(dir, "src/a.ts"), 0o644);
      }
    });
  });
});

describe("inspectCompletion (side-effect-free inspection)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "df-inspect-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const writeArtifact = async (rel: string, content = REVIEW_BODY) => {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), content);
  };

  function makeInspection(
    raw: Config,
    opts: {
      resultFor?: (command: string[]) => Partial<CommandResult>;
      trackerFiles?: string[];
    } = {},
  ) {
    const { run } = stubRun(opts.resultFor ?? GITLESS_PASS);
    const tracker = createChangedFileTracker();
    for (const f of opts.trackerFiles ?? []) tracker.add(f);
    // Memory-backed store (no ctx.storage in unit tests).
    const blockCounts = createBlockStore(undefined);
    const config = resolve(raw);
    return { run, config, directory: dir, tracker, blockCounts };
  }

  it("reports ok for green commands plus valid review, mutating nothing", async () => {
    await writeArtifact(REVIEW_ARTIFACT_REL);
    const { run, config, directory, tracker, blockCounts } = makeInspection(
      { profile: "standard", commands: { typecheck: "true", test: "true" } },
      { trackerFiles: ["src/a.ts"] },
    );
    const inspection = await inspectCompletion({
      run,
      config,
      directory,
      trackerFiles: tracker.getChangedFiles(),
    });
    expect(inspection.ok).toBe(true);
    expect(inspection.reviewMissing).toBe(false);
    expect(inspection.summary).toContain("completion gate passed");
    // No mutation: tracker keeps its files, block counts stay empty.
    expect(tracker.getChangedFiles()).toEqual(["src/a.ts"]);
    expect(await blockCounts.get("s1")).toBe(0);
    expect(blockCounts.size).toBe(0);
  });

  it("reports reviewMissing when files changed but the review artifact is missing", async () => {
    const { run, config, directory, tracker, blockCounts } = makeInspection(
      { profile: "standard", commands: { typecheck: "true", test: "true" } },
      { trackerFiles: ["src/a.ts"] },
    );
    const inspection = await inspectCompletion({
      run,
      config,
      directory,
      trackerFiles: tracker.getChangedFiles(),
    });
    expect(inspection.ok).toBe(false);
    expect(inspection.reviewRequired).toBe(true);
    expect(inspection.reviewMissing).toBe(true);
    expect(inspection.summary).toContain("peer-review loop has not run");
    expect(tracker.getChangedFiles()).toEqual(["src/a.ts"]);
    expect(blockCounts.size).toBe(0);
  });

  it("reports failure when a command fails even though the review artifact exists", async () => {
    await writeArtifact(REVIEW_ARTIFACT_REL);
    // The stub runner passes everything: fail the `false` binary explicitly.
    const failFalse = (cmd: string[]) => {
      if (cmd[0] === "git") return { stderr: "not a git repository", exitCode: 128 };
      if (cmd[0] === "false") return { exitCode: 1 };
      return {};
    };
    const { run, config, directory } = makeInspection(
      { profile: "standard", commands: { typecheck: "false", test: "true" } },
      { resultFor: failFalse, trackerFiles: ["src/a.ts"] },
    );
    const inspection = await inspectCompletion({
      run,
      config,
      directory,
      trackerFiles: ["src/a.ts"],
    });
    expect(inspection.ok).toBe(false);
    expect(inspection.report.ok).toBe(false);
    expect(inspection.summary).toContain("completion gate FAILED");
  });

  it("reports ok with a skip note when nothing changed", async () => {
    const { run, config, directory } = makeInspection({ profile: "standard" });
    const inspection = await inspectCompletion({ run, config, directory, trackerFiles: [] });
    expect(inspection.ok).toBe(true);
    expect(inspection.summary).toContain("no changed files");
  });

  it("reports ok when the profile is off", async () => {
    const { run, config, directory } = makeInspection(
      { profile: "off", commands: { typecheck: "false" } },
      { trackerFiles: ["src/a.ts"] },
    );
    const inspection = await inspectCompletion({
      run,
      config,
      directory,
      trackerFiles: ["src/a.ts"],
    });
    expect(inspection.ok).toBe(true);
    expect(inspection.summary).toContain("disabled");
  });

  it("includes git-discovered files when the tracker is empty", async () => {
    const withGit = (cmd: string[]) =>
      cmd[0] === "git" ? { stdout: " M src/git.ts\0", exitCode: 0 } : {};
    const { run, config, directory } = makeInspection(
      { profile: "standard", commands: { typecheck: "true", test: "true" } },
      { resultFor: withGit },
    );
    const inspection = await inspectCompletion({ run, config, directory, trackerFiles: [] });
    expect(inspection.changedFiles).toEqual(["src/git.ts"]);
    // Standard profile requires review, so the inspection fails on review —
    // the point is the git file got the gate running at all.
    expect(inspection.reviewMissing).toBe(true);
    expect(inspection.ok).toBe(false);
  });
});

describe("gate-ignore hotlist (matchGateIgnore / filterGateIgnored)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "df-ignore-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function makeInspection(
    raw: Config,
    opts: {
      resultFor?: (command: string[]) => Partial<CommandResult>;
      trackerFiles?: string[];
      sessionIgnores?: string[];
    } = {},
  ) {
    const { run } = stubRun(opts.resultFor ?? GITLESS_PASS);
    const config = resolve(raw);
    return { run, config, directory: dir, sessionIgnores: opts.sessionIgnores ?? [] };
  }

  it("matches config patterns against nested relative paths", () => {
    const config = resolve({ profile: "standard", gate: { ignore: ["scratch/**"] } });
    expect(matchGateIgnore(config, [], "scratch/notes.md", "/project")).toBe("scratch/**");
  });

  it("relativizes absolute paths against the directory", () => {
    const config = resolve({ profile: "standard", gate: { ignore: ["dist/**"] } });
    expect(matchGateIgnore(config, [], "/project/dist/out.js", "/project")).toBe("dist/**");
  });

  it("matches slash-less patterns against basenames at any depth", () => {
    const config = resolve({ profile: "standard", gate: { ignore: ["*.local"] } });
    expect(matchGateIgnore(config, [], "config/app.local", "/project")).toBe("*.local");
  });

  it("matches session additions independently of config", () => {
    const config = resolve({ profile: "standard" });
    expect(matchGateIgnore(config, ["wip/**"], "wip/draft.md", "/project")).toBe("wip/**");
    expect(matchGateIgnore(config, [], "wip/draft.md", "/project")).toBeUndefined();
  });

  it("returns undefined when nothing matches", () => {
    const config = resolve({ profile: "standard", gate: { ignore: ["dist/**"] } });
    expect(matchGateIgnore(config, [], "src/main.ts", "/project")).toBeUndefined();
  });

  it("normalizes aliased paths before matching", () => {
    const config = resolve({ profile: "standard", gate: { ignore: ["dist/**"] } });
    expect(matchGateIgnore(config, [], "././dist/out.js", "/project")).toBe("dist/**");
    expect(matchGateIgnore(config, [], "src/../dist/out.js", "/project")).toBe("dist/**");
  });

  it("filterGateIgnored drops both config and session patterns", () => {
    const config = resolve({ profile: "standard", gate: { ignore: ["scratch/**"] } });
    expect(
      filterGateIgnored(config, ["wip/**"], ["src/a.ts", "scratch/n.md", "wip/d.md"], "/project"),
    ).toEqual(["src/a.ts"]);
  });

  it("filterGateIgnored always drops the framework review-freshness record", () => {
    const config = resolve({ profile: "standard" });
    expect(
      filterGateIgnored(
        config,
        [],
        ["src/a.ts", REVIEW_FRESHNESS_REL, "/project/.dev-framework/review-freshness.json"],
        "/project",
      ),
    ).toEqual(["src/a.ts"]);
  });

  it("inspectCompletion drops a session-ignored file from the whole gate", async () => {
    const { run, config, directory, sessionIgnores } = makeInspection(
      { profile: "standard", commands: { typecheck: "true", test: "true" } },
      { trackerFiles: ["scratch/notes.md"], sessionIgnores: ["scratch/**"] },
    );
    const inspection = await inspectCompletion({
      run,
      config,
      directory,
      trackerFiles: ["scratch/notes.md"],
      sessionIgnores,
    });
    expect(inspection.changedFiles).toEqual([]);
    expect(inspection.ok).toBe(true);
    expect(inspection.summary).toContain("no changed files");
  });

  it("inspectCompletion drops a config-ignored file from the whole gate", async () => {
    const { run, config, directory } = makeInspection(
      {
        profile: "standard",
        commands: { typecheck: "true", test: "true" },
        gate: { ignore: ["scratch/**"] },
      },
      { trackerFiles: ["scratch/notes.md"] },
    );
    const inspection = await inspectCompletion({
      run,
      config,
      directory,
      trackerFiles: ["scratch/notes.md"],
    });
    expect(inspection.changedFiles).toEqual([]);
    expect(inspection.ok).toBe(true);
  });

  it("review coverage names only the uncovered file, never the ignored one", async () => {
    const { run, config, directory, sessionIgnores } = makeInspection(
      { profile: "standard", commands: { typecheck: "true", test: "true" } },
      { trackerFiles: ["src/a.ts", "scratch/notes.md"], sessionIgnores: ["scratch/**"] },
    );
    const inspection = await inspectCompletion({
      run,
      config,
      directory,
      trackerFiles: ["src/a.ts", "scratch/notes.md"],
      sessionIgnores,
    });
    expect(inspection.changedFiles).toEqual(["src/a.ts"]);
    expect(inspection.reviewMissing).toBe(true);
    expect(inspection.summary).toContain("src/a.ts");
    expect(inspection.summary).not.toContain("scratch/notes.md");
  });
});

describe("passCache", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "df-passcache-"));
    await writeFile(join(dir, "a.ts"), "const x = 1;\n");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const cacheableConfig = () =>
    resolve({
      profile: "standard",
      commands: { test: "npm test" },
      gate: { run_typecheck: false, require_review: false },
    });

  const nonGitCalls = (calls: RunCall[]) => calls.filter((c) => c.command[0] !== "git");

  it("replays a clean pass without re-running gate commands", async () => {
    const config = cacheableConfig();
    const { calls, run } = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    const passCache = createPassCache();
    const deps = { run, config, directory: dir, trackerFiles: ["a.ts"], passCache };

    const first = await inspectCompletion(deps);
    expect(first.ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(1);

    const second = await inspectCompletion(deps);
    expect(second.ok).toBe(true);
    expect(second.summary).toBe(first.summary);
    // The second inspection spawned nothing but the (cheap) git discovery.
    expect(nonGitCalls(calls)).toHaveLength(1);
  });

  describe("verifyGate pass-cache write-through (plan 55)", () => {
    const idleRun = async (
      run: RunCommand,
      config: ReturnType<typeof cacheableConfig>,
      tracker: ReturnType<typeof createChangedFileTracker>,
      passCache: PassCache,
      baseline?: EnforceableSnapshot,
    ) => {
      const { log } = stubLog();
      return evaluateCompletion({
        run,
        config,
        directory: dir,
        sessionID: "s1",
        tracker,
        blockCounts: createBlockStore(undefined),
        stuckSnapshots: createStuckSnapshotStore(undefined),
        passCache,
        log,
        ...(baseline !== undefined ? { baseline } : {}),
      });
    };

    it("always runs manual verify live twice while banking the clean pass", async () => {
      const { verifyGate } = await import("../src/core/commands.js");
      const config = cacheableConfig();
      const { calls, run } = stubRun(GITLESS_PASS);
      const tracker = createChangedFileTracker();
      tracker.add("a.ts", dir);
      const passCache = createPassCache();
      const cacheArgs = sessionVerifyCache({ passCache, tracker });

      const first = await verifyGate(
        run,
        dir,
        config,
        tracker.getChangedFiles(),
        [],
        undefined,
        cacheArgs,
      );
      expect(first.verdict).toBe("PASS");
      expect(first.report.steps.length).toBeGreaterThan(0);
      expect(passCache.key).not.toBeNull();

      const second = await verifyGate(
        run,
        dir,
        config,
        tracker.getChangedFiles(),
        [],
        undefined,
        cacheArgs,
      );
      expect(second.verdict).toBe("PASS");
      expect(second.report.steps.length).toBeGreaterThan(0);
      expect(nonGitCalls(calls)).toHaveLength(2);
    });

    it("lets a following idle evaluation reuse the manual clean pass", async () => {
      const { verifyGate } = await import("../src/core/commands.js");
      const config = cacheableConfig();
      const { calls, run } = stubRun(GITLESS_PASS);
      const tracker = createChangedFileTracker();
      tracker.add("a.ts", dir);
      const passCache = createPassCache();
      const cacheArgs = sessionVerifyCache({ passCache, tracker });

      await verifyGate(run, dir, config, tracker.getChangedFiles(), [], undefined, cacheArgs);
      expect(nonGitCalls(calls)).toHaveLength(1);

      const verdict = await idleRun(run, config, tracker, passCache);
      expect(verdict.decision).toBe("pass");
      expect(nonGitCalls(calls)).toHaveLength(1);
    });

    it("re-runs idle commands live after an edit following the manual pass", async () => {
      const { verifyGate } = await import("../src/core/commands.js");
      const config = cacheableConfig();
      const { calls, run } = stubRun(GITLESS_PASS);
      const tracker = createChangedFileTracker();
      tracker.add("a.ts", dir);
      const passCache = createPassCache();

      await verifyGate(
        run,
        dir,
        config,
        tracker.getChangedFiles(),
        [],
        undefined,
        sessionVerifyCache({ passCache, tracker }),
      );
      expect(nonGitCalls(calls)).toHaveLength(1);

      await writeFile(join(dir, "a.ts"), "const x = 99; // edited after verify\n");
      const verdict = await idleRun(run, config, tracker, passCache);
      expect(verdict.decision).toBe("pass");
      expect(nonGitCalls(calls)).toHaveLength(2);
    });

    it("never lets an existing cached idle pass skip a manual verify", async () => {
      const { verifyGate } = await import("../src/core/commands.js");
      const config = cacheableConfig();
      const { calls, run } = stubRun(GITLESS_PASS);
      const tracker = createChangedFileTracker();
      tracker.add("a.ts", dir);
      const passCache = createPassCache();

      // Seed via inspectCompletion (stores passCache without clearing tracker,
      // unlike evaluateCompletion whose PASS cleanup removes passed files).
      const seeded = await inspectCompletion({
        run,
        config,
        directory: dir,
        trackerFiles: tracker.getChangedFiles(),
        passCache,
      });
      expect(seeded.ok).toBe(true);
      expect(passCache.key).not.toBeNull();
      expect(nonGitCalls(calls)).toHaveLength(1);

      const manual = await verifyGate(
        run,
        dir,
        config,
        tracker.getChangedFiles(),
        [],
        undefined,
        sessionVerifyCache({ passCache, tracker }),
      );
      expect(manual.verdict).toBe("PASS");
      expect(manual.report.steps.length).toBeGreaterThan(0);
      expect(nonGitCalls(calls)).toHaveLength(2);
    });

    it("banks no pass when manual verify fails and clears any prior entry", async () => {
      const { verifyGate } = await import("../src/core/commands.js");
      const config = cacheableConfig();
      const clean = stubRun(GITLESS_PASS);
      const tracker = createChangedFileTracker();
      tracker.add("a.ts", dir);
      const passCache = createPassCache();
      const cacheArgs = sessionVerifyCache({ passCache, tracker });

      await verifyGate(clean.run, dir, config, tracker.getChangedFiles(), [], undefined, cacheArgs);
      expect(passCache.key).not.toBeNull();

      const failing = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : { exitCode: 1 }));
      const failed = await verifyGate(
        failing.run,
        dir,
        config,
        tracker.getChangedFiles(),
        [],
        undefined,
        cacheArgs,
      );
      expect(failed.verdict).toBe("FAIL");
      expect(passCache.key).toBeNull();
      expect(passCache.summary).toBeNull();

      const after = await idleRun(clean.run, config, tracker, passCache);
      expect(after.decision).toBe("pass");
      // One initial manual pass + one idle live pass after the failed verify.
      expect(nonGitCalls(clean.calls)).toHaveLength(2);
    });

    it("restores a pre-existing passCache entry on a cancelled manual verify", async () => {
      const { verifyGate } = await import("../src/core/commands.js");
      const config = cacheableConfig();
      const { calls, run } = stubRun(GITLESS_PASS);
      const tracker = createChangedFileTracker();
      tracker.add("a.ts", dir);
      const passCache = createPassCache();
      const cacheArgs = sessionVerifyCache({ passCache, tracker });

      await verifyGate(run, dir, config, tracker.getChangedFiles(), [], undefined, cacheArgs);
      const before = { key: passCache.key, summary: passCache.summary };
      expect(before.key).not.toBeNull();

      const controller = new AbortController();
      controller.abort();
      const cancelled = await verifyGate(
        run,
        dir,
        config,
        tracker.getChangedFiles(),
        [],
        controller.signal,
        cacheArgs,
      );
      expect(cancelled.inspection.cancelled).toBe(true);
      expect(passCache).toEqual(before);
      expect(nonGitCalls(calls)).toHaveLength(1);
    });

    it("idle gate refuses a manually banked pass when the profile was weakened", async () => {
      const { verifyGate } = await import("../src/core/commands.js");
      const { snapshotEnforceable } = await import("../src/core/weakening.js");
      const gate = { run_typecheck: false, require_review: false, block_on_failure: true };
      const strictConfig = resolve({ profile: "strict", commands: { test: "npm test" }, gate });
      const weakConfig = resolve({ profile: "advisory", commands: { test: "npm test" }, gate });
      const { calls, run } = stubRun(GITLESS_PASS);
      const tracker = createChangedFileTracker();
      tracker.add("a.ts", dir);
      const passCache = createPassCache();

      await verifyGate(
        run,
        dir,
        strictConfig,
        tracker.getChangedFiles(),
        [],
        undefined,
        sessionVerifyCache({ passCache, tracker }),
      );
      expect(nonGitCalls(calls)).toHaveLength(1);
      expect(passCache.key).not.toBeNull();

      const verdict = await idleRun(
        run,
        weakConfig,
        tracker,
        passCache,
        snapshotEnforceable(strictConfig),
      );
      expect(verdict.decision).toBe("blocked");
      expect(nonGitCalls(calls).length).toBeGreaterThan(1);
    });
  });

  it("re-runs after a tracked file's content changes", async () => {
    const config = cacheableConfig();
    const { calls, run } = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    const passCache = createPassCache();
    const deps = { run, config, directory: dir, trackerFiles: ["a.ts"], passCache };

    await inspectCompletion(deps);
    expect(nonGitCalls(calls)).toHaveLength(1);

    await writeFile(join(dir, "a.ts"), "const x = 2; // changed\n");

    const afterEdit = await inspectCompletion(deps);
    expect(afterEdit.ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(2);
  });

  it("a touch without content change keeps the cached pass", async () => {
    const config = cacheableConfig();
    const { calls, run } = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    const passCache = createPassCache();
    const deps = { run, config, directory: dir, trackerFiles: ["a.ts"], passCache };

    const first = await inspectCompletion(deps);
    expect(first.ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(1);

    // Same bytes, new mtime: the old mtime/size key missed the cache.
    const future = new Date(Date.now() + 5000);
    await utimes(join(dir, "a.ts"), future, future);

    const afterTouch = await inspectCompletion(deps);
    expect(afterTouch.ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(1);
  });

  it("keeps a fresh review fresh when the gate command only touches the covered file", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    await mkdir(join(dir, ".dev-framework"), { recursive: true });
    const source = join(dir, "src/a.ts");
    await writeFile(source, "export const a = 1;\n");
    await writeFile(join(dir, REVIEW_ARTIFACT_REL), REVIEW_BODY);
    const old = new Date("2026-01-01T00:00:00Z");
    const recent = new Date("2026-01-02T00:00:00Z");
    const touched = new Date("2026-01-03T00:00:00Z");
    await utimes(source, old, old);
    await utimes(join(dir, REVIEW_ARTIFACT_REL), recent, recent);
    const config = resolve({
      profile: "standard",
      commands: { test: "npm test" },
      gate: { run_typecheck: false },
    });
    const { run } = stubRun((cmd) => {
      if (cmd[0] === "git") return NO_GIT();
      utimesSync(source, touched, touched); // identical bytes, new mtime
      return {};
    });
    const passCache = createPassCache();
    const inspection = await inspectCompletion({
      run,
      config,
      directory: dir,
      trackerFiles: ["src/a.ts"],
      passCache,
    });
    expect(inspection.reviewState).toBe("present");
    expect(inspection.ok).toBe(true);
  });

  it("does not let its freshness-record write trip the tree-stability check", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    await mkdir(join(dir, ".dev-framework"), { recursive: true });
    const source = join(dir, "src/a.ts");
    await writeFile(source, "export const a = 1;\n");
    await writeFile(join(dir, REVIEW_ARTIFACT_REL), REVIEW_BODY);
    const old = new Date("2026-01-01T00:00:00Z");
    const recent = new Date("2026-01-02T00:00:00Z");
    await utimes(source, old, old);
    await utimes(join(dir, REVIEW_ARTIFACT_REL), recent, recent);
    const config = resolve({
      profile: "standard",
      commands: { test: "npm test" },
      gate: { run_typecheck: false },
    });
    // A project without .dev-framework/.gitignore exposes the plugin's record
    // to git status; its creation must not change the gate's file set.
    const { run } = stubRun((cmd) =>
      cmd[0] === "git"
        ? {
            stdout: ` M src/a.ts\0?? ${REVIEW_FRESHNESS_REL}\0`,
            stderr: "",
            exitCode: 0,
            timedOut: false,
          }
        : {},
    );
    const passCache = createPassCache();
    const inspection = await inspectCompletion({
      run,
      config,
      directory: dir,
      trackerFiles: ["src/a.ts"],
      passCache,
    });
    expect(inspection.reviewState).toBe("present");
    expect(inspection.ok).toBe(true);
    expect(inspection.changedFiles).toEqual(["src/a.ts"]);
  });

  it("identical-content review rewrite keeps the cached pass", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src/a.ts"), "export const a = 1;\n");
    await mkdir(join(dir, ".dev-framework"), { recursive: true });
    await writeFile(join(dir, REVIEW_ARTIFACT_REL), REVIEW_BODY);
    const config = resolve({
      profile: "standard",
      commands: { test: "npm test" },
      gate: { run_typecheck: false },
    });
    const { calls, run } = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    const passCache = createPassCache();
    const deps = { run, config, directory: dir, trackerFiles: ["src/a.ts"], passCache };

    const first = await inspectCompletion(deps);
    expect(first.ok).toBe(true);
    expect(first.reviewState).toBe("present");
    expect(nonGitCalls(calls)).toHaveLength(1);

    // Same bytes, new mtime: the old mtime/size key missed the cache.
    await writeFile(join(dir, REVIEW_ARTIFACT_REL), REVIEW_BODY);
    const future = new Date(Date.now() + 5000);
    await utimes(join(dir, REVIEW_ARTIFACT_REL), future, future);

    const second = await inspectCompletion(deps);
    expect(second.ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(1);
  });

  it("review rewrite with new content invalidates the cached pass", async () => {
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src/a.ts"), "export const a = 1;\n");
    await mkdir(join(dir, ".dev-framework"), { recursive: true });
    await writeFile(join(dir, REVIEW_ARTIFACT_REL), REVIEW_BODY);
    const config = resolve({
      profile: "standard",
      commands: { test: "npm test" },
      gate: { run_typecheck: false },
    });
    const { calls, run } = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    const passCache = createPassCache();
    const deps = { run, config, directory: dir, trackerFiles: ["src/a.ts"], passCache };

    const first = await inspectCompletion(deps);
    expect(first.ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(1);

    await writeFile(
      join(dir, REVIEW_ARTIFACT_REL),
      `${REVIEW_BODY} Addendum: re-verified after a second read.`,
    );

    const second = await inspectCompletion(deps);
    expect(second.ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(2);
  });

  it("rejects a pass when the tree changes during the gate run", async () => {
    const tracker = createChangedFileTracker();
    tracker.add("a.ts", dir);
    const { run } = stubRun((cmd) => {
      if (cmd[0] === "git") return NO_GIT();
      writeFileSync(join(dir, "a.ts"), "const x = 22; // edited mid-gate\n");
      writeFileSync(join(dir, "b.ts"), "export const b = true;\n");
      tracker.add("b.ts", dir);
      return {};
    });
    const passCache = createPassCache();
    const inspection = await inspectCompletion({
      run,
      config: cacheableConfig(),
      directory: dir,
      trackerFiles: tracker.getChangedFiles(),
      getTrackerFiles: () => tracker.getChangedFiles(),
      passCache,
    });
    expect(inspection.ok).toBe(false);
    expect(inspection.summary).toContain("working tree changed");
    expect(inspection.changedFiles).toEqual(["a.ts", "b.ts"]);
    expect(inspection.report.failedSteps.map((step) => step.name)).toContain("stability");
    expect(passCache.key).toBeNull();
    expect(tracker.getChangedFiles()).toEqual(["a.ts", "b.ts"]);
  });

  it("stale tree carries the stability finding and no Rerun (plan 40)", async () => {
    const tracker = createChangedFileTracker();
    tracker.add("a.ts", dir);
    const { run } = stubRun((cmd) => {
      if (cmd[0] === "git") return NO_GIT();
      writeFileSync(join(dir, "a.ts"), "const x = 22; // edited mid-gate\n");
      writeFileSync(join(dir, "b.ts"), "export const b = true;\n");
      tracker.add("b.ts", dir);
      return {};
    });
    const passCache = createPassCache();
    const inspection = await inspectCompletion({
      run,
      config: cacheableConfig(),
      directory: dir,
      trackerFiles: tracker.getChangedFiles(),
      getTrackerFiles: () => tracker.getChangedFiles(),
      passCache,
    });
    expect(inspection.ok).toBe(false);
    expect(inspection.summary).toContain("working tree changed");
    expect(inspection.summary).toContain("Findings (1 blocking):\n- [gate] stability no result");
    // The evidence is stale: retry-the-gate is the call, not a rerun.
    expect(inspection.summary).not.toContain("Rerun:");
  });

  it("stability failure names the changed file paths and tracker set delta", async () => {
    const tracker = createChangedFileTracker();
    tracker.add("a.ts", dir);
    await writeFile(join(dir, "a.ts"), "const x = 1;\n");
    const { run } = stubRun((cmd) => {
      if (cmd[0] === "git") return NO_GIT();
      writeFileSync(join(dir, "a.ts"), "const x = 99; // mid-run edit\n");
      writeFileSync(join(dir, "b.ts"), "export const b = true;\n");
      tracker.add("b.ts", dir);
      return {};
    });
    const inspection = await inspectCompletion({
      run,
      config: cacheableConfig(),
      directory: dir,
      trackerFiles: tracker.getChangedFiles(),
      getTrackerFiles: () => tracker.getChangedFiles(),
      getTrackerGeneration: () => tracker.getGeneration(),
      passCache: createPassCache(),
    });
    expect(inspection.ok).toBe(false);
    expect(inspection.report.failedSteps.map((s) => s.name)).toContain("stability");
    const step = inspection.report.failedSteps.find((s) => s.name === "stability");
    expect(step?.reason).toContain("b.ts");
    expect(step?.reason).toContain("a.ts");
    expect(inspection.summary).toContain("b.ts");
    expect(inspection.summary).toContain("a.ts");
  });

  it("stability failure from in-place rewrite names the tracker generation bump when bytes match", async () => {
    const tracker = createChangedFileTracker();
    tracker.add("a.ts", dir);
    await writeFile(join(dir, "a.ts"), "const same = true;\n");
    const { run } = stubRun((cmd) => {
      if (cmd[0] === "git") return NO_GIT();
      // Same bytes rewritten mid-run: content fingerprint unchanged, only tracker generation moves.
      writeFileSync(join(dir, "a.ts"), "const same = true;\n");
      tracker.add("a.ts", dir);
      return {};
    });
    const inspection = await inspectCompletion({
      run,
      config: cacheableConfig(),
      directory: dir,
      trackerFiles: tracker.getChangedFiles(),
      getTrackerFiles: () => tracker.getChangedFiles(),
      getTrackerGeneration: () => tracker.getGeneration(),
      passCache: createPassCache(),
    });
    expect(inspection.ok).toBe(false);
    const step = inspection.report.failedSteps.find((s) => s.name === "stability");
    expect(step).toBeDefined();
    expect(step?.reason).toContain("generation");
    expect(step?.reason).toContain("a.ts");
  });

  it("stability failure from mid-run review edit names review fingerprint without tracker move", async () => {
    const tracker = createChangedFileTracker();
    tracker.add("a.ts", dir);
    await writeFile(join(dir, "a.ts"), "const x = 1;\n");
    await mkdir(join(dir, ".dev-framework"), { recursive: true });
    await writeFile(join(dir, REVIEW_ARTIFACT_REL), REVIEW_BODY);
    const { run } = stubRun((cmd) => {
      if (cmd[0] === "git") return NO_GIT();
      writeFileSync(
        join(dir, REVIEW_ARTIFACT_REL),
        `${REVIEW_BODY} Concurrent mid-run review edit.\n`,
      );
      return {};
    });
    const inspection = await inspectCompletion({
      run,
      config: resolve({
        profile: "standard",
        commands: { test: "npm test" },
        gate: { run_typecheck: false, require_review: true },
      }),
      directory: dir,
      trackerFiles: tracker.getChangedFiles(),
      getTrackerFiles: () => tracker.getChangedFiles(),
      getTrackerGeneration: () => tracker.getGeneration(),
      passCache: createPassCache(),
    });
    expect(inspection.ok).toBe(false);
    const step = inspection.report.failedSteps.find((s) => s.name === "stability");
    expect(step).toBeDefined();
    expect(step?.reason).toContain("review/preflight artifact fingerprint changed");
    expect(inspection.summary).toContain("review/preflight artifact fingerprint changed");
  });

  it("names the tracker generation detail on an unstable cache hit", async () => {
    const config = cacheableConfig();
    const { run } = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    const passCache = createPassCache();
    let reads = 0;
    const getTrackerGeneration = () => {
      reads += 1;
      return reads <= 3 ? 0 : 1;
    };
    const deps = {
      run,
      config,
      directory: dir,
      trackerFiles: ["a.ts"],
      getTrackerFiles: () => ["a.ts"],
      getTrackerGeneration,
      passCache,
    };

    const first = await inspectCompletion(deps);
    expect(first.ok).toBe(true);
    expect(passCache.key).not.toBeNull();

    const unstableHit = await inspectCompletion(deps);
    expect(unstableHit.ok).toBe(false);
    expect(unstableHit.cache).not.toBe("hit");
    expect(unstableHit.report.failedSteps.map((s) => s.name)).toEqual(["stability"]);
    expect(passCache.key).toBeNull();
    const step = unstableHit.report.failedSteps.find((s) => s.name === "stability");
    expect(step?.reason).toContain("tracker generation 0→1");
    expect(unstableHit.summary).toContain("tracker generation 0→1");
  });

  it("names unreadable files when a tracked file becomes unreadable mid-run", async () => {
    const config = cacheableConfig();
    let looped = false;
    const run: RunCommand = async (command) => {
      if (command[0] !== "git" && !looped) {
        looped = true;
        // Self-referential symlink: stat fails with ELOOP (never root-permission bypass).
        await rm(join(dir, "a.ts"));
        await symlink("a.ts", join(dir, "a.ts"));
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };
    const inspection = await inspectCompletion({
      run,
      config,
      directory: dir,
      trackerFiles: ["a.ts"],
      passCache: createPassCache(),
    });
    expect(inspection.ok).toBe(false);
    const step = inspection.report.failedSteps.find((s) => s.name === "stability");
    expect(step?.reason).toContain("fingerprint unreadable: a.ts");
    expect(inspection.summary).toContain("fingerprint unreadable: a.ts");
  });

  it("revalidates a cache hit before clearing the live tracker", async () => {
    const tracker = createChangedFileTracker();
    tracker.add("a.ts", dir);
    const config = cacheableConfig();
    const passCache = createPassCache();
    const initial = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    expect(
      (
        await inspectCompletion({
          run: initial.run,
          config,
          directory: dir,
          trackerFiles: tracker.getChangedFiles(),
          getTrackerFiles: () => tracker.getChangedFiles(),
          passCache,
        })
      ).ok,
    ).toBe(true);
    expect(passCache.key).not.toBeNull();

    let markGitStarted!: () => void;
    const gitStarted = new Promise<void>((resolve) => {
      markGitStarted = resolve;
    });
    let releaseGit!: () => void;
    const pendingGit = new Promise<void>((resolve) => {
      releaseGit = resolve;
    });
    let firstGit = true;
    const commands: string[][] = [];
    const run: RunCommand = async (command) => {
      commands.push(command);
      if (command[0] === "git") {
        if (firstGit) {
          firstGit = false;
          markGitStarted();
          await pendingGit;
        }
        return NO_GIT();
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };
    const blockCounts = createBlockStore(undefined);
    const stuckSnapshots = createStuckSnapshotStore(undefined);
    const { log } = stubLog();
    const pending = evaluateCompletion({
      run,
      config,
      directory: dir,
      sessionID: "cache-race",
      tracker,
      blockCounts,
      stuckSnapshots,
      passCache,
      log,
    });
    await gitStarted;
    writeFileSync(join(dir, "b.ts"), "export const b = true;\n");
    tracker.add("b.ts", dir);
    releaseGit();
    const verdict = await pending;
    expect(verdict.decision).toBe("blocked");
    expect("summary" in verdict ? verdict.summary : "").toContain("working tree changed");
    expect(tracker.getChangedFiles()).toEqual(["a.ts", "b.ts"]);
    expect(passCache.key).toBeNull();
    expect(commands.filter((command) => command[0] !== "git")).toEqual([]);
  });

  it("rechecks tracker generation after the revalidation Git read", async () => {
    const tracker = createChangedFileTracker();
    tracker.add("a.ts", dir);
    const config = cacheableConfig();
    const passCache = createPassCache();
    const initial = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    expect(
      (
        await inspectCompletion({
          run: initial.run,
          config,
          directory: dir,
          trackerFiles: tracker.getChangedFiles(),
          getTrackerFiles: () => tracker.getChangedFiles(),
          passCache,
        })
      ).ok,
    ).toBe(true);

    let markRevalidating!: () => void;
    const revalidating = new Promise<void>((resolve) => {
      markRevalidating = resolve;
    });
    let releaseGit!: () => void;
    const pendingGit = new Promise<void>((resolve) => {
      releaseGit = resolve;
    });
    let gitCalls = 0;
    const run: RunCommand = async (command) => {
      if (command[0] === "git") {
        gitCalls += 1;
        if (gitCalls === 2) {
          markRevalidating();
          await pendingGit;
        }
        return NO_GIT();
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };
    const { log } = stubLog();
    const pending = evaluateCompletion({
      run,
      config,
      directory: dir,
      sessionID: "cache-revalidation-race",
      tracker,
      blockCounts: createBlockStore(undefined),
      stuckSnapshots: createStuckSnapshotStore(undefined),
      passCache,
      log,
    });
    const stage = await Promise.race([
      revalidating.then(() => "second-read" as const),
      pending.then(() => "settled" as const),
    ]);
    if (stage === "settled") {
      // Older implementations returned before the second read existed. Fail
      // by the behavioral assertion, never by waiting for a read that will
      // not arrive.
      expect((await pending).decision).toBe("blocked");
      return;
    }
    writeFileSync(join(dir, "b.ts"), "export const b = true;\n");
    tracker.add("b.ts", dir);
    releaseGit();
    const verdict = await pending;
    expect(verdict.decision).toBe("blocked");
    expect(tracker.getChangedFiles()).toEqual(["a.ts", "b.ts"]);
    expect(passCache.key).toBeNull();
    expect(gitCalls).toBe(2);
  });

  it("does not skip unchanged when an edit lands during the initial Git read", async () => {
    const tracker = createChangedFileTracker();
    let markGitStarted!: () => void;
    const gitStarted = new Promise<void>((resolve) => {
      markGitStarted = resolve;
    });
    let releaseGit!: () => void;
    const pendingGit = new Promise<void>((resolve) => {
      releaseGit = resolve;
    });
    const commands: string[][] = [];
    const run: RunCommand = async (command) => {
      commands.push(command);
      if (command[0] === "git") {
        markGitStarted();
        await pendingGit;
        return NO_GIT();
      }
      return { stdout: "", stderr: "new edit fails", exitCode: 1, timedOut: false };
    };
    const { log } = stubLog();
    const pending = evaluateCompletion({
      run,
      config: cacheableConfig(),
      directory: dir,
      sessionID: "skip-race",
      tracker,
      blockCounts: createBlockStore(undefined),
      stuckSnapshots: createStuckSnapshotStore(undefined),
      passCache: createPassCache(),
      log,
    });
    await gitStarted;
    writeFileSync(join(dir, "b.ts"), "export const b = true;\n");
    tracker.add("b.ts", dir);
    releaseGit();
    const verdict = await pending;
    expect(verdict.decision).toBe("blocked");
    expect(tracker.getChangedFiles()).toEqual(["b.ts"]);
    expect(commands.some((command) => command[0] === "npm")).toBe(true);
  });

  it("re-runs when gate config changes", async () => {
    const { calls, run } = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    const passCache = createPassCache();

    await inspectCompletion({
      run,
      config: cacheableConfig(),
      directory: dir,
      trackerFiles: ["a.ts"],
      passCache,
    });
    expect(nonGitCalls(calls)).toHaveLength(1);

    const changed = resolve({
      profile: "standard",
      commands: { test: "npm run test:other" },
      gate: { run_typecheck: false, require_review: false },
    });
    const afterConfigChange = await inspectCompletion({
      run,
      config: changed,
      directory: dir,
      trackerFiles: ["a.ts"],
      passCache,
    });
    expect(afterConfigChange.ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(2);
  });

  it("never caches a failing gate (failures always re-run)", async () => {
    let fail = true;
    const { calls, run } = stubRun((cmd) => {
      if (cmd[0] === "git") return NO_GIT();
      return fail ? { exitCode: 1 } : {};
    });
    const passCache = createPassCache();
    const deps = {
      run,
      config: cacheableConfig(),
      directory: dir,
      trackerFiles: ["a.ts"],
      passCache,
    };

    expect((await inspectCompletion(deps)).ok).toBe(false);
    expect((await inspectCompletion(deps)).ok).toBe(false);
    expect(nonGitCalls(calls)).toHaveLength(2);

    fail = false;
    expect((await inspectCompletion(deps)).ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(3);
    // The clean pass is now cached: a fourth inspection replays it.
    expect((await inspectCompletion(deps)).ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(3);
  });

  it("caches a pass when the only changed file is deleted", async () => {
    const config = cacheableConfig();
    const { calls, run } = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    const passCache = createPassCache();
    const deps = { run, config, directory: dir, trackerFiles: ["ghost.ts"], passCache };

    // The deletion fingerprints as `ghost.ts:deleted` (known state, not a
    // bail), so the suite still runs once to validate the tree, then the
    // clean pass is cached and the second inspection replays it.
    expect((await inspectCompletion(deps)).ok).toBe(true);
    expect((await inspectCompletion(deps)).ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(1);
  });

  it("drops deleted files before the gate runs (mixed live + ghost)", async () => {
    const config = resolve({
      profile: "standard",
      commands: { test: "npm test", lint: { ".ts": "eslint {file}" } },
      gate: { run_typecheck: false, require_review: false, lint_changed: true },
    });
    const { calls, run } = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    const passCache = createPassCache();
    const deps = { run, config, directory: dir, trackerFiles: ["a.ts", "ghost.ts"], passCache };

    const inspection = await inspectCompletion(deps);
    expect(inspection.ok).toBe(true);
    // The journal keeps the ghost (skip_unchanged, review, and signature
    // consumers all see the real session); only path-consuming legs drop it.
    expect(inspection.changedFiles).toEqual(["a.ts", "ghost.ts"]);
    expect(nonGitCalls(calls).map((c) => c.command[0])).toEqual(["npm", "eslint"]);
  });

  it("re-runs when exclude changes lint coverage", async () => {
    await writeFile(join(dir, "skipme.ts"), "const x = 1;\n");
    const baseGate = { run_typecheck: false, require_review: false, lint_changed: true };
    const excluding = resolve({
      profile: "standard",
      commands: { test: "npm test", lint: "eslint {file}" },
      gate: baseGate,
      exclude: ["skipme.ts"],
    });
    const { calls, run } = stubRun((cmd) => {
      if (cmd[0] === "git") return NO_GIT();
      if (cmd[0] === "eslint") return cmd.includes("skipme.ts") ? { exitCode: 1 } : {};
      return {};
    });
    const passCache = createPassCache();
    const files = ["a.ts", "skipme.ts"];

    const first = await inspectCompletion({
      run,
      config: excluding,
      directory: dir,
      trackerFiles: files,
      passCache,
    });
    expect(first.ok).toBe(true);
    // test + one real lint (skipme.ts skipped via exclude).
    expect(nonGitCalls(calls)).toHaveLength(2);

    const including = resolve({
      profile: "standard",
      commands: { test: "npm test", lint: "eslint {file}" },
      gate: baseGate,
    });
    const second = await inspectCompletion({
      run,
      config: including,
      directory: dir,
      trackerFiles: files,
      passCache,
    });
    // The exclude narrowing changed the fingerprint, so the gate re-ran and
    // the newly-included file failed lint.
    expect(second.ok).toBe(false);
    expect(nonGitCalls(calls)).toHaveLength(5);
  });

  it("re-runs when the review artifact disappears after a pass", async () => {
    const config = resolve({
      profile: "standard",
      commands: { test: "npm test" },
      gate: { run_typecheck: false, require_review: true },
    });
    const { calls, run } = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    const passCache = createPassCache();
    const deps = { run, config, directory: dir, trackerFiles: ["a.ts"], passCache };

    await mkdir(dirname(join(dir, REVIEW_ARTIFACT_REL)), { recursive: true });
    await writeFile(join(dir, REVIEW_ARTIFACT_REL), `${REVIEW_BODY}\n`);

    expect((await inspectCompletion(deps)).ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(1);

    await rm(join(dir, REVIEW_ARTIFACT_REL));
    const afterDelete = await inspectCompletion(deps);
    expect(afterDelete.ok).toBe(false);
    expect(afterDelete.reviewMissing).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(2);
  });

  it("re-runs when the pre-flight artifact disappears after a pass", async () => {
    const config = resolve({
      profile: "standard",
      commands: { test: "npm test" },
      gate: { run_typecheck: false, require_review: false },
      preflight: ["Read the module and its tests"],
    });
    const { calls, run } = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    const passCache = createPassCache();
    const deps = { run, config, directory: dir, trackerFiles: ["a.ts"], passCache };

    await mkdir(dirname(join(dir, PREFLIGHT_ARTIFACT_REL)), { recursive: true });
    await writeFile(join(dir, PREFLIGHT_ARTIFACT_REL), "Tasks: read. Findings: done.\n");
    expect((await inspectCompletion(deps)).ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(1);

    await rm(join(dir, PREFLIGHT_ARTIFACT_REL), { force: true });
    const afterDelete = await inspectCompletion(deps);
    expect(afterDelete.preflightOpen).toBe(true);
    expect(afterDelete.ok).toBe(false);
    expect(afterDelete.summary).toContain("pre-flight tasks are not complete");
    expect(nonGitCalls(calls)).toHaveLength(2);
    // A stale duty clears the cache, never replays it.
    expect(passCache.key).toBeNull();
  });

  it("re-runs when pre-flight tasks change after a pass", async () => {
    const { calls, run } = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    const passCache = createPassCache();
    const base = {
      profile: "standard" as const,
      commands: { test: "npm test" },
      gate: { run_typecheck: false, require_review: false },
    };
    await mkdir(dirname(join(dir, PREFLIGHT_ARTIFACT_REL)), { recursive: true });
    await writeFile(join(dir, PREFLIGHT_ARTIFACT_REL), "Tasks: read. Findings: done.\n");
    const first = await inspectCompletion({
      run,
      config: resolve({ ...base, preflight: ["Read the module"] }),
      directory: dir,
      trackerFiles: ["a.ts"],
      passCache,
    });
    expect(first.ok).toBe(true);

    const second = await inspectCompletion({
      run,
      config: resolve({ ...base, preflight: ["Read the module", "Check the tests"] }),
      directory: dir,
      trackerFiles: ["a.ts"],
      passCache,
    });
    // New duties invalidate the old proof, so the gate re-runs — and passes,
    // because the existing artifact still satisfies the record.
    expect(second.preflightOpen).toBe(false);
    expect(second.ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(2);
  });

  it("re-runs when the readable legacy review changes behind an unreadable new path", async () => {
    const config = resolve({
      profile: "standard",
      commands: { test: "npm test" },
      gate: { run_typecheck: false, require_review: true },
    });
    const { calls, run } = stubRun((cmd) => (cmd[0] === "git" ? NO_GIT() : {}));
    const passCache = createPassCache();
    const deps = { run, config, directory: dir, trackerFiles: ["a.ts"], passCache };

    // readFile falls through to legacy, while stat can still see the new
    // path as a directory. The cache must fingerprint the review actually
    // eligible to satisfy the gate, not just that unrelated directory.
    await mkdir(join(dir, REVIEW_ARTIFACT_REL), { recursive: true });
    await mkdir(dirname(join(dir, LEGACY_REVIEW_ARTIFACT_REL)), { recursive: true });
    const legacy = join(dir, LEGACY_REVIEW_ARTIFACT_REL);
    await writeFile(legacy, `${REVIEW_BODY}\n`);
    expect((await inspectCompletion(deps)).ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(1);

    await writeFile(legacy, `${REVIEW_BODY}\nAdditional fresh review evidence.\n`);
    expect((await inspectCompletion(deps)).ok).toBe(true);
    expect(nonGitCalls(calls)).toHaveLength(2);
  });

  describe("Plan 33 WP-11: parallel fingerprint reads", () => {
    it("a delayed stat observes the same-file mutation, and a later edit still invalidates", async () => {
      await writeFile(join(dir, "b.ts"), "export const b = 1;\n");
      const config = cacheableConfig();
      const { calls, run } = stubRun(GITLESS_PASS);
      const passCache = createPassCache();
      const deps = { run, config, directory: dir, trackerFiles: ["a.ts", "b.ts"], passCache };
      expect((await inspectCompletion(deps)).ok).toBe(true);
      expect(nonGitCalls(calls)).toHaveLength(1);

      // Park a.ts's stat (the gate runs before the real stat): the mutation
      // below lands while the read is delayed, so the fingerprint must
      // describe the new bytes — a stale proof would wrongly replay.
      let releaseA!: () => void;
      const releaseAPromise = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let markAParked!: () => void;
      const aParked = new Promise<void>((resolve) => {
        markAParked = resolve;
      });
      fpGate.gate = async (path) => {
        if (path.endsWith("a.ts")) {
          markAParked();
          await releaseAPromise;
        }
      };
      const pending = inspectCompletion(deps);
      await aParked;
      await writeFile(join(dir, "a.ts"), "const x = 2; // delayed-stat mutation\n");
      releaseA();
      fpGate.gate = null;
      expect((await pending).ok).toBe(true);
      // The key changed: no replay of the pre-mutation pass.
      expect(nonGitCalls(calls)).toHaveLength(2);

      // A later other-file edit still invalidates the fresh pass.
      await writeFile(join(dir, "b.ts"), "export const b = 2;\n");
      expect((await inspectCompletion(deps)).ok).toBe(true);
      expect(nonGitCalls(calls)).toHaveLength(3);
    });

    it("a mid-scan read failure forces a re-run and never a false replay", async () => {
      await writeFile(join(dir, "b.ts"), "export const b = 1;\n");
      const config = cacheableConfig();
      const { calls, run } = stubRun(GITLESS_PASS);
      const passCache = createPassCache();
      const deps = { run, config, directory: dir, trackerFiles: ["a.ts", "b.ts"], passCache };
      expect((await inspectCompletion(deps)).ok).toBe(true);
      expect(nonGitCalls(calls)).toHaveLength(1);
      expect(passCache.key).not.toBeNull();

      // An unreadable input can never prove the tree unchanged: the null key
      // matches nothing, so the gate re-runs instead of replaying.
      fpGate.failReads.add(join(dir, "b.ts"));
      expect((await inspectCompletion(deps)).ok).toBe(true);
      expect(nonGitCalls(calls)).toHaveLength(2);
      fpGate.failReads.clear();

      // Recovery replays the retained pass without another run.
      expect((await inspectCompletion(deps)).ok).toBe(true);
      expect(nonGitCalls(calls)).toHaveLength(2);
    });

    it("a slower new-path artifact read still wins over an early legacy read", async () => {
      const config = resolve({
        profile: "standard",
        commands: { test: "npm test" },
        gate: { run_typecheck: false, require_review: true },
      });
      const { calls, run } = stubRun(GITLESS_PASS);
      const passCache = createPassCache();
      const deps = { run, config, directory: dir, trackerFiles: ["a.ts"], passCache };
      await mkdir(join(dir, dirname(REVIEW_ARTIFACT_REL)), { recursive: true });
      await mkdir(join(dir, dirname(LEGACY_REVIEW_ARTIFACT_REL)), { recursive: true });
      await writeFile(join(dir, REVIEW_ARTIFACT_REL), `${REVIEW_BODY}\n`);
      // Trivial legacy content: completion-order selection would read this
      // first and report the review missing; ordered new-path-first
      // selection must still satisfy the gate.
      await writeFile(join(dir, LEGACY_REVIEW_ARTIFACT_REL), "done\n");

      // Hold every new-path review read until the legacy readFile has fully
      // completed, so the legacy candidate definitively wins the race.
      const armNewPathDelay = () => {
        let releaseNew!: () => void;
        const released = new Promise<void>((resolve) => {
          releaseNew = resolve;
        });
        fpGate.gate = async (path, op) => {
          if (op === "readFile" && path.endsWith(LEGACY_REVIEW_ARTIFACT_REL)) {
            releaseNew();
          }
          if (path.endsWith(REVIEW_ARTIFACT_REL)) {
            await released;
          }
        };
      };
      armNewPathDelay();
      expect((await inspectCompletion(deps)).ok).toBe(true);
      expect(nonGitCalls(calls)).toHaveLength(1);

      // Same key regardless of completion order: replay still hits with the
      // delay armed, so parallel timing never changes the proof.
      armNewPathDelay();
      expect((await inspectCompletion(deps)).ok).toBe(true);
      expect(nonGitCalls(calls)).toHaveLength(1);
    });
  });
});

describe("gate-counters (plan 31 §10 observability)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "df-counters-"));
    await writeFile(join(dir, "a.ts"), "const x = 1;\n");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const counterLines = (entries: LogEntry[]) =>
    entries.filter((e) => e.level === "info" && e.message === "gate-counters");

  function evalDeps(
    raw: Config,
    opts: {
      resultFor?: (command: string[]) => Partial<CommandResult>;
      trackerFiles?: string[];
      sessionID?: string;
      passCache?: PassCache;
    } = {},
  ) {
    const { run } = stubRun(opts.resultFor ?? ((cmd) => (cmd[0] === "git" ? NO_GIT() : {})));
    const { entries, log } = stubLog();
    const tracker = createChangedFileTracker();
    for (const f of opts.trackerFiles ?? []) tracker.add(f);
    return {
      deps: {
        run,
        config: resolve(raw),
        directory: dir,
        sessionID: opts.sessionID ?? "s1",
        tracker,
        blockCounts: createBlockStore(undefined),
        stuckSnapshots: createStuckSnapshotStore(undefined),
        log,
        passCache: opts.passCache,
      },
      entries,
    };
  }

  it("emits zero-command deferred counters on a review block", async () => {
    const passCache = createPassCache();
    const { deps, entries } = evalDeps(
      { profile: "standard", commands: { typecheck: "true", test: "true" } },
      { trackerFiles: ["src/a.ts"], passCache },
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    const lines = counterLines(entries);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.extra).toMatchObject({
      outcome: "blocked",
      reason: "review",
      sessionID: "s1",
      commandsExecuted: 0,
      cache: "cleared",
      review: "missing",
    });
  });

  it("emits stored then hit counters across a clean pass and its replay", async () => {
    const passCache = createPassCache();
    const raw = {
      profile: "standard",
      commands: { typecheck: "true", test: "true" },
      gate: { require_review: false },
    } as const;
    const first = evalDeps(raw, { trackerFiles: ["a.ts"], passCache });
    expect((await evaluateCompletion(first.deps)).decision).toBe("pass");
    const stored = counterLines(first.entries);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.extra).toMatchObject({
      outcome: "pass",
      commandsExecuted: 2,
      cache: "stored",
      review: "not-required",
    });

    const second = evalDeps(raw, { trackerFiles: ["a.ts"], passCache });
    expect((await evaluateCompletion(second.deps)).decision).toBe("pass");
    const hit = counterLines(second.entries);
    expect(hit).toHaveLength(1);
    expect(hit[0]?.extra).toMatchObject({
      outcome: "pass",
      commandsExecuted: 0,
      cache: "hit",
    });
  });
});

describe("continuationMessage reason lines", () => {
  const blocked = (reason: "gate" | "review" | "preflight" | "weakened") =>
    continuationMessage({
      decision: "blocked",
      reason,
      summary: "detail",
      blockCount: 1,
      maxBlocks: 3,
      changedFiles: [],
    });

  it("names the pre-flight record, not failing checks", () => {
    const message = blocked("preflight");
    expect(message).toContain("the pre-flight record is unmet");
    expect(message).not.toContain("checks are failing");
  });

  it("keeps the existing lines for the other reasons", () => {
    expect(blocked("review")).toContain("peer-review requirement is unmet");
    expect(blocked("weakened")).toContain("weakened mid-session");
    expect(blocked("gate")).toContain("checks are failing");
  });

  it("matches the golden continuation for each reason", () => {
    for (const reason of ["gate", "review", "preflight", "weakened"] as const) {
      expectGolden(blocked(reason), `harness/continuation-${reason}.txt`);
    }
  });
});
