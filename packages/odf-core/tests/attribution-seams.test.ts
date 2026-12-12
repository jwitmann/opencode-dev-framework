import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AttributionError,
  EmptyFindingsError,
  getInitFlow,
  initFlowLabels,
  type ProducerInitCommandDeps,
  type ProducerInitFlow,
  registerFindingTranslator,
  registerInitFlow,
  runMissingInitFlowCommand,
} from "../src/core/attribution.js";
import { createBlockStore, createStuckSnapshotStore } from "../src/core/block-store.js";
import { parseInitArgs } from "../src/core/commands.js";
import { resolveConfig } from "../src/core/config.js";
import { createChangedFileTracker } from "../src/core/gate.js";
import { evaluateCompletion, REVIEW_ARTIFACT_REL } from "../src/core/harness.js";
import type { CommandResult, RunCommand, RunCommandOptions } from "../src/core/host.js";
import type { LogFn, LogLevel } from "../src/core/logger.js";
import type { Config } from "../src/core/types.js";

/**
 * Slice-1 seam tests (plan 48, slice 2 moved the flow bodies to the
 * companion): the flow registry, the evaluator registry, the adapter
 * miss path, and the harness branch — all fail-before, all core-side.
 * No test here imports a flow module: the registry mechanism the
 * adapter setup relies on (a populated registry read through lookup)
 * is pinned with test-registered `odf-test-*` flows, and the real
 * import-registers-flow mechanism lives in the companion
 * (`tests/register.test.ts`). Nothing here registers a real flow, a
 * real translator for a real format, or a real evaluator — file
 * isolation keeps those registries exactly as each test leaves them.
 */

const FLOW_A: ProducerInitFlow = {
  label: "odf-test-flow",
  format: "odf-test-format",
  helpLine: "Wire an odf-test-flow findings producer (stub)",
  parseArgs: () => ({ refresh: false }),
  runCommand: async () => false,
};

function stubDeps(dir: string) {
  const deliver = vi.fn(async (_text: string, _delivery: unknown) => undefined);
  const note = vi.fn(
    async (_level: "info" | "warn", _message: string, _extra?: Record<string, unknown>) =>
      undefined,
  );
  const run: RunCommand = vi.fn(async () => ({
    stdout: "",
    stderr: "",
    exitCode: 0,
    timedOut: false,
  }));
  const deps: ProducerInitCommandDeps = {
    directory: dir,
    run,
    delivery: undefined,
    refresh: false,
    checkAlive: () => undefined,
    reload: async () => undefined,
    deliver,
    note,
  };
  return { deps, deliver, note };
}

describe("init flow registry", () => {
  it("returns undefined for an unregistered label", () => {
    expect(getInitFlow("odf-test-never-registered")).toBeUndefined();
  });

  it("round-trips a registered flow and lists its label", () => {
    registerInitFlow(FLOW_A);
    expect(getInitFlow("odf-test-flow")).toBe(FLOW_A);
    expect(initFlowLabels()).toContain("odf-test-flow");
  });

  it("last registration wins", () => {
    const updated: ProducerInitFlow = { ...FLOW_A, format: "odf-test-format-v2" };
    registerInitFlow(updated);
    expect(getInitFlow("odf-test-flow")).toBe(updated);
  });
});

describe("attribution evaluator registry", () => {
  // Fresh module graph per test (eslint-init.test.ts precedent):
  // the single-slot evaluator is file-global state, so unit tests
  // prove the default on a re-imported registry instead of the
  // file's own history — and leave the static instance pristine for
  // the harness tests below, which require no evaluator.
  it("is absent by default (no analysis without an evaluator)", async () => {
    vi.resetModules();
    const fresh = await import("../src/core/attribution.js");
    expect(fresh.getAttributionEvaluator()).toBeUndefined();
  });

  it("last registration wins", async () => {
    vi.resetModules();
    const fresh = await import("../src/core/attribution.js");
    const empty = () => ({
      own: [],
      foreign: [],
      unattributable: [],
      blame: new Map(),
      raced: new Set(),
    });
    const first = { evaluate: async () => empty() };
    const second = { evaluate: async () => empty() };
    fresh.registerAttributionEvaluator(first);
    fresh.registerAttributionEvaluator(second);
    expect(fresh.getAttributionEvaluator()).toBe(second);
  });
});

describe("unregistered flow dispatch (adapter miss path)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "odf-seam-miss-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses cleanly instead of throwing", async () => {
    const { deps, deliver } = stubDeps(dir);
    const base: Omit<ProducerInitCommandDeps, "refresh"> = deps;
    const delivered = await runMissingInitFlowCommand("df-init-tsc", "tsc", base);
    expect(delivered).toBe(true);
    const text = String(deliver.mock.calls[0]?.[0] ?? "");
    expect(text).toContain("df-init-tsc: no init flow is registered");
    expect(text).toContain("Nothing written.");
  });
});

