import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AttributionError,
  blameLineKey,
  EmptyFindingsError,
  getAttributionEvaluator,
} from "opencode-dev-framework/dist/core/attribution.js";
import {
  createBlockStore,
  createStuckSnapshotStore,
} from "opencode-dev-framework/dist/core/block-store.js";
import { resolveConfig } from "opencode-dev-framework/dist/core/config.js";
import { createChangedFileTracker } from "opencode-dev-framework/dist/core/gate.js";
import {
  evaluateCompletion,
  REVIEW_ARTIFACT_REL,
} from "opencode-dev-framework/dist/core/harness.js";
import type { CommandResult, RunCommand } from "opencode-dev-framework/dist/core/host.js";
import type { LogFn } from "opencode-dev-framework/dist/core/logger.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../src/evaluator.js";
import "../src/scanners/sarif.js";

/**
 * Plan 48 slice 3: the moved evaluator proves parity against the
 * retired core inline body on the same fixtures the core suite used
 * to pin it (`attribution-seams.test.ts` before the cutover). The
 * core suite now asserts the fold through stub labels; this suite
 * asserts the real evaluator turns fixtures into those same labels —
 * and, end to end through the real harness, into the same verdicts.
 * Only the evaluator and the sarif translator load here (never the
 * full register barrel): the test pins exactly what the analysis
 * needs.
 */

const evaluator = getAttributionEvaluator();
if (evaluator === undefined) throw new Error("evaluator test setup: no evaluator registered");

const OLD_TIME = 1000; // predates any real session start → foreign
const SESSION_START_MS = 1_700_000_000_000;
const OLD_COMMIT = "f".repeat(40);
const NEW_COMMIT = "a".repeat(40);

function sarifFinding(path: string, line: number, rule = "no-eval") {
  return {
    ruleId: rule,
    message: { text: `${rule} here` },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: path },
          region: { startLine: line, endLine: line },
        },
      },
    ],
  };
}

function sarifDoc(results: ReturnType<typeof sarifFinding>[]) {
  return JSON.stringify({ version: "2.1.0", runs: [{ results }] });
}

function porcelain(lines: { line: number; time: number; commit: string }[]): string {
  return `${lines
    .map(({ line, time, commit }) =>
      [
        `${commit} 1 ${line} 1`,
        "author Test",
        `author-time ${time}`,
        "filename f",
        "\tcode",
        "",
      ].join("\n"),
    )
    .join("\n")}\n`;
}

interface EvalRun {
  producerStdout: string;
  producerExitCode?: number;
  producerTimedOut?: boolean;
  producerCancelled?: boolean;
  blame?: Map<string, string>;
}

