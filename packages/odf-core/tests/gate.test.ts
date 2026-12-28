import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../src/core/config";
import {
  createChangedFileTracker,
  DEFAULT_GATE_TIMEOUT_SECONDS,
  describeStepOutcome,
  runGate,
  substituteFiles,
  summarizeGate,
} from "../src/core/gate";
import type { CommandResult, RunCommand, RunCommandOptions } from "../src/core/host";
import { createLintLimiter } from "../src/core/lint";
import { extractRedirectTargets } from "../src/core/protect";
import type { Config } from "../src/core/types";

function resolve(raw: Config) {
  return resolveConfig(raw, "/project/.opencode-dev-framework.yml");
}

interface RunCall {
  command: string[];
  options?: RunCommandOptions;
}

type ResultFor = (command: string[]) => Partial<CommandResult>;

/** Stubbed runner; `resultFor` customizes results per command. */
function stubRun(resultFor: ResultFor = () => ({})) {
  const calls: RunCall[] = [];
  const run: RunCommand = async (command, options) => {
    calls.push({ command, options });
    return { stdout: "", stderr: "", exitCode: 0, timedOut: false, ...resultFor(command) };
  };
  return { calls, run };
}

const GATE_COMMANDS = {
  typecheck: "tsc --noEmit",
  test: "npm test",
  test_changed: "vitest related {files}",
};

const statCount = vi.hoisted(() => ({ count: 0 }));

// Count existence probes without changing filesystem behavior: every other
// `node:fs` export delegates to the original, so temp-dir setup is real.
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    existsSync: (...args: Parameters<typeof original.existsSync>): boolean => {
      statCount.count += 1;
      return original.existsSync(...args);
    },
  };
});

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Real temp dir with the named files materialized (ghosts stay absent). */
function makeTempDir(...files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "odf-gate-"));
  tempDirs.push(dir);
  for (const f of files) writeFileSync(join(dir, f), "export {};\n", "utf8");
  return dir;
}

describe("changed-file tracker", () => {
  it("tracks, deduplicates, and clears files", () => {
    const tracker = createChangedFileTracker();
    tracker.add("src/a.ts");
    tracker.add("src/b.ts");
    tracker.add("src/a.ts");
    expect(tracker.getChangedFiles()).toEqual(["src/a.ts", "src/b.ts"]);
    tracker.clearChangedFiles();
    expect(tracker.getChangedFiles()).toEqual([]);
  });

  it("removeFiles drops only the evaluated snapshot (cross-session survival)", () => {
    const tracker = createChangedFileTracker();
    tracker.add("src/a.ts");
    tracker.add("src/b.ts");
    tracker.removeFiles(["src/a.ts"]);
    expect(tracker.getChangedFiles()).toEqual(["src/b.ts"]);
    // Removing an unevaluated file is a no-op (generation stable).
    const generation = tracker.getGeneration();
    tracker.removeFiles(["src/c.ts"]);
    expect(tracker.getChangedFiles()).toEqual(["src/b.ts"]);
    expect(tracker.getGeneration()).toBe(generation);
  });

  it("rejects unexpanded shell-variable redirect paths without recording or bumping generation", () => {
    const tracker = createChangedFileTracker();
    tracker.add("src/real.ts", "/project");
    const generation = tracker.getGeneration();
    for (const phantom of [
      "$T/package.json",
      "$DEST/bun-cache",
      "${DEST}/out.log",
      "$1/out.txt",
      "$T",
      "./$T/out",
      "sub/../$T/out",
      "$T.log",
      "${DEST}.log",
    ]) {
      expect(tracker.add(phantom, "/project")).toBe(false);
      expect(tracker.has(phantom, "/project")).toBe(false);
    }
    expect(tracker.getChangedFiles()).toEqual(["src/real.ts"]);
    expect(tracker.getGeneration()).toBe(generation);
  });

  it("drops shell $VAR redirect targets while keeping literal redirect targets", () => {
    const dir = makeTempDir("out.log");
    const tracker = createChangedFileTracker();
    const targets = extractRedirectTargets(
      'echo hi > "./$T/package.json" && printf x > $DEST.log && echo ok >> out.log',
    );
    const added = targets.filter((target) => tracker.add(target, dir));
    expect(added).toEqual(["out.log"]);
    expect(tracker.getChangedFiles()).toEqual(["out.log"]);
  });

  it("tracks mutation generation on duplicate edits and clears", () => {
    const tracker = createChangedFileTracker();
    expect(tracker.getGeneration()).toBe(0);
    tracker.add("src/a.ts");
    tracker.add("src/a.ts");
    expect(tracker.getGeneration()).toBe(2);
    expect(tracker.add("../outside.ts")).toBe(false);
    expect(tracker.getGeneration()).toBe(2);
    tracker.clearChangedFiles();
    expect(tracker.getGeneration()).toBe(3);
  });

  it("stores absolute paths relative to the directory", () => {
    const tracker = createChangedFileTracker();
    tracker.add("/project/src/a.ts", "/project");
    expect(tracker.getChangedFiles()).toEqual(["src/a.ts"]);
  });

  it("normalizes path aliases and refuses nested escapes", () => {
    const tracker = createChangedFileTracker();
    expect(tracker.add("./src/a.ts")).toBe(true);
    expect(tracker.add("src/../src/a.ts")).toBe(true);
    expect(tracker.getChangedFiles()).toEqual(["src/a.ts"]);
    expect(tracker.add("sub/../../outside.ts")).toBe(false);
  });

  it("refuses absolute paths outside the directory (sibling repos, .git metadata)", () => {
    const tracker = createChangedFileTracker();
    expect(
      tracker.add("/home/jerome/operator-memory/.git/HEAD", "/home/jerome/opencode-dev-framework"),
    ).toBe(false);
    expect(
      tracker.add(
        "/home/jerome/opencode-dev-framework/src/a.ts",
        "/home/jerome/opencode-dev-framework",
      ),
    ).toBe(true);
    // Relative paths (the common caller shape) are unaffected.
    expect(tracker.add("src/b.ts", "/home/jerome/opencode-dev-framework")).toBe(true);
    expect(tracker.has("../operator-memory/.git/HEAD", "/home/jerome/opencode-dev-framework")).toBe(
      false,
    );
    expect(tracker.getChangedFiles()).toEqual(["src/a.ts", "src/b.ts"]);
  });
});

