import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveConfig } from "../src/core/config";
import type { CommandResult, RunCommand, RunCommandOptions } from "../src/core/host";
import {
  createLintLimiter,
  DEFAULT_LINT_TIMEOUT_SECONDS,
  detectPreCommitAvailability,
  isLintFailure,
  isParallelLintEligible,
  lintFile,
  MAX_CONCURRENT_LINTS,
  matchExclude,
  resolveLintCommand,
  resolvePreCommitCommand,
  runPostEditBatch,
  summarizeLint,
} from "../src/core/lint";
import type { Config } from "../src/core/types";

function resolve(raw: Config) {
  return resolveConfig(raw, "/project/.opencode-dev-framework.yml");
}

interface RunCall {
  command: string[];
  options?: RunCommandOptions;
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Real temp dir with the named file materialized (ghosts stay absent). */
function makeTempDir(...files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "odf-lint-"));
  tempDirs.push(dir);
  for (const f of files) writeFileSync(join(dir, f), "export {};\n", "utf8");
  return dir;
}

/** Stubbed command runner recording calls and returning a canned result. */
function stubRun(result: Partial<CommandResult> = {}) {
  const calls: RunCall[] = [];
  const run: RunCommand = async (command, options) => {
    calls.push({ command, options });
    return { stdout: "", stderr: "", exitCode: 0, timedOut: false, ...result };
  };
  return { calls, run };
}

describe("resolveLintCommand", () => {
  it("prefers the per-extension override over the default", () => {
    const config = resolve({
      profile: "standard",
      commands: { lint: { ".go": "golangci-lint run {file}", default: "eslint {file}" } },
    });
    expect(resolveLintCommand(config, "main.go")).toEqual(["golangci-lint", "run", "main.go"]);
  });

  it("falls back to the default command for unknown extensions", () => {
    const config = resolve({
      profile: "standard",
      commands: { lint: { ".go": "golangci-lint run {file}", default: "eslint {file}" } },
    });
    expect(resolveLintCommand(config, "main.ts")).toEqual(["eslint", "main.ts"]);
  });

  it("accepts a plain string as the default command", () => {
    const config = resolve({ profile: "standard", commands: { lint: "eslint {file}" } });
    expect(resolveLintCommand(config, "main.ts")).toEqual(["eslint", "main.ts"]);
  });

  it("returns undefined when no lint command is configured", () => {
    const config = resolve({ profile: "standard" });
    expect(resolveLintCommand(config, "main.go")).toBeUndefined();
  });

  it("keeps commands without a {file} token as-is", () => {
    const config = resolve({ profile: "standard", commands: { lint: "golangci-lint run ./..." } });
    expect(resolveLintCommand(config, "main.go")).toEqual(["golangci-lint", "run", "./..."]);
  });

  it("substitutes the {dir} token with the file's directory", () => {
    const config = resolve({ profile: "standard", commands: { lint: "golangci-lint run {dir}" } });
    expect(resolveLintCommand(config, "pkg/api/server.go")).toEqual([
      "golangci-lint",
      "run",
      "pkg/api",
    ]);
  });

  it("substitutes {file} and {dir} together", () => {
    const config = resolve({ profile: "standard", commands: { lint: "echo {file} {dir}" } });
    expect(resolveLintCommand(config, "pkg/api/server.go")).toEqual([
      "echo",
      "pkg/api/server.go",
      "pkg/api",
    ]);
  });

  it("resolves {dir} to dot for bare filenames", () => {
    const config = resolve({ profile: "standard", commands: { lint: "golangci-lint run {dir}" } });
    expect(resolveLintCommand(config, "main.go")).toEqual(["golangci-lint", "run", "."]);
  });
});