function stubRun(opts: EvalRun): { run: RunCommand; calls: string[][] } {
  const calls: string[][] = [];
  const run: RunCommand = async (command, _options) => {
    calls.push(command);
    if (command[0] === "git" && command[1] === "blame") {
      const path = command[command.length - 1];
      const output = opts.blame?.get(path);
      if (output === undefined) {
        return { stdout: "", stderr: "no such path", exitCode: 128, timedOut: false };
      }
      return { stdout: output, stderr: "", exitCode: 0, timedOut: false };
    }
    if (command[0] === "git") return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    const noResult: CommandResult = { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    if (command.join(" ") === "produce-findings") {
      return {
        ...noResult,
        stdout: opts.producerStdout,
        exitCode: opts.producerExitCode ?? 0,
        timedOut: opts.producerTimedOut ?? false,
        cancelled: opts.producerCancelled ?? false,
      };
    }
    return noResult;
  };
  return { run, calls };
}

function evaluateInput(dir: string, run: RunCommand) {
  return {
    producer: "produce-findings",
    format: "sarif",
    changedFiles: ["app.py"],
    directory: dir,
    sessionStartedAt: SESSION_START_MS,
    run,
    signal: undefined,
    timeout: 30,
  };
}

describe("companion evaluator (moved analysis bulk)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "odf-eval-"));
    await writeFile(join(dir, "app.py"), "x = 1\n");
    await writeFile(join(dir, "mix.py"), "x = 1\n");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("labels predating findings foreign and carries the blame map", async () => {
    const { run } = stubRun({
      producerStdout: sarifDoc([sarifFinding("app.py", 5)]),
      blame: new Map([["app.py", porcelain([{ line: 5, time: OLD_TIME, commit: OLD_COMMIT }])]]),
    });
    const analysis = await evaluator.evaluate(evaluateInput(dir, run));
    expect(analysis.foreign.map((f) => f.path)).toEqual(["app.py"]);
    expect(analysis.own).toHaveLength(0);
    expect(analysis.unattributable).toHaveLength(0);
    expect(analysis.blame.get(blameLineKey("app.py", 5))).toEqual({
      authorTime: OLD_TIME,
      commit: OLD_COMMIT,
    });
    expect(analysis.raced.size).toBe(0);
  });

  it("labels session-time findings own", async () => {
    const authorTime = Math.floor(SESSION_START_MS / 1000) + 100;
    const { run } = stubRun({
      producerStdout: sarifDoc([sarifFinding("app.py", 5)]),
      blame: new Map([["app.py", porcelain([{ line: 5, time: authorTime, commit: NEW_COMMIT }])]]),
    });
    const analysis = await evaluator.evaluate(evaluateInput(dir, run));
    expect(analysis.own.map((f) => f.path)).toEqual(["app.py"]);
    expect(analysis.foreign).toHaveLength(0);
    expect(analysis.unattributable).toHaveLength(0);
  });

  it("splits mixed findings into own and foreign", async () => {
    const authorTime = Math.floor(SESSION_START_MS / 1000) + 100;
    const { run } = stubRun({
      producerStdout: sarifDoc([sarifFinding("mix.py", 2), sarifFinding("mix.py", 9)]),
      blame: new Map([
        [
          "mix.py",
          porcelain([
            { line: 2, time: OLD_TIME, commit: OLD_COMMIT },
            { line: 9, time: authorTime, commit: NEW_COMMIT },
          ]),
        ],
      ]),
    });
    const analysis = await evaluator.evaluate(evaluateInput(dir, run));
    expect(analysis.own.map((f) => f.startLine)).toEqual([9]);
    expect(analysis.foreign.map((f) => f.startLine)).toEqual([2]);
    expect(analysis.unattributable).toHaveLength(0);
  });

  it("unblamable files land unattributable (fail-closed)", async () => {
    const { run } = stubRun({
      producerStdout: sarifDoc([sarifFinding("gone.py", 1)]),
      blame: new Map(),
    });
    const analysis = await evaluator.evaluate(evaluateInput(dir, run));
    expect(analysis.unattributable.map((f) => f.path)).toEqual(["gone.py"]);
    expect(analysis.own).toHaveLength(0);
    expect(analysis.foreign).toHaveLength(0);
  });

  it("ignores the producer exit code (0 and 1 both carry findings)", async () => {
    const { run } = stubRun({
      producerStdout: sarifDoc([sarifFinding("app.py", 5)]),
      producerExitCode: 1,
      blame: new Map([["app.py", porcelain([{ line: 5, time: OLD_TIME, commit: OLD_COMMIT }])]]),
    });
    const analysis = await evaluator.evaluate(evaluateInput(dir, run));
    expect(analysis.foreign).toHaveLength(1);
  });

  it("fails closed on producer timeout", async () => {
    const { run } = stubRun({
      producerStdout: sarifDoc([sarifFinding("app.py", 5)]),
      producerTimedOut: true,
    });
    await expect(evaluator.evaluate(evaluateInput(dir, run))).rejects.toBeInstanceOf(
      AttributionError,
    );
  });

  it("fails closed on producer cancellation", async () => {
    const { run } = stubRun({
      producerStdout: sarifDoc([sarifFinding("app.py", 5)]),
      producerCancelled: true,
    });
    await expect(evaluator.evaluate(evaluateInput(dir, run))).rejects.toBeInstanceOf(
      AttributionError,
    );
  });

  it("fails closed on unregistered format", async () => {
    const { run } = stubRun({ producerStdout: "whatever" });
    await expect(
      evaluator.evaluate({ ...evaluateInput(dir, run), format: "never-registered" }),
    ).rejects.toThrowError("Unknown findings format: never-registered");
  });

  it("fails closed on unparseable producer output", async () => {
    const { run } = stubRun({ producerStdout: "not json at all" });
    await expect(evaluator.evaluate(evaluateInput(dir, run))).rejects.toBeInstanceOf(
      AttributionError,
    );
  });

  it("empty findings throw EmptyFindingsError (the gate still blocks on it)", async () => {
    const { run } = stubRun({ producerStdout: sarifDoc([]) });
    const error = await evaluator.evaluate(evaluateInput(dir, run)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmptyFindingsError);
    expect(error).toBeInstanceOf(AttributionError);
  });
});

