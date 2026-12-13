import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { createChangedFileTracker, runGate, summarizeGate } from "../src/core/gate.js";
import { evaluateCompletion, REVIEW_ARTIFACT_REL } from "../src/core/harness.js";
import type { CommandResult, RunCommand, RunCommandOptions } from "../src/core/host.js";
import type { LogFn, LogLevel } from "../src/core/logger.js";
import type { Config } from "../src/core/types.js";

/**
 * Plan 49 slice 3: the per-entry loop + outer aggregator. The stub
 * evaluator is keyed by producer string so each block's analysis is
 * controlled independently; registrations are file-global.
 */

const FOREIGN_A: Finding = {
  path: "packages/a/old.ts",
  startLine: 1,
  endLine: 1,
  ruleId: "A001",
  message: "predates the session in a",
};
const FOREIGN_B: Finding = {
  path: "packages/b/old.ts",
  startLine: 2,
  endLine: 2,
  ruleId: "B001",
  message: "predates the session in b",
};
const OWN_B: Finding = {
  path: "packages/b/new.ts",
  startLine: 5,
  endLine: 5,
  ruleId: "B002",
  message: "introduced this session in b",
};

function stubAnalysis(
  own: Finding[] = [],
  foreign: Finding[] = [],
  unattributable: Finding[] = [],
): AttributionAnalysis {
  return { own, foreign, unattributable, blame: new Map(), raced: new Set() };
}

type EvaluatorBehavior =
  | { kind: "analysis"; analysis: AttributionAnalysis }
  | { kind: "throw"; error: unknown };

const behaviors = new Map<string, EvaluatorBehavior>();
const seenInputs: Array<{
  producer: string;
  changedFiles: string[];
  producerStdout?: string;
}> = [];

let abortDuringEvaluate: (() => void) | undefined;

registerAttributionEvaluator({
  evaluate: async (input) => {
    seenInputs.push({
      producer: input.producer,
      changedFiles: [...input.changedFiles],
      producerStdout: input.producerStdout,
    });
    abortDuringEvaluate?.();
    const behavior = behaviors.get(input.producer) ?? {
      kind: "analysis" as const,
      analysis: stubAnalysis([], [FOREIGN_A], []),
    };
    if (behavior.kind === "throw") throw behavior.error;
    return behavior.analysis;
  },
});

const REVIEW_BODY =
  "Scope: src/a.ts, packages/a/x.ts, packages/b/y.ts and docs/outside.md changed for the loop test fixture. " +
  "Findings: style-enforcer reported no violations on the changed files; test-grounder confirmed the new tests fail without the change and pass with it; " +
  "code-reviewer found no correctness defects; pattern-guardian confirmed no new abstractions. " +
  "Resolution: all findings addressed and the suite is green.";

interface RunCall {
  command: string[];
  options?: RunCommandOptions;
}

function stubRun(resultFor: (command: string[]) => Partial<CommandResult> = () => ({})) {
  const calls: RunCall[] = [];
  const run: RunCommand = async (command, options) => {
    calls.push({ command, options });
    return { stdout: "", stderr: "", exitCode: 0, timedOut: false, ...resultFor(command) };
  };
  return { calls, run };
}

const loopResultFor = (command: string[]): Partial<CommandResult> => {
  if (command[0]?.startsWith("odf-loop-check") === true) return { exitCode: 1, stdout: "" };
  if (command[0] === "git") return { stderr: "not a git repository", exitCode: 128 };
  return {};
};

function stubLog() {
  const entries: Array<{ level: LogLevel; message: string }> = [];
  const log: LogFn = async (level, message) => {
    entries.push({ level, message });
  };
  return { entries, log };
}

function resolve(raw: Config) {
  return resolveConfig(raw, "/project/.opencode-dev-framework.yml");
}

const blockA = {
  name: "alpha",
  scope: "packages/a",
  findings: true,
  check: "odf-loop-check-a --fail",
  producer: "odf-loop-produce-a",
  format: "odf-loop",
};
const blockB = {
  name: "beta",
  scope: "packages/b",
  findings: true,
  check: "odf-loop-check-b --fail",
  producer: "odf-loop-produce-b",
  format: "odf-loop",
};