describe("matchExclude", () => {
  it("matches nested globs against relative paths", () => {
    const config = resolve({ profile: "standard", exclude: ["**/generated/**"] });
    expect(matchExclude(config, "src/generated/api.go", "/project")).toBe("**/generated/**");
  });

  it("relativizes absolute paths against the directory", () => {
    const config = resolve({ profile: "standard", exclude: ["dist/**"] });
    expect(matchExclude(config, "/project/dist/out.js", "/project")).toBe("dist/**");
  });

  it("matches slash-less patterns against basenames", () => {
    const config = resolve({ profile: "standard", exclude: ["*.min.js"] });
    expect(matchExclude(config, "assets/app.min.js", "/project")).toBe("*.min.js");
  });

  it("returns undefined when nothing matches", () => {
    const config = resolve({ profile: "standard", exclude: ["dist/**"] });
    expect(matchExclude(config, "src/main.ts", "/project")).toBeUndefined();
  });

  it("normalizes aliased paths before matching", () => {
    const config = resolve({ profile: "standard", exclude: ["dist/**"] });
    expect(matchExclude(config, "././dist/out.js", "/project")).toBe("dist/**");
    expect(matchExclude(config, "src/../dist/out.js", "/project")).toBe("dist/**");
  });
});

describe("lintFile", () => {
  it("runs the linter for a changed .go file and captures output", async () => {
    const dir = makeTempDir("main.go");
    const config = resolve({
      profile: "standard",
      commands: { lint: { ".go": "golangci-lint run {file}" } },
    });
    const { calls, run } = stubRun({ stdout: "all good", exitCode: 0 });

    const outcome = await lintFile(run, config, "main.go", {
      cwd: dir,
      timeout: 30,
    });

    expect(outcome.skipped).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toEqual(["golangci-lint", "run", "main.go"]);
    expect(calls[0].options).toEqual({ cwd: dir, timeout: 30 });
    expect(outcome.result?.stdout).toBe("all good");
    expect(isLintFailure(outcome)).toBe(false);
  });

  it("does not lint an excluded file", async () => {
    const config = resolve({
      profile: "standard",
      commands: { lint: "eslint {file}" },
      exclude: ["**/generated/**"],
    });
    const { calls, run } = stubRun();

    const outcome = await lintFile(run, config, "src/generated/api.ts", { cwd: "/project" });

    expect(outcome.skipped).toBe(true);
    expect(outcome.reason).toContain("excluded");
    expect(calls).toHaveLength(0);
  });

  it("skips files with no configured linter", async () => {
    const config = resolve({ profile: "standard" });
    const { calls, run } = stubRun();

    const outcome = await lintFile(run, config, "main.go", { cwd: "/project" });

    expect(outcome.skipped).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("applies the default timeout when none is given", async () => {
    const dir = makeTempDir("main.ts");
    const config = resolve({ profile: "standard", commands: { lint: "eslint {file}" } });
    const { calls, run } = stubRun();

    await lintFile(run, config, "main.ts", { cwd: dir });

    expect(calls[0].options?.timeout).toBe(DEFAULT_LINT_TIMEOUT_SECONDS);
  });

  it("treats a timed-out lint as a failure", async () => {
    const dir = makeTempDir("main.ts");
    const config = resolve({ profile: "standard", commands: { lint: "eslint {file}" } });
    const { run } = stubRun({ timedOut: true, exitCode: 1 });

    const outcome = await lintFile(run, config, "main.ts", { cwd: dir, timeout: 1 });

    expect(isLintFailure(outcome)).toBe(true);
    expect(summarizeLint(outcome)).toContain("timed out");
  });

  it("treats a non-zero exit code as a failure and captures stderr", async () => {
    const dir = makeTempDir("main.ts");
    const config = resolve({ profile: "standard", commands: { lint: "eslint {file}" } });
    const { run } = stubRun({ exitCode: 2, stderr: "1 problem" });

    const outcome = await lintFile(run, config, "main.ts", { cwd: dir });

    expect(isLintFailure(outcome)).toBe(true);
    expect(outcome.result?.stderr).toBe("1 problem");
    expect(summarizeLint(outcome)).toContain("exit 2");
  });

  it("uses pre-commit when configured and available", async () => {
    const dir = makeTempDir("main.go");
    const config = resolve({
      profile: "standard",
      commands: { lint: { ".go": "golangci-lint run {file}" } },
      precommit: "auto",
    });
    const { calls, run } = stubRun();

    const outcome = await lintFile(run, config, "main.go", {
      cwd: dir,
      precommitAvailable: true,
    });

    expect(outcome.skipped).toBe(false);
    expect(calls[0].command).toEqual(["pre-commit", "run", "--files", "main.go"]);
  });

  it("falls back to configured lint when pre-commit is not available", async () => {
    const dir = makeTempDir("main.go");
    const config = resolve({
      profile: "standard",
      commands: { lint: { ".go": "golangci-lint run {file}" } },
      precommit: "auto",
    });
    const { calls, run } = stubRun();

    const outcome = await lintFile(run, config, "main.go", {
      cwd: dir,
      precommitAvailable: false,
    });

    expect(outcome.skipped).toBe(false);
    expect(calls[0].command).toEqual(["golangci-lint", "run", "main.go"]);
  });

  it("ignores pre-commit when precommit is off", async () => {
    const dir = makeTempDir("main.go");
    const config = resolve({
      profile: "standard",
      commands: { lint: { ".go": "golangci-lint run {file}" } },
      precommit: "off",
    });
    const { calls, run } = stubRun();

    await lintFile(run, config, "main.go", {
      cwd: dir,
      precommitAvailable: true,
    });

    expect(calls[0].command).toEqual(["golangci-lint", "run", "main.go"]);
  });
});

describe("resolvePreCommitCommand", () => {
  it("returns pre-commit run --files with the file path", () => {
    expect(resolvePreCommitCommand("src/main.go")).toEqual([
      "pre-commit",
      "run",
      "--files",
      "src/main.go",
    ]);
  });
});

describe("detectPreCommitAvailability", () => {
  it("returns true when pre-commit --version succeeds", async () => {
    const { run } = stubRun({ stdout: "pre-commit 3.0.0" });
    const available = await detectPreCommitAvailability(run, "/project");
    expect(available).toBe(true);
  });

  it("returns false when pre-commit --version fails", async () => {
    const { run } = stubRun({ exitCode: 127 });
    const available = await detectPreCommitAvailability(run, "/project");
    expect(available).toBe(false);
  });
});

describe("matchExclude matcher cache", () => {
  it("does not leak compiled matchers across config objects", () => {
    const withExclude = resolve({ profile: "standard", exclude: ["*.log"] });
    const withoutExclude = resolve({ profile: "standard", exclude: [] });
    expect(matchExclude(withExclude, "debug.log", "/project")).toBe("*.log");
    expect(matchExclude(withoutExclude, "debug.log", "/project")).toBeUndefined();
    expect(matchExclude(withExclude, "debug.log", "/project")).toBe("*.log");
  });
});

describe("createLintLimiter", () => {
  it("bounds concurrent executions and drains the queue", async () => {
    const limiter = createLintLimiter(2);
    let active = 0;
    let maxActive = 0;
    const task = async (id: number) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return id;
    };
    const results = await Promise.all([0, 1, 2, 3, 4].map((id) => limiter.run(() => task(id))));
    expect(results).toEqual([0, 1, 2, 3, 4]);
    expect(maxActive).toBe(2);
    expect(active).toBe(0);
  });

  it("releases the slot when a task rejects", async () => {
    const limiter = createLintLimiter(1);
    await expect(limiter.run(() => Promise.reject(new Error("lint boom")))).rejects.toThrow(
      "lint boom",
    );
    // The limiter is not wedged: the next task still runs.
    await expect(limiter.run(() => Promise.resolve("ok"))).resolves.toBe("ok");
  });

  it("starts queued tasks in call order", async () => {
    const limiter = createLintLimiter(1);
    const started: number[] = [];
    const gate = new Promise<void>((resolve) => setTimeout(resolve, 10));
    const task = (id: number) => async () => {
      started.push(id);
      await gate;
      return id;
    };
    await Promise.all([limiter.run(task(0)), limiter.run(task(1)), limiter.run(task(2))]);
    expect(started).toEqual([0, 1, 2]);
  });

  it("clamps non-positive limits to serial execution instead of deadlocking", async () => {
    const limiter = createLintLimiter(0);
    const order: number[] = [];
    await Promise.all([
      limiter.run(async () => {
        order.push(0);
        return 0;
      }),
      limiter.run(async () => {
        order.push(1);
        return 1;
      }),
    ]);
    expect(order).toEqual([0, 1]);
  });
});

describe("lintFile deleted files (ghost entries)", () => {
  it("skips files that no longer exist without running the linter", async () => {
    const dir = makeTempDir();
    const config = resolve({
      profile: "standard",
      commands: { lint: { ".go": "golangci-lint run {file}" } },
    });
    const { calls, run } = stubRun({ exitCode: 1 });

    const outcome = await lintFile(run, config, "deleted.go", { cwd: dir });

    expect(outcome.skipped).toBe(true);
    expect(outcome.reason).toContain("no longer exists");
    expect(calls).toHaveLength(0);
    expect(isLintFailure(outcome)).toBe(false);
  });

  it("lints files that still exist", async () => {
    const dir = makeTempDir("alive.go");
    const config = resolve({
      profile: "standard",
      commands: { lint: { ".go": "golangci-lint run {file}" } },
    });
    const { calls, run } = stubRun();

    const outcome = await lintFile(run, config, "alive.go", { cwd: dir });

    expect(outcome.skipped).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("converts a failure into a ghost skip when the file vanishes mid-lint (TOCTOU)", async () => {
    const dir = makeTempDir("flaky.go");
    const config = resolve({
      profile: "standard",
      commands: { lint: { ".go": "golangci-lint run {file}" } },
    });
    // The file exists at probe time, then vanishes before the linter
    // reports: re-probe must excuse the ghost, not fail the gate.
    const run: RunCommand = async (_command, _options) => {
      rmSync(join(dir, "flaky.go"));
      return { stdout: "", stderr: "some error", exitCode: 2, timedOut: false };
    };

    const outcome = await lintFile(run, config, "flaky.go", { cwd: dir });

    expect(outcome.skipped).toBe(true);
    expect(outcome.reason).toContain("no longer exists");
    expect(isLintFailure(outcome)).toBe(false);
  });
});

describe("Plan 33 WP-10: parallel lint eligibility", () => {
  const lintOnly = (lint: unknown) =>
    resolve({
      profile: "standard",
      commands: { lint: lint as never },
      on_edit: { format: false, lint: true },
    });

  it("admits a standalone {file} lint with no formatter", () => {
    expect(isParallelLintEligible(lintOnly("biome lint {file}"), "a.ts")).toBe(true);
  });

  it("admits per-extension {file} commands", () => {
    const config = lintOnly({ ".go": "golangci-lint run {file}", default: "eslint {file}" });
    expect(isParallelLintEligible(config, "main.go")).toBe(true);
  });

  it("rejects project-wide commands with no {file} token", () => {
    expect(isParallelLintEligible(lintOnly("tsc --noEmit"), "a.ts")).toBe(false);
  });

  it("rejects {dir} commands", () => {
    expect(isParallelLintEligible(lintOnly("golangci-lint run {dir}"), "pkg/a.go")).toBe(false);
  });

  it("rejects mixed {file} plus {dir} commands", () => {
    expect(isParallelLintEligible(lintOnly("echo {file} {dir}"), "a.ts")).toBe(false);
  });

  it("rejects formatter-bearing files when formatting is on", () => {
    const config = resolve({
      profile: "standard",
      commands: { lint: "biome lint {file}", format: "biome format --write {file}" },
      on_edit: { format: true, lint: true },
    });
    expect(isParallelLintEligible(config, "a.ts")).toBe(false);
  });

  it("admits lint when formatting is off despite a configured formatter", () => {
    const config = resolve({
      profile: "standard",
      commands: { lint: "biome lint {file}", format: "biome format --write {file}" },
      on_edit: { format: false, lint: true },
    });
    expect(isParallelLintEligible(config, "a.ts")).toBe(true);
  });

  it("rejects pre-commit fan-out while the probe is available", () => {
    const config = resolve({
      profile: "standard",
      commands: { lint: "biome lint {file}" },
      on_edit: { format: false, lint: true },
      precommit: "auto",
    });
    expect(isParallelLintEligible(config, "a.ts", { precommitAvailable: true })).toBe(false);
    expect(isParallelLintEligible(config, "a.ts", { precommitAvailable: false })).toBe(true);
    expect(isParallelLintEligible(config, "a.ts")).toBe(true);
  });

  it("rejects literal pre-commit invocations", () => {
    expect(isParallelLintEligible(lintOnly("pre-commit run --files {file}"), "a.ts")).toBe(false);
  });

  it("rejects when linting is off", () => {
    const config = resolve({
      profile: "standard",
      commands: { lint: "biome lint {file}" },
      on_edit: { format: false, lint: false },
    });
    expect(isParallelLintEligible(config, "a.ts")).toBe(false);
  });

  it("admits files with no lint command (a skip, never a spawn)", () => {
    const config = resolve({ profile: "standard", on_edit: { format: false, lint: true } });
    expect(isParallelLintEligible(config, "a.ts")).toBe(true);
  });
});

describe("Plan 33 WP-10: bounded post-edit batch", () => {
  /** Deferred runners: each parks until released, reporting concurrency. */
  function deferredRunners() {
    let active = 0;
    let maxActive = 0;
    const releases = new Map<number, () => void>();
    const started: string[] = [];
    const runOne = (file: string) => {
      started.push(file);
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<string>((resolve) => {
        releases.set(started.length - 1, () => {
          active -= 1;
          resolve(`done:${file}`);
        });
      });
    };
    return { runOne, releases, started, maxActive: () => maxActive };
  }

  it("overlaps independent files with at most four active", async () => {
    const runners = deferredRunners();
    const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
    const pending = runPostEditBatch(files, runners.runOne);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Four workers started; the fifth and sixth wait for a free slot.
    expect(runners.started).toHaveLength(MAX_CONCURRENT_LINTS);
    expect(runners.maxActive()).toBe(MAX_CONCURRENT_LINTS);
    for (let i = 0; i < 6; i++) {
      runners.releases.get(i)?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await expect(pending).resolves.toEqual(files.map((file) => `done:${file}`));
    expect(runners.maxActive()).toBe(MAX_CONCURRENT_LINTS);
  });

  it("returns input order when slow files finish last", async () => {
    const order: string[] = [];
    // Earlier files finish last: completion order is the reverse.
    const delays: Record<string, number> = { "f1.ts": 30, "f2.ts": 20, "f3.ts": 0 };
    const runOne = async (file: string) => {
      await new Promise((resolve) => setTimeout(resolve, delays[file] ?? 0));
      order.push(file);
      return file.toUpperCase();
    };
    const files = ["f1.ts", "f2.ts", "f3.ts"];
    await expect(runPostEditBatch(files, runOne)).resolves.toEqual(["F1.TS", "F2.TS", "F3.TS"]);
    expect(order).toEqual(["f3.ts", "f2.ts", "f1.ts"]);
  });

  it("lets siblings finish and rethrows the first rejection after", async () => {
    const finished: string[] = [];
    const runOne = async (file: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      finished.push(file);
      if (file === "bad.ts") {
        throw new Error("runner exploded");
      }
      return file;
    };
    await expect(runPostEditBatch(["a.ts", "bad.ts", "c.ts"], runOne)).rejects.toThrow(
      "runner exploded",
    );
    // No sibling was cancelled: every pipeline ran to completion.
    expect(finished.sort()).toEqual(["a.ts", "bad.ts", "c.ts"]);
  });

  it("collapses same-file aliases into one slot", async () => {
    const seen: string[] = [];
    const results = await runPostEditBatch(
      ["a.ts", "./a.ts", "sub/../a.ts"],
      async (file) => {
        seen.push(file);
        return file;
      },
      { directory: "/project" },
    );
    expect(seen).toEqual(["a.ts"]);
    expect(results).toEqual(["a.ts"]);
  });

  it("runs ineligible files sequentially after the parallel group", async () => {
    const events: string[] = [];
    const runOne = async (file: string) => {
      events.push(`start:${file}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push(`end:${file}`);
      return file;
    };
    const results = await runPostEditBatch(["p1.ts", "s1.ts", "p2.ts"], runOne, {
      isEligible: (file) => file.startsWith("p"),
    });
    expect(results).toEqual(["p1.ts", "s1.ts", "p2.ts"]);
    // The serial file never overlaps the parallel group.
    const serialStart = events.indexOf("start:s1.ts");
    expect(events.slice(0, serialStart)).toContain("end:p1.ts");
    expect(events.slice(0, serialStart)).toContain("end:p2.ts");
  });

  it("honors a custom limit", async () => {
    let active = 0;
    let maxActive = 0;
    const runOne = async (file: string) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return file;
    };
    await runPostEditBatch(["a.ts", "b.ts", "c.ts"], runOne, { limit: 2 });
    expect(maxActive).toBe(2);
  });

  it("resolves empty input without work", async () => {
    await expect(runPostEditBatch([], async () => "never")).resolves.toEqual([]);
  });
});
