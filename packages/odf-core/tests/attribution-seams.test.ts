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
} from "../src/core/attribution.js";
import { runMissingInitFlowCommand } from "../src/core/attribution-init.js";
import { createBlockStore, createStuckSnapshotStore } from "../src/core/block-store.js";
import { resolveConfig } from "../src/core/config.js";
import { createChangedFileTracker } from "../src/core/gate.js";
import { evaluateCompletion, REVIEW_ARTIFACT_REL } from "../src/core/harness.js";
import type { CommandResult, RunCommand, RunCommandOptions } from "../src/core/host.js";
import type { LogFn, LogLevel } from "../src/core/logger.js";
import type { Config } from "../src/core/types.js";

/**
 * Slice-1 seam tests (plan 48): the flow registry, the evaluator
 * registry, the adapter miss path, and the harness branch — all
 * fail-before, all core-side. Real init modules are imported only in
 * the two tests that re-import the registry (the init-flow
 * registration-timing test and the tsc translator-absent dispatch
 * test); every other test uses `odf-test-*` labels so nothing here
 * registers a real flow, a real translator for a real format, or a
 * real evaluator — file isolation keeps those registries exactly as
 * each test leaves them.
 */

const FLOW_A: ProducerInitFlow = {
  label: "odf-test-flow",
  format: "odf-test-format",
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

  it("importing a producer module registers its flow (adapter setup mechanism)", async () => {
    // Fresh graph (same precedent): the static instance may already
    // carry flows from the unit tests above, so the timing proof —
    // absent before import, present after — runs on a re-imported
    // registry the flow module populates on load.
    vi.resetModules();
    const freshAttr = await import("../src/core/attribution.js");
    expect(freshAttr.getInitFlow("tsc")).toBeUndefined();
    await import("../src/core/tsc-init.js");
    const flow = freshAttr.getInitFlow("tsc");
    expect(flow?.label).toBe("tsc");
    expect(flow?.format).toBe("tsc");
    expect(freshAttr.initFlowLabels()).toContain("tsc");
  });
});

describe("attribution evaluator registry", () => {
  // Fresh module graph per test (eslint-init.test.ts precedent):
  // the single-slot evaluator is file-global state, so unit tests
  // prove the default on a re-imported registry instead of the
  // file's own history — and leave the static instance pristine for
  // the harness tests below, which require no evaluator.
  it("is absent by default (inline analysis owns the verdict)", async () => {
    vi.resetModules();
    const fresh = await import("../src/core/attribution.js");
    expect(fresh.getAttributionEvaluator()).toBeUndefined();
  });

  it("last registration wins", async () => {
    vi.resetModules();
    const fresh = await import("../src/core/attribution.js");
    const first = { evaluate: async () => ({ own: [], foreign: [], unattributable: [] }) };
    const second = { evaluate: async () => ({ own: [], foreign: [], unattributable: [] }) };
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

describe("flow lookup dispatch (tsc, translator-absent tree)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "odf-seam-flow-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reaches the translator precondition through the registry, not the import", async () => {
    // Fresh graph: no "tsc" translator is registered on the re-imported
    // registry by construction (the stub translators other files
    // register live in their own graphs), so the tree reads core-alone
    // and the flow must degrade exactly as the direct call does: clean
    // handoff carrying the companion-missing refusal.
    vi.resetModules();
    const freshAttr = await import("../src/core/attribution.js");
    await import("../src/core/tsc-init.js");
    const flow = freshAttr.getInitFlow("tsc");
    expect(flow).toBeDefined();
    expect(() => flow?.parseArgs("--bogus")).toThrowError("Unexpected /df-init-tsc argument");
    const { deps, deliver } = stubDeps(dir);
    const delivered = await flow?.runCommand(deps);
    expect(delivered).toBe(true);
    expect(String(deliver.mock.calls[0]?.[0] ?? "")).toContain("no translator is registered");
  });
});

// -- Harness inline path (no evaluator registered in this file) --------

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
  const { run } = stubRun(resultFor);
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

describe("harness inline path (no evaluator)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "odf-seam-gate-"));
    await mkdir(dirname(join(dir, REVIEW_ARTIFACT_REL)), { recursive: true });
    await writeFile(join(dir, REVIEW_ARTIFACT_REL), REVIEW_BODY);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("passes when every finding predates the session", async () => {
    const { deps, entries } = seamDeps(
      dir,
      seamResultFor("seam-old.ts:3: SEAM001 ancient\n", 1000),
      "seam-inline-foreign",
    );
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("pass");
    expect(entries.some((e) => e.message.includes("finding attribution"))).toBe(true);
  });

  it("blocks when a finding is session-attributed", async () => {
    const authorTime = Math.floor(Date.now() / 1000) + 100;
    const { deps } = seamDeps(
      dir,
      seamResultFor("seam-new.ts:3: SEAM002 fresh\n", authorTime),
      "seam-inline-own",
    );
    // The blame stub answers for any path; the finding above is the
    // session one (future author-time always beats session start).
    const verdict = await evaluateCompletion(deps);
    expect(verdict.decision).toBe("blocked");
    expect(verdict.summary).toContain("Session-attributed findings (blocking)");
  });
});