describe("harness attribution loop (plan 49 slice 3)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "odf-loop-gate-"));
    await mkdir(dirname(join(dir, REVIEW_ARTIFACT_REL)), { recursive: true });
    await writeFile(join(dir, REVIEW_ARTIFACT_REL), REVIEW_BODY);
    behaviors.clear();
    seenInputs.length = 0;
    abortDuringEvaluate = undefined;
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function drive(
    attribution: Config["gate"] extends { attribution?: infer A } ? A : never,
    files: string[],
    sessionID: string,
  ) {
    const { calls, run } = stubRun(loopResultFor);
    const { entries, log } = stubLog();
    const tracker = createChangedFileTracker();
    for (const file of files) tracker.add(file);
    const config = resolve({
      profile: "standard",
      gate: { block_on_failure: true, attribution },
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

  it("keeps single-entry parity: map and one-entry list produce identical verdicts", async () => {
    behaviors.set("odf-loop-produce-a", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    const single = {
      findings: true,
      check: blockA.check,
      producer: blockA.producer,
      format: "odf-loop",
    };
    const fromMap = drive(single, ["src/a.ts"], "loop-parity-map");
    const mapVerdict = await evaluateCompletion(fromMap.deps);
    const fromList = drive([single], ["src/a.ts"], "loop-parity-list");
    const listVerdict = await evaluateCompletion(fromList.deps);
    expect(mapVerdict.decision).toBe("pass");
    expect(listVerdict.decision).toBe(mapVerdict.decision);
    expect(listVerdict.summary).toBe(mapVerdict.summary);
  });

  it("passes when every block's findings are foreign, evaluating each on its intersected files", async () => {
    behaviors.set("odf-loop-produce-a", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    behaviors.set("odf-loop-produce-b", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_B], []),
    });
    const { deps } = drive(
      [blockA, blockB],
      ["packages/a/x.ts", "packages/b/y.ts"],
      "loop-all-foreign",
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("pass");
    const aInput = seenInputs.find((i) => i.producer === "odf-loop-produce-a");
    const bInput = seenInputs.find((i) => i.producer === "odf-loop-produce-b");
    expect(aInput?.changedFiles).toEqual(["packages/a/x.ts"]);
    expect(bInput?.changedFiles).toEqual(["packages/b/y.ts"]);
  });

  it("skips an out-of-scope block without running its check — no permanent block (review batch B)", async () => {
    behaviors.set("odf-loop-produce-a", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    const { deps, calls } = drive([blockA, blockB], ["packages/a/x.ts"], "loop-skipped-blocks");
    const verdict = await evaluateCompletion(deps);
    // Selection precedes the checks: beta owns no changed file, so
    // its (failing) check never runs and cannot block alpha's work.
    expect(verdict.decision).toBe("pass");
    expect(seenInputs.some((i) => i.producer === "odf-loop-produce-b")).toBe(false);
    expect(calls.some((c) => c.command[0] === "odf-loop-check-b")).toBe(false);
  });

  it("blocks when any block has session findings, naming them in the appendix", async () => {
    behaviors.set("odf-loop-produce-a", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    behaviors.set("odf-loop-produce-b", {
      kind: "analysis",
      analysis: stubAnalysis([OWN_B], [FOREIGN_B], []),
    });
    const { deps } = drive(
      [blockA, blockB],
      ["packages/a/x.ts", "packages/b/y.ts"],
      "loop-own-blocks",
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    expect(verdict.summary).toContain("Session-attributed findings (blocking)");
    expect(verdict.summary).toContain(OWN_B.path);
  });

  it("fails closed on unmatched files even when every block is foreign, naming the gap", async () => {
    behaviors.set("odf-loop-produce-a", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    const { deps } = drive([blockA], ["packages/a/x.ts", "docs/outside.md"], "loop-unmatched");
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    expect(verdict.summary).toContain("docs/outside.md");
  });

  it("blocks on merits when one block's evaluator fails closed", async () => {
    behaviors.set("odf-loop-produce-a", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    behaviors.set("odf-loop-produce-b", {
      kind: "throw",
      error: new AttributionError("beta evaluator blew up"),
    });
    const { deps } = drive(
      [blockA, blockB],
      ["packages/a/x.ts", "packages/b/y.ts"],
      "loop-one-throws",
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
  });

  it("runs one gate step per armed entry, namespaced only when N > 1", async () => {
    const { run } = stubRun(loopResultFor);
    const two = resolve({
      profile: "standard",
      gate: { block_on_failure: true, attribution: [blockA, blockB] },
    });
    const twoReport = await runGate(run, two, ["packages/a/x.ts"]);
    const twoNames = twoReport.steps.map((s) => s.name);
    expect(twoNames).toContain("attribution:alpha");
    expect(twoNames).toContain("attribution:beta");

    const one = resolve({
      profile: "standard",
      gate: {
        block_on_failure: true,
        attribution: { findings: true, check: blockA.check, producer: blockA.producer },
      },
    });
    const oneReport = await runGate(run, one, ["packages/a/x.ts"]);
    expect(oneReport.steps.map((s) => s.name)).toContain("attribution");
  });

  it("blocks when one block's analysis is empty, even if the other is all foreign", async () => {
    behaviors.set("odf-loop-produce-a", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    behaviors.set("odf-loop-produce-b", { kind: "analysis", analysis: stubAnalysis([], [], []) });
    const { deps } = drive(
      [blockA, blockB],
      ["packages/a/x.ts", "packages/b/y.ts"],
      "loop-one-empty",
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
  });

  it("cancels when the signal aborts mid-loop", async () => {
    const controller = new AbortController();
    abortDuringEvaluate = () => controller.abort();
    behaviors.set("odf-loop-produce-a", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    behaviors.set("odf-loop-produce-b", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_B], []),
    });
    const { deps } = drive([blockA, blockB], ["packages/a/x.ts", "packages/b/y.ts"], "loop-cancel");
    const verdict = await evaluateCompletion({ ...deps, signal: controller.signal });
    expect(verdict.decision).toBe("cancelled");
  });

  it("gate report marks the out-of-scope block on its step line and rows (slice 6)", async () => {
    const { run } = stubRun(loopResultFor);
    const two = resolve({
      profile: "standard",
      gate: { block_on_failure: true, attribution: [blockA, blockB] },
    });
    const report = await runGate(run, two, ["packages/a/x.ts"]);
    const beta = report.steps.find((s) => s.name === "attribution:beta");
    // Review batch B: the out-of-scope check never runs — the step
    // itself is the loud skip, not a failed step with a note.
    expect(beta?.skipped).toBe(true);
    expect(beta?.reason).toContain("out-of-scope");
    expect(summarizeGate(report)).toContain(
      "attribution:beta: skipped (out-of-scope (no changed files in scope))",
    );
    expect(
      report.attributionRows?.some(
        (r) => r.includes("attribution:beta") && r.includes("skipped — out-of-scope"),
      ),
    ).toBe(true);
    expect(
      report.attributionRows?.some(
        (r) => r.includes("attribution:alpha") && r.includes("1 changed file(s) in scope"),
      ),
    ).toBe(true);
  });

  it("foreign pass renders per-block rows and records them for status (slice 6)", async () => {
    behaviors.set("odf-loop-produce-a", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    behaviors.set("odf-loop-produce-b", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_B], []),
    });
    const holder: { rows: string[] | undefined } = { rows: undefined };
    const { deps } = drive(
      [blockA, blockB],
      ["packages/a/x.ts", "packages/b/y.ts"],
      "loop-rows-foreign",
    );
    const verdict = await evaluateCompletion({ ...deps, attributionRows: holder });
    expect(verdict.decision).toBe("pass");
    const text = `${verdict.summary ?? ""}\n${verdict.note ?? ""}`;
    expect(text).toContain("Attribution blocks:");
    expect(text).toContain(
      "attribution:alpha (scope packages/a): passed — all findings foreign (1 foreign)",
    );
    expect(text).toContain(
      "attribution:beta (scope packages/b): passed — all findings foreign (1 foreign)",
    );
    expect(holder.rows?.some((r) => r.includes("attribution:beta"))).toBe(true);
  });

  it("blocking appendix carries per-block verdict rows (slice 6)", async () => {
    behaviors.set("odf-loop-produce-a", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    behaviors.set("odf-loop-produce-b", {
      kind: "analysis",
      analysis: stubAnalysis([OWN_B], [FOREIGN_B], []),
    });
    const { deps } = drive(
      [blockA, blockB],
      ["packages/a/x.ts", "packages/b/y.ts"],
      "loop-rows-blocking",
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    expect(verdict.summary).toContain("Attribution blocks:");
    expect(verdict.summary).toContain(
      "attribution:beta (scope packages/b): blocked — 1 session finding(s), 1 foreign",
    );
    expect(verdict.summary).toContain(
      "attribution:alpha (scope packages/a): passed — all findings foreign (1 foreign)",
    );
  });

  it("skipped block row stays out-of-scope and never blocks (review batch B)", async () => {
    behaviors.set("odf-loop-produce-a", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    const holder: { rows: string[] | undefined } = { rows: undefined };
    const { deps } = drive([blockA, blockB], ["packages/a/x.ts"], "loop-rows-skipped");
    const verdict = await evaluateCompletion({ ...deps, attributionRows: holder });
    expect(verdict.decision).toBe("pass");
    expect(
      holder.rows?.some((r) =>
        r.includes(
          "attribution:beta (scope packages/b): skipped — out-of-scope (no changed files in scope) · 0 changed file(s) in scope",
        ),
      ),
    ).toBe(true);
    expect(holder.rows?.join("\n") ?? "").not.toContain("check failed, blocks");
  });

  it("lone unconditional block renders no rows section — parity (slice 6)", async () => {
    behaviors.set("odf-loop-produce-a", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    const single = {
      findings: true,
      check: blockA.check,
      producer: blockA.producer,
      format: "odf-loop",
    };
    const { deps } = drive(single, ["src/a.ts"], "loop-rows-parity");
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("pass");
    const text = `${verdict.summary ?? ""}\n${verdict.note ?? ""}`;
    expect(text).not.toContain("Attribution blocks:");
  });

  it("disarmed config clears recorded rows on evaluation (slice 6)", async () => {
    const holder: { rows: string[] | undefined } = { rows: ["prior row"] };
    const { deps } = drive([blockA], ["packages/a/x.ts"], "loop-rows-disarmed");
    const disarmed = resolve({ profile: "standard", gate: { block_on_failure: true } });
    await evaluateCompletion({ ...deps, config: disarmed, attributionRows: holder });
    expect(holder.rows).toBeUndefined();
  });

  it("profile-off evaluation clears recorded rows (slice 6)", async () => {
    const holder: { rows: string[] | undefined } = { rows: ["prior row"] };
    const { deps } = drive([blockA], ["packages/a/x.ts"], "loop-rows-off");
    const off = resolve({ profile: "off" });
    const verdict = await evaluateCompletion({ ...deps, config: off, attributionRows: holder });
    expect(verdict.decision).toBe("pass");
    expect(holder.rows).toBeUndefined();
  });

  it("cancelled fold restores prior status rows (slice 6)", async () => {
    const controller = new AbortController();
    abortDuringEvaluate = () => controller.abort();
    behaviors.set("odf-loop-produce-a", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    behaviors.set("odf-loop-produce-b", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_B], []),
    });
    const holder: { rows: string[] | undefined } = { rows: ["prior row"] };
    const { deps } = drive(
      [blockA, blockB],
      ["packages/a/x.ts", "packages/b/y.ts"],
      "loop-rows-cancel",
    );
    const verdict = await evaluateCompletion({
      ...deps,
      attributionRows: holder,
      signal: controller.signal,
    });
    expect(verdict.decision).toBe("cancelled");
    expect(holder.rows).toEqual(["prior row"]);
  });

  it("unknown evaluator errors propagate after restoring prior rows (review pin)", async () => {
    behaviors.set("odf-loop-produce-a", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    behaviors.set("odf-loop-produce-b", {
      kind: "throw",
      error: new TypeError("spawn blew up"),
    });
    const holder: { rows: string[] | undefined } = { rows: ["prior row"] };
    const { deps } = drive(
      [blockA, blockB],
      ["packages/a/x.ts", "packages/b/y.ts"],
      "loop-unknown-throw",
    );
    await expect(evaluateCompletion({ ...deps, attributionRows: holder })).rejects.toBeInstanceOf(
      TypeError,
    );
    expect(holder.rows).toEqual(["prior row"]);
  });

  it("threads the completed check stdout when producer === check (review #2)", async () => {
    const same = {
      name: "same",
      scope: "packages/a",
      findings: true,
      check: "odf-loop-check-a --fail",
      producer: "odf-loop-check-a --fail",
      format: "odf-loop",
    };
    behaviors.set("odf-loop-check-a --fail", {
      kind: "analysis",
      analysis: stubAnalysis([], [FOREIGN_A], []),
    });
    const { deps } = drive([same], ["packages/a/x.ts"], "loop-stdout-thread");
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("pass");
    // loopResultFor completes the check with empty stdout, exit 1 —
    // the threaded value ("" included) must reach the evaluator.
    expect(seenInputs).toHaveLength(1);
    expect(seenInputs[0]?.producerStdout).toBe("");
  });
});