describe("evaluator end to end (same fixture, same verdict)", () => {
  const REVIEW_BODY =
    "Scope: src/a.ts changed to fix the completion gate test fixture. " +
    "Findings: style-enforcer reported no violations on the changed file; " +
    "test-grounder confirmed the new test fails without the change and passes with it; " +
    "code-reviewer found no correctness defects; pattern-guardian confirmed no new abstractions. " +
    "Resolution: all findings addressed and the gate suite is green.";

  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "odf-eval-e2e-"));
    await mkdir(dirname(join(dir, REVIEW_ARTIFACT_REL)), { recursive: true });
    await writeFile(join(dir, REVIEW_ARTIFACT_REL), REVIEW_BODY);
    await writeFile(join(dir, "app.py"), "x = 1\n");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function drive(sarif: string, blame: Map<string, string>, sessionID: string) {
    const calls: string[][] = [];
    const run: RunCommand = async (command) => {
      calls.push(command);
      if (command[0] === "git" && command[1] === "blame") {
        const path = command[command.length - 1];
        const output = blame.get(path);
        if (output === undefined) {
          return { stdout: "", stderr: "no such path", exitCode: 128, timedOut: false };
        }
        return { stdout: output, stderr: "", exitCode: 0, timedOut: false };
      }
      if (command[0] === "git") return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
      if (command.join(" ") === "eval-check") {
        return { stdout: "check failed", stderr: "", exitCode: 1, timedOut: false };
      }
      if (command.join(" ") === "eval-producer") {
        return { stdout: sarif, stderr: "", exitCode: 0, timedOut: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };
    const entries: { level: string; message: string }[] = [];
    const log: LogFn = async (level, message) => {
      entries.push({ level, message });
    };
    const tracker = createChangedFileTracker();
    // The review body covers src/a.ts (never the finding paths —
    // findings need not be session changes to attribute).
    tracker.add("src/a.ts");
    const config = resolveConfig({
      profile: "standard",
      gate: {
        block_on_failure: true,
        attribution: { findings: true, check: "eval-check", producer: "eval-producer" },
      },
    });
    return {
      deps: {
        run,
        config,
        directory: dir,
        sessionID,
        tracker,
        blockCounts: createBlockStore(undefined),
        stuckSnapshots: createStuckSnapshotStore(undefined),
        log,
        sessionStartedAt: () => Date.now(),
      },
      entries,
    };
  }

  it("all foreign → pass with note", async () => {
    const { deps, entries } = await drive(
      sarifDoc([sarifFinding("app.py", 5)]),
      new Map([["app.py", porcelain([{ line: 5, time: OLD_TIME, commit: OLD_COMMIT }])]]),
      "eval-e2e-foreign",
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("pass");
    expect(entries.some((e) => e.message.includes("finding attribution"))).toBe(true);
  });

  it("session-attributed → blocked", async () => {
    const authorTime = Math.floor(Date.now() / 1000) + 100;
    const { deps } = await drive(
      sarifDoc([sarifFinding("app.py", 5)]),
      new Map([["app.py", porcelain([{ line: 5, time: authorTime, commit: NEW_COMMIT }])]]),
      "eval-e2e-own",
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    expect(verdict.summary).toContain("Session-attributed findings (blocking)");
  });
});