describe("flow lookup dispatch (adapter handler mechanism)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "odf-seam-flow-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("dispatches through the registry, not an import", async () => {
    // Adapter handlers read the flow from the registry at run time
    // (the companion populated it at load). A test-registered flow
    // proves the dispatch path; the real flows' translator-absent
    // refusals are pinned by the moved companion suites.
    registerInitFlow({
      label: "odf-test-tsc",
      format: "odf-test-tsc-format",
      helpLine: "Wire an odf-test-tsc findings producer (stub)",
      parseArgs: (raw) => parseInitArgs(raw, "df-init-tsc"),
      runCommand: async (deps) => {
        await deps.deliver(
          "odf-test-tsc: no translator is registered for format `odf-test-tsc-format`.",
          deps.delivery,
        );
        return true;
      },
    });
    const flow = getInitFlow("odf-test-tsc");
    expect(flow).toBeDefined();
    expect(() => flow?.parseArgs("--bogus")).toThrowError("Unexpected /df-init-tsc argument");
    const { deps, deliver } = stubDeps(dir);
    const delivered = await flow?.runCommand(deps);
    expect(delivered).toBe(true);
    expect(String(deliver.mock.calls[0]?.[0] ?? "")).toContain("no translator is registered");
  });
});

// -- Harness evaluator-absent path (no evaluator registered in this file) --
// Slice-3 fail-before: with no evaluator there is no analysis to fold,
// so a wired block falls through to the gate's original merits —
// exactly like today's unregistered-format path. Not a throw, not
// silent green, and the producer never runs (nothing would consume its
// output). The same all-foreign fixture the inline path used to pass
// is the discriminating case: it passed before, it blocks after.

registerFindingTranslator("odf-test-seam", (stdout) => {
  const text = stdout.trim();
  if (text === "") {
    throw new EmptyFindingsError("odf-test-seam");
  }
  return text.split("\n").map((raw) => {
    const match = /^(.*):(\d+):\s*(\S+)\s+(.*)$/.exec(raw.trim());
    if (match === null) {
      throw new AttributionError(`Unparseable seam finding: ${raw}`);
    }
    const [, path, line, ruleId, message] = match;
    return {
      path,
      startLine: Number(line),
      endLine: Number(line),
      ruleId,
      message,
    };
  });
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

const NO_GIT = () => ({ stderr: "not a git repository", exitCode: 128 });

function resolve(raw: Config) {
  return resolveConfig(raw, "/project/.opencode-dev-framework.yml");
}

const SEAM_CHECK = "odf-test-seam-check --fail";
const SEAM_PRODUCER = "odf-test-seam-producer --sarif";

function seamDeps(
  dir: string,
  resultFor: (command: string[]) => Partial<CommandResult>,
  sessionID: string,
) {
  const { calls, run } = stubRun(resultFor);
  const { entries, log } = stubLog();
  const tracker = createChangedFileTracker();
  tracker.add("src/a.ts");
  const blockCounts = createBlockStore(undefined);
  const stuckSnapshots = createStuckSnapshotStore(undefined);
  const config = resolve({
    profile: "standard",
    gate: {
      block_on_failure: true,
      attribution: {
        findings: true,
        check: SEAM_CHECK,
        producer: SEAM_PRODUCER,
        format: "odf-test-seam",
      },
    },
  });
  return {
    deps: {
      run,
      config,
      directory: dir,
      sessionID,
      tracker,
      blockCounts,
      stuckSnapshots,
      log,
      sessionStartedAt: () => Date.now(),
    },
    calls,
    entries,
  };
}

const PORCELAIN = (authorTime: number) => `${"a".repeat(40)} 1 3 1\nauthor-time ${authorTime}\n`;

function seamResultFor(stdout: string, authorTime: number) {
  return (command: string[]) => {
    if (command[0] === "odf-test-seam-check") return { exitCode: 1, stdout: "" };
    if (command[0] === "odf-test-seam-producer") return { exitCode: 1, stdout };
    if (command[0] === "git" && command[1] === "blame") {
      return { exitCode: 0, stdout: PORCELAIN(authorTime) };
    }
    if (command[0] === "git") return NO_GIT();
    return {};
  };
}

describe("harness evaluator-absent path (no evaluator)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "odf-seam-gate-"));
    await mkdir(dirname(join(dir, REVIEW_ARTIFACT_REL)), { recursive: true });
    await writeFile(join(dir, REVIEW_ARTIFACT_REL), REVIEW_BODY);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("blocks on the check's merits without running the producer", async () => {
    const { deps, calls, entries } = seamDeps(
      dir,
      seamResultFor("seam-old.ts:3: SEAM001 ancient\n", 1000),
      "seam-absent-foreign",
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    expect(verdict.summary).not.toContain("Session-attributed findings (blocking)");
    expect(verdict.summary).not.toContain("do not block");
    expect(entries.some((e) => e.message.includes("finding attribution"))).toBe(false);
    expect(calls.some((c) => c.command[0] === "odf-test-seam-producer")).toBe(false);
  });

  it("blocks on the check's merits for session-attributed output", async () => {
    const authorTime = Math.floor(Date.now() / 1000) + 100;
    const { deps } = seamDeps(
      dir,
      seamResultFor("seam-new.ts:3: SEAM002 fresh\n", authorTime),
      "seam-absent-own",
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    expect(verdict.summary).not.toContain("Session-attributed findings (blocking)");
  });
});
