import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBlockStore, createStuckSnapshotStore } from "../src/core/block-store";
import { resolveConfig } from "../src/core/config";
import { createChangedFileTracker } from "../src/core/gate";
import { createPassCache, evaluateCompletion, inspectCompletion } from "../src/core/harness";
import type { CommandResult, RunCommand } from "../src/core/host";
import type { LogFn, LogLevel } from "../src/core/logger";
import type { SessionAttribution } from "../src/core/session-activity";
import type { Config } from "../src/core/types";
import { snapshotEnforceable } from "../src/core/weakening";

function resolve(raw: Config) {
  return resolveConfig(raw, "/project/.opencode-dev-framework.yml");
}

describe("foreign dirty-tree notice", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "df-foreign-dirt-"));
    await writeFile(join(dir, ".gitignore"), "scratch/\n");
    await writeFile(join(dir, "a.ts"), "export const a = 1;\n");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function fixture(
    raw: Config = { profile: "standard", commands: { test: "true" } },
    opts: {
      attribution?: SessionAttribution;
      gitFiles?: string[];
      trackerFiles?: string[];
    } = {},
  ) {
    const calls: string[][] = [];
    const run: RunCommand = async (command) => {
      calls.push(command);
      const result: Partial<CommandResult> =
        command[0] === "git"
          ? { stdout: (opts.gitFiles ?? [".gitignore"]).map((file) => ` M ${file}`).join("\n") }
          : {};
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false, ...result };
    };
    const entries: { level: LogLevel; message: string; extra?: Record<string, unknown> }[] = [];
    const log: LogFn = async (level, message, extra) => {
      entries.push({ level, message, extra });
    };
    const tracker = createChangedFileTracker();
    for (const file of opts.trackerFiles ?? []) tracker.add(file, dir);
    const blockCounts = createBlockStore(undefined);
    const stuckSnapshots = createStuckSnapshotStore(undefined);
    const passCache = createPassCache();
    passCache.key = "prior-key";
    passCache.summary = "prior-summary";
    const noticeKeys = new Map<string, string>();
    let attribution = opts.attribution ?? "clean";
    const deps = {
      run,
      config: resolve(raw),
      directory: dir,
      sessionID: "session-1",
      tracker,
      blockCounts,
      stuckSnapshots,
      log,
      passCache,
      noticeKeys,
      sessionAttribution: () => attribution,
    };
    return {
      deps,
      calls,
      entries,
      tracker,
      blockCounts,
      stuckSnapshots,
      passCache,
      noticeKeys,
      setAttribution: (next: SessionAttribution) => {
        attribution = next;
      },
    };
  }

  it("notifies once without commands, review battery, blocks, or state cleanup", async () => {
    const f = fixture();
    await f.blockCounts.increment("session-1");
    await f.stuckSnapshots.record("session-1", {
      signature: "gate:test",
      files: ["old.ts"],
      repeats: 0,
    });

    const first = await evaluateCompletion(f.deps);
    expect(first.decision).toBe("notice");
    if (first.decision === "notice") {
      expect(first.emit).toBe(true);
      expect(first.summary).toContain(".gitignore");
      expect(first.summary).toContain("No completion verification or peer review was run");
      expect(first.summary).not.toContain("style-enforcer");
    }
    expect(f.calls.filter((command) => command[0] !== "git")).toEqual([]);
    expect(await f.blockCounts.get("session-1")).toBe(1);
    expect(await f.stuckSnapshots.get("session-1")).toEqual({
      signature: "gate:test",
      files: ["old.ts"],
      repeats: 0,
    });
    expect(f.passCache).toEqual({ key: "prior-key", summary: "prior-summary" });
    expect(f.tracker.getChangedFiles()).toEqual([]);

    const second = await evaluateCompletion(f.deps);
    expect(second.decision).toBe("notice");
    if (second.decision === "notice") expect(second.emit).toBe(false);
    expect(await f.blockCounts.get("session-1")).toBe(1);
    expect(
      f.entries.filter(
        (entry) => entry.message === "gate-counters" && entry.extra?.outcome === "notice",
      ),
    ).toHaveLength(2);
    for (const entry of f.entries.filter((entry) => entry.message === "gate-counters")) {
      expect(entry.extra).toMatchObject({ sessionID: "session-1" });
    }
  });

  it("re-notifies for a new path set and returns to the normal gate after session activity", async () => {
    const f = fixture();
    const first = await evaluateCompletion(f.deps);
    expect(first.decision).toBe("notice");

    const second = await evaluateCompletion({
      ...f.deps,
      run: async (command) => {
        if (command[0] === "git") {
          return {
            stdout: " M .gitignore\0 M a.ts\0",
            stderr: "",
            exitCode: 0,
            timedOut: false,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
      },
    });
    expect(second.decision).toBe("notice");
    if (second.decision === "notice") expect(second.emit).toBe(true);

    f.setAttribution("mutated");
    const third = await evaluateCompletion(f.deps);
    expect(third.decision).toBe("blocked");
    if (third.decision === "blocked") expect(third.blockCount).toBe(1);
  });

  it("keeps the existing gate for mutated and uncertain sessions", async () => {
    for (const attribution of ["mutated", "uncertain"] as const) {
      const f = fixture(
        { profile: "standard", commands: { test: "true" } },
        { attribution, gitFiles: ["a.ts"], trackerFiles: ["a.ts"] },
      );
      const verdict = await evaluateCompletion(f.deps);
      expect(verdict.decision).toBe("blocked");
      if (verdict.decision === "blocked") {
        expect(verdict.reason).toBe("review");
        expect(verdict.blockCount).toBe(1);
      }
    }
  });

  it("keeps weakening ahead of notice eligibility", async () => {
    const strong = resolve({ profile: "standard", commands: { test: "true" } });
    const f = fixture({
      profile: "standard",
      commands: { test: "true" },
      gate: { require_review: false },
    });
    const verdict = await evaluateCompletion({
      ...f.deps,
      baseline: snapshotEnforceable(strong),
    });
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision === "blocked") expect(verdict.reason).toBe("weakened");
  });

  it("does not bypass the settle-time pre-flight backstop", async () => {
    const f = fixture({
      profile: "standard",
      commands: { test: "true" },
      preflight: ["Inspect the change"],
    });
    const verdict = await evaluateCompletion(f.deps);
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision === "blocked") expect(verdict.reason).toBe("preflight");
  });

  it("leaves advisory and manual full inspection unchanged", async () => {
    const advisory = fixture({ profile: "advisory", commands: { test: "true" } });
    const advisoryVerdict = await evaluateCompletion(advisory.deps);
    expect(advisoryVerdict.decision).toBe("pass");
    expect(advisory.calls.some((command) => command[0] === "true")).toBe(true);

    const manual = fixture();
    const inspection = await inspectCompletion({
      run: manual.deps.run,
      config: manual.deps.config,
      directory: dir,
      trackerFiles: [],
      sessionAttribution: manual.deps.sessionAttribution,
    });
    expect(inspection.notice).toBeUndefined();
    expect(inspection.reviewMissing).toBe(true);
    expect(manual.calls.some((command) => command[0] === "true")).toBe(true);
  });
});
