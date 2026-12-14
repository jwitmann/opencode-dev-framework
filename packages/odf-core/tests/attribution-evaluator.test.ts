import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AttributionAnalysis,
  AttributionError,
  type Finding,
  registerAttributionEvaluator,
} from "../src/core/attribution.js";
import { createBlockStore, createStuckSnapshotStore } from "../src/core/block-store.js";
import { resolveConfig } from "../src/core/config.js";
import { createChangedFileTracker } from "../src/core/gate.js";
import { evaluateCompletion, REVIEW_ARTIFACT_REL } from "../src/core/harness.js";
import type { CommandResult, RunCommand, RunCommandOptions } from "../src/core/host.js";
import type { LogFn, LogLevel } from "../src/core/logger.js";
import type { Config } from "../src/core/types.js";

/**
 * Slice-1 evaluator seam tests (plan 48): a stub evaluator owns the
 * verdict through the harness fold. The stub's behavior is mutable per
 * test, but the registration is file-global — so this file never
 * exercises the evaluator-absent inline path (that lives in
 * `attribution-seams.test.ts`, where no evaluator is registered).
 */

const FOREIGN_FINDING: Finding = {
  path: "eval-old.ts",
  startLine: 1,
  endLine: 1,
  ruleId: "EVAL001",
  message: "predates the session",
};

const OWN_FINDING: Finding = {
  path: "eval-new.ts",
  startLine: 7,
  endLine: 7,
  ruleId: "EVAL002",
  message: "introduced this session",
};

type EvaluatorBehavior =
  | { kind: "analysis"; analysis: AttributionAnalysis }
  | { kind: "throw"; error: unknown };

function stubAnalysis(
  own: Finding[],
  foreign: Finding[],
  unattributable: Finding[],
): AttributionAnalysis {
  return { own, foreign, unattributable, blame: new Map(), raced: new Set() };
}

let behavior: EvaluatorBehavior = {
  kind: "analysis",
  analysis: stubAnalysis([], [], []),
};

let seenInput:
  | {
      producer: string;
      format: string;
      changedFiles: string[];
      directory: string;
      sessionStartedAt: number;
      hasRun: boolean;
      timeout: number;
    }
  | undefined;

let abortDuringEvaluate: (() => void) | undefined;

registerAttributionEvaluator({
  evaluate: async (input) => {
    seenInput = {
      producer: input.producer,
      format: input.format,
      changedFiles: input.changedFiles,
      directory: input.directory,
      sessionStartedAt: input.sessionStartedAt,
      hasRun: typeof input.run === "function",
      timeout: input.timeout,
    };
    abortDuringEvaluate?.();
    if (behavior.kind === "throw") throw behavior.error;
    return behavior.analysis;
  },
});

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

interface LogEntry {
  level: LogLevel;
  message: string;
  extra?: Record<string, unknown>;
}

function stubRun(resultFor: (command: string[]) => Partial<CommandResult> = () => ({})) {
  const calls: RunCall[] = [];
  const run: RunCommand = async (command, options) => {
    calls.push({ command, options });
    return { stdout: "", stderr: "", exitCode: 0, timedOut: false, ...resultFor(command) };
  };
  return { calls, run };
}

function stubLog() {
  const entries: LogEntry[] = [];
  const log: LogFn = async (level, message, extra) => {
    entries.push({ level, message, extra });
  };
  return { entries, log };
}

function resolve(raw: Config) {
  return resolveConfig(raw, "/project/.opencode-dev-framework.yml");
}

const EVAL_CHECK = "odf-test-eval-check --fail";
const EVAL_PRODUCER = "odf-test-eval-producer --sarif";