describe("substituteFiles", () => {
  it("expands a standalone {files} token to multiple argv entries", () => {
    expect(substituteFiles("vitest related {files}", ["a.ts", "b.ts"])).toEqual([
      "vitest",
      "related",
      "a.ts",
      "b.ts",
    ]);
  });

  it("replaces an embedded {files} token inline", () => {
    expect(substituteFiles("go test {files}", ["./pkg/..."])).toEqual(["go", "test", "./pkg/..."]);
  });

  it("leaves commands without the token unchanged", () => {
    expect(substituteFiles("npm test", ["a.ts"])).toEqual(["npm", "test"]);
  });
});

describe("runGate", () => {
  it("passes when typecheck and tests are green", async () => {
    const config = resolve({ profile: "standard", commands: GATE_COMMANDS });
    const { calls, run } = stubRun();

    const report = await runGate(run, config, ["src/a.ts"], { cwd: "/project" });

    expect(report.ran).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.failedSteps).toEqual([]);
    expect(calls.map((c) => c.command[0])).toEqual(["tsc", "npm"]);
  });

  it("reports failure when the test step fails and still runs all steps", async () => {
    const config = resolve({ profile: "standard", commands: GATE_COMMANDS });
    const { calls, run } = stubRun((command) =>
      command[0] === "npm" ? { exitCode: 1, stderr: "1 failing test" } : {},
    );

    const report = await runGate(run, config, ["src/a.ts"], { cwd: "/project" });

    expect(report.ok).toBe(false);
    expect(report.failedSteps.map((s) => s.name)).toEqual(["test"]);
    expect(report.failedSteps[0].result?.stderr).toBe("1 failing test");
    // Aggregation: typecheck ran even though it comes first and passed, and no
    // step was aborted by the failure.
    expect(calls).toHaveLength(2);
  });

  it("skips when skip_unchanged is set and nothing changed", async () => {
    const config = resolve({ profile: "standard", commands: GATE_COMMANDS });
    const { calls, run } = stubRun();

    const report = await runGate(run, config, [], { cwd: "/project" });

    expect(report.ran).toBe(false);
    expect(report.reason).toBe("no changed files");
    expect(report.ok).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("runs with no changes when skip_unchanged is false", async () => {
    const config = resolve({
      profile: "standard",
      commands: GATE_COMMANDS,
      gate: { skip_unchanged: false },
    });
    const { calls, run } = stubRun();

    const report = await runGate(run, config, [], { cwd: "/project" });

    expect(report.ran).toBe(true);
    expect(calls.map((c) => c.command[0])).toEqual(["tsc", "npm"]);
  });

  it("scopes tests to changed files when scope is changed", async () => {
    const dir = makeTempDir("a.ts", "b.ts");
    const config = resolve({
      profile: "standard",
      commands: GATE_COMMANDS,
      gate: { scope: "changed" },
    });
    const { calls, run } = stubRun();

    const report = await runGate(run, config, ["a.ts", "b.ts"], { cwd: dir });

    expect(report.ok).toBe(true);
    const testCall = calls.find((c) => c.command[0] === "vitest");
    expect(testCall?.command).toEqual(["vitest", "related", "a.ts", "b.ts"]);
  });

  it("drops deleted files from changed-scope test substitution", async () => {
    const dir = makeTempDir("a.ts");
    const config = resolve({
      profile: "standard",
      commands: GATE_COMMANDS,
      gate: { scope: "changed" },
    });
    const { calls, run } = stubRun();

    const report = await runGate(run, config, ["a.ts", "deleted.ts"], { cwd: dir });

    expect(report.ok).toBe(true);
    const testCall = calls.find((c) => c.command[0] === "vitest");
    expect(testCall?.command).toEqual(["vitest", "related", "a.ts"]);
  });

  it("skips the test step when scope is changed but test_changed is not configured", async () => {
    const config = resolve({
      profile: "standard",
      commands: { test: "npm test" },
      gate: { scope: "changed", run_typecheck: false },
    });
    const { run } = stubRun();

    const report = await runGate(run, config, ["src/a.ts"], { cwd: "/project" });

    expect(report.ran).toBe(false);
    expect(report.steps[0]).toMatchObject({
      name: "test",
      skipped: true,
      reason: "no test_changed command configured",
    });
  });

  it("stats nothing when no gate template consumes {files} (plan 33 WP-15)", async () => {
    const config = resolve({
      profile: "standard",
      commands: { typecheck: "tsc --noEmit", test: "npm test" },
      gate: { lint_changed: false },
    });
    const { run } = stubRun();
    statCount.count = 0;

    const report = await runGate(run, config, ["ghost-a.ts", "ghost-b.ts"], { cwd: "/project" });

    expect(report.ok).toBe(true);
    // The ghost filter never runs: no `{files}` template needs it.
    expect(statCount.count).toBe(0);
  });

  it("stats each changed file exactly once across test and acceptance {files} use (plan 33 WP-15)", async () => {
    const dir = makeTempDir("a.ts", "b.ts");
    const config = resolve({
      profile: "standard",
      commands: GATE_COMMANDS,
      gate: {
        scope: "changed",
        lint_changed: false,
        acceptance: [{ name: "audit", command: "audit {files}" }],
      },
    });
    const { calls, run } = stubRun();
    statCount.count = 0;

    const report = await runGate(run, config, ["a.ts", "b.ts"], { cwd: dir });

    expect(report.ok).toBe(true);
    const testCall = calls.find((c) => c.command[0] === "vitest");
    expect(testCall?.command).toEqual(["vitest", "related", "a.ts", "b.ts"]);
    expect(calls.find((c) => c.command[0] === "audit")?.command).toEqual(["audit", "a.ts", "b.ts"]);
    // One memoized pass, shared by the test step and the acceptance check.
    expect(statCount.count).toBe(2);
  });

  it("applies the configured timeout to every command", async () => {
    const config = resolve({
      profile: "standard",
      commands: GATE_COMMANDS,
      gate: { timeout: 42 },
    });
    const { calls, run } = stubRun();

    await runGate(run, config, ["src/a.ts"], { cwd: "/project" });

    expect(calls.every((c) => c.options?.timeout === 42)).toBe(true);
  });

  it("a pre-aborted signal runs no command and reports cancelled (plan 33 WP-13)", async () => {
    const config = resolve({ profile: "standard", commands: GATE_COMMANDS });
    const { calls, run } = stubRun();
    const controller = new AbortController();
    controller.abort();

    const report = await runGate(run, config, ["src/a.ts"], {
      cwd: "/project",
      signal: controller.signal,
    });

    expect(report.cancelled).toBe(true);
    expect(report.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("an abort mid-test resolves cancelled instead of a pass or failure (plan 33 WP-13)", async () => {
    const config = resolve({ profile: "standard", commands: GATE_COMMANDS });
    const controller = new AbortController();
    let releaseTest!: () => void;
    const gateOpen = new Promise<void>((resolve) => {
      releaseTest = resolve;
    });
    const calls: RunCall[] = [];
    const holdingRun: RunCommand = async (command, options) => {
      calls.push({ command, options });
      if (command[0] === "npm") {
        // The npm test run parks until the abort lands, like a killed child.
        await gateOpen;
        return { stdout: "", stderr: "", exitCode: 0, timedOut: false, cancelled: true };
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };
    const pending = runGate(holdingRun, config, ["src/a.ts"], {
      cwd: "/project",
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    releaseTest();
    const report = await pending;

    expect(report.cancelled).toBe(true);
    expect(report.ok).toBe(false);
    expect(report.failedSteps).toEqual([]);
    expect(calls.map((c) => c.command[0])).toEqual(["tsc", "npm"]);
    // The signal travels with every gate command, so a real host child
    // would die with the abort instead of running to completion.
    expect(calls.every((c) => c.options?.signal === controller.signal)).toBe(true);
  });

  it("falls back to the default timeout when none is configured", async () => {
    const config = resolve({ profile: "standard", commands: GATE_COMMANDS });
    const { calls, run } = stubRun();

    await runGate(run, config, ["src/a.ts"], { cwd: "/project" });

    expect(calls.every((c) => c.options?.timeout === DEFAULT_GATE_TIMEOUT_SECONDS)).toBe(true);
  });

  it("lints each changed file when lint_changed is enabled", async () => {
    const dir = makeTempDir("main.go", "util.go");
    const config = resolve({
      profile: "strict",
      commands: { lint: { ".go": "golangci-lint run {file}" } },
      gate: { run_typecheck: false, run_tests: false, lint_changed: true },
    });
    const { calls, run } = stubRun();

    const report = await runGate(run, config, ["main.go", "util.go"], { cwd: dir });

    expect(report.ok).toBe(true);
    expect(report.steps.map((s) => s.name)).toEqual(["lint:main.go", "lint:util.go"]);
    expect(calls.map((c) => c.command)).toEqual([
      ["golangci-lint", "run", "main.go"],
      ["golangci-lint", "run", "util.go"],
    ]);
  });

  it("marks the gate failed when a lint step fails", async () => {
    const dir = makeTempDir("a.ts");
    const config = resolve({
      profile: "strict",
      commands: { lint: "eslint {file}" },
      gate: { run_typecheck: false, run_tests: false, lint_changed: true },
    });
    const { run } = stubRun(() => ({ exitCode: 2 }));

    const report = await runGate(run, config, ["a.ts"], { cwd: dir });

    expect(report.ok).toBe(false);
    expect(report.failedSteps.map((s) => s.name)).toEqual(["lint:a.ts"]);
  });

  it("reports ran=false when no gate commands are configured", async () => {
    const config = resolve({ profile: "standard" });
    const { run } = stubRun();

    const report = await runGate(run, config, ["src/a.ts"], { cwd: "/project" });

    expect(report.ran).toBe(false);
    expect(report.reason).toBe("no gate commands configured");
  });

  it("summarizes pass, failure, and skip outcomes", async () => {
    const config = resolve({ profile: "standard", commands: GATE_COMMANDS });

    const green = await runGate(stubRun().run, config, ["src/a.ts"], { cwd: "/project" });
    expect(summarizeGate(green)).toContain("completion gate passed");

    const failing = await runGate(stubRun(() => ({ exitCode: 1 })).run, config, ["src/a.ts"], {
      cwd: "/project",
    });
    expect(summarizeGate(failing)).toContain("completion gate FAILED");
    expect(summarizeGate(failing)).toContain("typecheck: failed (exit 1)");

    expect(summarizeGate(await runGate(stubRun().run, config, [], {}))).toContain("skipped");
  });
});

describe("runGate acceptance commands", () => {
  const BASE = {
    profile: "standard",
    commands: { typecheck: "true", test: "true" },
  } as const;

  it("runs no acceptance steps by default (old behavior preserved)", async () => {
    const config = resolve({ profile: "standard", commands: GATE_COMMANDS });
    const { calls, run } = stubRun();

    const report = await runGate(run, config, ["src/a.ts"], { cwd: "/project" });

    expect(report.steps.some((s) => s.name.startsWith("acceptance:"))).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("runs acceptance checks last, in declared order, labeled acceptance:<name>", async () => {
    const config = resolve({
      ...BASE,
      gate: {
        acceptance: [
          { name: "api-contract", command: "verify-api" },
          { name: "migration-safety", command: "check-migrations" },
        ],
      },
    });
    const { calls, run } = stubRun();

    const report = await runGate(run, config, ["src/a.ts"], { cwd: "/project" });

    expect(report.ok).toBe(true);
    expect(report.steps.map((s) => s.name)).toEqual([
      "typecheck",
      "test",
      "acceptance:api-contract",
      "acceptance:migration-safety",
    ]);
    expect(calls.map((c) => c.command[0])).toEqual([
      "true",
      "true",
      "verify-api",
      "check-migrations",
    ]);
  });

  it("aggregates: one failed acceptance still runs the rest and fails the report", async () => {
    const config = resolve({
      ...BASE,
      gate: {
        acceptance: [
          { name: "api-contract", command: "verify-api" },
          { name: "migration-safety", command: "check-migrations" },
        ],
      },
    });
    const { calls, run } = stubRun((command) =>
      command[0] === "verify-api" ? { exitCode: 1, stderr: "contract drift" } : {},
    );

    const report = await runGate(run, config, ["src/a.ts"], { cwd: "/project" });

    expect(report.ok).toBe(false);
    expect(report.failedSteps.map((s) => s.name)).toEqual(["acceptance:api-contract"]);
    expect(report.failedSteps[0].result?.stderr).toBe("contract drift");
    // Both acceptance checks ran despite the first failing.
    expect(calls.map((c) => c.command[0])).toContain("check-migrations");
    expect(summarizeGate(report)).toContain("acceptance:api-contract: failed (exit 1)");
  });

  it("per-check timeout overrides the gate timeout, which falls back to the default", async () => {
    const config = resolve({
      ...BASE,
      gate: {
        timeout: 60,
        acceptance: [
          { name: "slow", command: "verify-slow", timeout: 120 },
          { name: "plain", command: "verify-plain" },
        ],
      },
    });
    const { calls, run } = stubRun();

    await runGate(run, config, ["src/a.ts"], { cwd: "/project" });

    const timeoutFor = (argv0: string) =>
      calls.find((c) => c.command[0] === argv0)?.options?.timeout;
    expect(timeoutFor("true")).toBe(60);
    expect(timeoutFor("verify-slow")).toBe(120);
    expect(timeoutFor("verify-plain")).toBe(60);

    const noGateTimeout = resolve({
      ...BASE,
      gate: {
        acceptance: [{ name: "plain", command: "verify-plain" }],
      },
    });
    const second = stubRun();
    await runGate(second.run, noGateTimeout, ["src/a.ts"], { cwd: "/project" });
    expect(second.calls.find((c) => c.command[0] === "verify-plain")?.options?.timeout).toBe(
      DEFAULT_GATE_TIMEOUT_SECONDS,
    );
  });

  it("substitutes {files} and uses the project cwd", async () => {
    const dir = makeTempDir("a.ts", "b.ts");
    const config = resolve({
      ...BASE,
      gate: { acceptance: [{ name: "contract", command: "verify-contract {files}" }] },
    });
    const { calls, run } = stubRun();

    await runGate(run, config, ["a.ts", "b.ts"], { cwd: dir });

    const call = calls.find((c) => c.command[0] === "verify-contract");
    expect(call?.command).toEqual(["verify-contract", "a.ts", "b.ts"]);
    expect(call?.options?.cwd).toBe(dir);
  });

  it("skips acceptance checks when the gate skips", async () => {
    const config = resolve({
      ...BASE,
      gate: { acceptance: [{ name: "contract", command: "verify-contract" }] },
    });
    const { calls, run } = stubRun();

    const report = await runGate(run, config, [], { cwd: "/project" });

    expect(report.ran).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe("runGate concurrency", () => {
  it("runs typecheck and test concurrently while reporting in stable order", async () => {
    const config = resolve({ profile: "standard", commands: GATE_COMMANDS });
    const started: string[] = [];
    let testStarted!: () => void;
    const testStartedGate = new Promise<void>((resolve) => {
      testStarted = resolve;
    });
    const timeout = new Promise<"timed-out">((resolve) => {
      setTimeout(() => resolve("timed-out"), 1000);
    });
    let overlapped = false;
    const run: RunCommand = async (command) => {
      started.push(command[0]);
      if (command[0] === "npm") {
        testStarted();
      }
      if (command[0] === "tsc") {
        // Under sequential execution the test never starts while typecheck
        // is pending, so this races to "timed-out"; concurrently it wins.
        overlapped =
          (await Promise.race([testStartedGate.then(() => "started" as const), timeout])) ===
          "started";
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };

    const report = await runGate(run, config, ["src/a.ts"], { cwd: "/project" });

    expect(report.ok).toBe(true);
    expect(overlapped).toBe(true);
    expect(report.steps.map((s) => s.name)).toEqual(["typecheck", "test"]);
  });

  it("bounds concurrent per-file lints and keeps declared step order", async () => {
    const config = resolve({
      profile: "strict",
      commands: { ...GATE_COMMANDS, lint: "eslint {file}" },
    });
    const files = Array.from({ length: 8 }, (_, i) => `f${i}.ts`);
    const dir = makeTempDir(...files);
    let active = 0;
    let maxActive = 0;
    const run: RunCommand = async (command) => {
      if (command[0] === "eslint") {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };

    const report = await runGate(run, config, files, { cwd: dir });

    expect(report.ok).toBe(true);
    expect(maxActive).toBe(4);
    expect(report.steps.map((s) => s.name)).toEqual([
      "typecheck",
      "test",
      ...files.map((f) => `lint:${f}`),
    ]);
  });

  it("honors a shared limiter stricter than the internal cap", async () => {
    const lintOnly = resolve({
      profile: "strict",
      gate: { run_typecheck: false, run_tests: false, lint_changed: true },
      commands: { lint: "eslint {file}" },
    });
    const files = ["a.ts", "b.ts", "c.ts"];
    const dir = makeTempDir(...files);
    let active = 0;
    let maxActive = 0;
    const serialRun: RunCommand = async (command) => {
      if (command[0] === "eslint") {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };

    const report = await runGate(serialRun, lintOnly, files, {
      cwd: dir,
      lintLimiter: createLintLimiter(1),
    });

    expect(report.ok).toBe(true);
    expect(maxActive).toBe(1);
    expect(report.steps.map((s) => s.name)).toEqual(files.map((f) => `lint:${f}`));
  });
});

describe("runGate deleted files (ghost entries)", () => {
  it("skips lint for tracked files deleted mid-session instead of failing", async () => {
    const dir = makeTempDir("alive.go");
    const config = resolve({
      profile: "strict",
      commands: { lint: { ".go": "golangci-lint run {file}" } },
      gate: { run_typecheck: false, run_tests: false, lint_changed: true },
    });
    const { calls, run } = stubRun();

    // The ghost is skipped before any command runs (only alive.go is
    // linted), so the gate passes despite the deleted tracked entry.
    const report = await runGate(run, config, ["alive.go", "deleted.go"], { cwd: dir });

    expect(report.ok).toBe(true);
    expect(report.steps.map((s) => s.name)).toEqual(["lint:alive.go", "lint:deleted.go"]);
    expect(calls.map((c) => c.command)).toEqual([["golangci-lint", "run", "alive.go"]]);
  });
});

describe("runGate substitution ghost races (file vanishes mid-run)", () => {
  const BASE = {
    profile: "standard",
    commands: { test: "npm test" },
  } as const;

  function deletingRun(dir: string, victim: string, match: string): RunCommand {
    return (async (command: string[], _options?: RunCommandOptions) => {
      if (command[0] === match) rmSync(join(dir, victim), { force: true });
      return { stdout: "", stderr: "gone", exitCode: 1, timedOut: false };
    }) as RunCommand;
  }

  it("skips the test step when a substituted file vanishes mid-run", async () => {
    const dir = makeTempDir("a.ts");
    const config = resolve({
      ...BASE,
      commands: { test_changed: "vitest related {files}" },
      gate: { scope: "changed" },
    });
    const run = deletingRun(dir, "a.ts", "vitest");

    const report = await runGate(run, config, ["a.ts"], { cwd: dir });

    expect(report.ok).toBe(true);
    const step = report.steps.find((s) => s.name === "test");
    expect(step?.skipped).toBe(true);
    expect(step?.reason).toContain("mid-run");
  });

  it("keeps a genuine test failure when substituted files still exist", async () => {
    const dir = makeTempDir("a.ts");
    const config = resolve({
      ...BASE,
      commands: { test_changed: "vitest related {files}" },
      gate: { scope: "changed" },
    });
    const { run } = stubRun(() => ({ exitCode: 1 }));

    const report = await runGate(run, config, ["a.ts"], { cwd: dir });

    expect(report.ok).toBe(false);
    expect(report.failedSteps.map((s) => s.name)).toEqual(["test"]);
  });

  it("skips an acceptance check when a substituted file vanishes mid-run", async () => {
    const dir = makeTempDir("contract.json");
    const config = resolve({
      profile: "standard",
      commands: {},
      gate: { acceptance: [{ name: "contract", command: "verify-contract {files}" }] },
    });
    const run = deletingRun(dir, "contract.json", "verify-contract");

    const report = await runGate(run, config, ["contract.json"], { cwd: dir });

    expect(report.ok).toBe(true);
    const step = report.steps.find((s) => s.name === "acceptance:contract");
    expect(step?.skipped).toBe(true);
    expect(step?.reason).toContain("mid-run");
  });

  it("keeps a genuine acceptance failure when substituted files still exist", async () => {
    const dir = makeTempDir("contract.json");
    const config = resolve({
      profile: "standard",
      commands: {},
      gate: { acceptance: [{ name: "contract", command: "verify-contract {files}" }] },
    });
    const { run } = stubRun(() => ({ exitCode: 1 }));

    const report = await runGate(run, config, ["contract.json"], { cwd: dir });

    expect(report.ok).toBe(false);
    expect(report.failedSteps.map((s) => s.name)).toEqual(["acceptance:contract"]);
  });
});

describe("describeStepOutcome", () => {
  it("phrases every step outcome exactly", () => {
    expect(describeStepOutcome({ name: "t", skipped: true, reason: "ghost" })).toBe(
      "skipped (ghost)",
    );
    expect(describeStepOutcome({ name: "t", skipped: true })).toBe("skipped (unknown reason)");
    expect(describeStepOutcome({ name: "t", skipped: false })).toBe("no result");
    expect(
      describeStepOutcome({
        name: "t",
        skipped: false,
        result: { stdout: "", stderr: "", exitCode: 1, timedOut: true },
      }),
    ).toBe("timed out");
    expect(
      describeStepOutcome({
        name: "t",
        skipped: false,
        result: { stdout: "", stderr: "", exitCode: 0, timedOut: false },
      }),
    ).toBe("passed");
    expect(
      describeStepOutcome({
        name: "t",
        skipped: false,
        result: { stdout: "", stderr: "", exitCode: 2, timedOut: false },
      }),
    ).toBe("failed (exit 2)");
  });

  it("never claims a failing run when the child died by signal", () => {
    // `exitCode` is synthesized from `code ?? 1` on this path, so printing
    // it would assert a failing run that never completed.
    expect(
      describeStepOutcome({
        name: "test",
        skipped: false,
        result: { stdout: "", stderr: "", exitCode: 1, timedOut: false, signal: "SIGTERM" },
      }),
    ).toBe("failed (killed by SIGTERM — no completed run)");
  });

  it("names the captured output path after the note", () => {
    expect(
      describeStepOutcome({
        name: "test",
        skipped: false,
        note: "see the tail",
        outputPath: ".dev-framework/gate-output/test.log",
        result: { stdout: "", stderr: "", exitCode: 1, timedOut: false },
      }),
    ).toBe("failed (exit 1) — see the tail — output: .dev-framework/gate-output/test.log");
  });
});

describe("signal deaths still fail the gate", () => {
  // The distinct phrase is descriptive only: a killed child must remain a
  // failed step, or killing the check would become a way to pass the gate.
  it("a SIGTERM result is a failed step, never a pass or a skip", async () => {
    const { run } = stubRun((command) =>
      command.join(" ").includes("npm test")
        ? { exitCode: 1, signal: "SIGTERM", stdout: "half-finished output" }
        : {},
    );
    const report = await runGate(run, resolve({ commands: GATE_COMMANDS }), ["src/a.ts"]);
    expect(report.ok).toBe(false);
    expect(report.failedSteps.map((step) => step.name)).toEqual(["test"]);
    expect(summarizeGate(report)).toContain("test: failed (killed by SIGTERM — no completed run)");
  });
});