describe("harness evaluator path", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "odf-eval-gate-"));
    await mkdir(dirname(join(dir, REVIEW_ARTIFACT_REL)), { recursive: true });
    await writeFile(join(dir, REVIEW_ARTIFACT_REL), REVIEW_BODY);
    seenInput = undefined;
    abortDuringEvaluate = undefined;
    behavior = {
      kind: "analysis",
      analysis: stubAnalysis([], [], []),
    };
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function drive(sessionID: string, timeout?: number, checkStdout = "") {
    const { calls, run } = stubRun((command) => {
      if (command[0] === "odf-test-eval-check") return { exitCode: 1, stdout: checkStdout };
      if (command[0] === "git") return { stderr: "not a git repository", exitCode: 128 };
      return {};
    });
    const { entries, log } = stubLog();
    const tracker = createChangedFileTracker();
    tracker.add("src/a.ts");
    const config = resolve({
      profile: "standard",
      gate: {
        block_on_failure: true,
        ...(timeout === undefined ? {} : { timeout }),
        attribution: {
          findings: true,
          check: EVAL_CHECK,
          producer: EVAL_PRODUCER,
          format: "odf-test-eval",
        },
      },
    });
    const deps = {
      run,
      config,
      directory: dir,
      sessionID,
      tracker,
      blockCounts: createBlockStore(undefined),
      stuckSnapshots: createStuckSnapshotStore(undefined),
      log,
      sessionStartedAt: () => Date.now(),
    };
    return { deps, calls, entries };
  }

  it("passes the producer, format, changed files, and timeout through to the evaluator", async () => {
    behavior = {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_FINDING], []),
    };
    const { deps } = drive("seam-eval-input", 137);
    await evaluateCompletion(deps);
    expect(seenInput?.producer).toBe(EVAL_PRODUCER);
    expect(seenInput?.format).toBe("odf-test-eval");
    expect(seenInput?.changedFiles).toContain("src/a.ts");
    expect(seenInput?.directory).toBe(deps.directory);
    expect(seenInput?.sessionStartedAt).toBeGreaterThan(0);
    expect(seenInput?.hasRun).toBe(true);
    expect(seenInput?.timeout).toBe(137);
  });

  it("never reruns the producer when the evaluator owns the analysis", async () => {
    behavior = {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_FINDING], []),
    };
    const { deps, calls } = drive("seam-eval-norun");
    await evaluateCompletion(deps);
    expect(calls.some((c) => c.command[0] === "odf-test-eval-producer")).toBe(false);
  });

  it("passes when every finding is foreign", async () => {
    behavior = {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_FINDING], []),
    };
    const { deps, entries } = drive("seam-eval-foreign");
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("pass");
    expect(entries.some((e) => e.message.includes("finding attribution"))).toBe(true);
  });

  it("blocks when the evaluator returns an all-empty analysis", async () => {
    // An evaluator that returns (rather than throws on) empty output
    // must not convert contradictory state into a pass — mirrors the
    // inline EmptyFindingsError rule.
    behavior = {
      kind: "analysis",
      analysis: stubAnalysis([], [], []),
    };
    const { deps } = drive("seam-eval-empty");
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    expect(verdict.summary).not.toContain("do not block");
  });

  it("blocks when a finding is session-attributed", async () => {
    behavior = {
      kind: "analysis",
      analysis: stubAnalysis([OWN_FINDING], [FOREIGN_FINDING], []),
    };
    const { deps } = drive("seam-eval-own");
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    expect(verdict.summary).toContain("Session-attributed findings (blocking)");
  });

  it("folds unattributable findings into the session block", async () => {
    behavior = {
      kind: "analysis",
      analysis: stubAnalysis([], [], [OWN_FINDING]),
    };
    const { deps } = drive("seam-eval-unattr");
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    expect(verdict.summary).toContain("Session-attributed findings (blocking)");
  });

  it("blocks on the gate's merits when the evaluator fails closed", async () => {
    behavior = { kind: "throw", error: new AttributionError("evaluator blew up") };
    const { deps } = drive("seam-eval-failclosed");
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    expect(verdict.summary).not.toContain("Session-attributed findings (blocking)");
  });

  it("never copies scanner evidence into a capture file", async () => {
    // A failing attribution step is scanner output: the sanitized formats
    // govern its carriage, so the diagnostic capture must stay out of it.
    // The step must have output for this to prove anything — a silent step
    // writes no file whether or not the exclusion exists.
    behavior = {
      kind: "analysis",
      analysis: stubAnalysis([], [], []),
    };
    const { deps } = drive("seam-eval-no-capture", undefined, "NO-EVAL findings at src/a.ts:1");
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    expect(verdict.summary).toContain("attribution");
    await expect(readdir(join(dir, ".dev-framework", "gate-output"))).rejects.toThrow();
  });

  it("lets unknown evaluator errors throw", async () => {
    behavior = { kind: "throw", error: new Error("evaluator boom") };
    const { deps } = drive("seam-eval-throw");
    await expect(evaluateCompletion(deps)).rejects.toThrowError("evaluator boom");
  });

  it("cancels when the signal aborts mid-evaluation", async () => {
    // The abort lands inside the evaluation (after the gate already
    // failed): the harness must honour it even with a complete,
    // would-block analysis in hand — the same rule as the inline path.
    const controller = new AbortController();
    abortDuringEvaluate = () => controller.abort();
    behavior = {
      kind: "analysis",
      analysis: stubAnalysis([OWN_FINDING], [], []),
    };
    const { deps } = drive("seam-eval-abort");
    const verdict = await evaluateCompletion({ ...deps, signal: controller.signal });
    expect(verdict.decision).toBe("cancelled");
  });
});
