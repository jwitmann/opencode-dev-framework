/**
 * Per-edit lint: resolve the linter command for a changed file and run it
 * through an injectable command runner. Pure orchestration — the hook flows
 * live in `src/core/run-hooks.ts`, driven by thin registration in the
 * `src/adapters/*` wirings (OpenCode `execute.after`, DSH post-execute,
 * Pi same-turn `tool_result`).
 */

import { existsSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, relative } from "node:path";
import {
  compileGlobMatchers,
  normalizeCommandMap,
  splitCommand,
  toAbsolutePath,
} from "./command-utils.js";
import type { CommandResult, RunCommand } from "./host.js";
import type { ResolvedConfig } from "./types.js";

/** Fallback per-lint timeout (seconds) when the config sets none. */
export const DEFAULT_LINT_TIMEOUT_SECONDS = 60;

/**
 * Fallback per-format timeout (seconds). Same value as the lint default —
 * a separate name so each concern can be tuned (and audited) independently.
 */
export const DEFAULT_FORMAT_TIMEOUT_SECONDS = 60;

/** Cap on concurrent linter subprocesses; per-edit and gate lints share one limiter per session. */
export const MAX_CONCURRENT_LINTS = 4;

/**
 * Map items through an async function with at most `limit` in flight.
 * Output order matches input order regardless of completion order.
 * Shared by gate lint fan-out and post-edit batch scheduling (plan 33
 * WP-10/WP-11): one bounded mapper, never a second implementation.
 */
export async function mapBounded<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  // NOTE (plan 33 WP-10/11): `fn` must not throw. A rejecting worker ends
  // the Promise.all while siblings are still in flight — they complete
  // unobserved. Every current caller either catches internally (freshness
  // stats, fingerprints) or funnels through the never-rejecting
  // runCommand (gate lint fan-out) or runGuarded (post-edit batch).
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) {
        return;
      }
      results[index] = await fn(items[index] as T, index);
    }
  });
  await Promise.all(workers);
  return results;
}

/** FIFO semaphore bounding concurrent linter subprocesses, shared per session. */
export interface LintLimiter {
  run<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * Create a FIFO semaphore bounding concurrent linter subprocesses. Queued
 * callers wait their turn — lint output is delayed under burst load, never
 * dropped. Release is in `finally`, so a throwing linter cannot wedge the
 * limiter. Non-positive limits clamp to 1 (serial) instead of deadlocking.
 */
export function createLintLimiter(limit: number = MAX_CONCURRENT_LINTS): LintLimiter {
  const capacity = Math.max(1, Math.floor(limit));
  let active = 0;
  const queue: Array<() => void> = [];
  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (active >= capacity) {
        await new Promise<void>((resolve) => {
          queue.push(resolve);
        });
      }
      active += 1;
      try {
        return await fn();
      } finally {
        active -= 1;
        const next = queue.shift();
        if (next !== undefined) {
          next();
        }
      }
    },
  };
}

export interface LintOutcome {
  /** True when no linter ran (file excluded or no command configured). */
  skipped: boolean;
  /** Why the file was skipped, when it was. */
  reason?: string;
  filePath: string;
  /** The argv that was executed, when a linter ran. */
  command?: string[];
  result?: CommandResult;
}

/**
 * Match a file path against the config `exclude` globs. Returns the matching
 * pattern, or undefined. Patterns without a slash also match basenames at
 * any depth, mirroring protected-path semantics. Matchers are compiled once
 * per config via the shared `compileGlobMatchers` cache.
 */
export function matchExclude(
  config: ResolvedConfig,
  filePath: string,
  directory?: string,
): string | undefined {
  let candidate = filePath;
  if (directory !== undefined && isAbsolute(filePath)) {
    candidate = relative(directory, filePath);
  }
  candidate = candidate.replace(/^\.\//, "");
  const name = basename(candidate);

  for (const { pattern, match } of compileGlobMatchers(config.exclude)) {
    if (match(candidate)) {
      return pattern;
    }
    if (!pattern.includes("/") && match(name)) {
      return pattern;
    }
  }
  return undefined;
}

/**
 * The raw lint template for a file: the per-extension override wins over
 * the default (same selection as `resolveLintCommand`, before token
 * substitution). Undefined when no lint command is configured at all.
 */
function lintTemplateFor(config: ResolvedConfig, filePath: string): string | undefined {
  const { default: defaultCommand, byExtension } = normalizeCommandMap(config.commands.lint);
  return byExtension[extname(filePath)] ?? defaultCommand;
}

/**
 * Resolve the lint command for a file: the per-extension override wins over
 * the default command. The `{file}` token is replaced with the file path and
 * `{dir}` with the file's directory (package context for tools like
 * golangci-lint, which cannot typecheck a lone file); commands with neither
 * token run as-is. Returns undefined when no lint command is configured
 * at all.
 */
export function resolveLintCommand(config: ResolvedConfig, filePath: string): string[] | undefined {
  const template = lintTemplateFor(config, filePath);
  if (template === undefined) {
    return undefined;
  }
  const dir = dirname(filePath);
  return splitCommand(template).map((token) =>
    token.replaceAll("{file}", filePath).replaceAll("{dir}", dir),
  );
}

export function resolvePreCommitCommand(filePath: string): string[] {
  return ["pre-commit", "run", "--files", filePath];
}

/**
 * Check whether the `pre-commit` binary is available in the project.
 */
export async function detectPreCommitAvailability(
  run: RunCommand,
  directory?: string,
): Promise<boolean> {
  const result = await run(["pre-commit", "--version"], { cwd: directory, timeout: 10 });
  return result.exitCode === 0;
}

/**
 * Lint a single file. Excluded files and file types without a configured
 * linter are skipped; everything else runs through the injected runner.
 * Files that no longer exist (deleted mid-session but still tracked) are
 * skipped with reason "file no longer exists" — never failed. Relative
 * `filePath` values resolve against `options.cwd`; both production callers
 * always set it.
 */
export async function lintFile(
  run: RunCommand,
  config: ResolvedConfig,
  filePath: string,
  options?: {
    cwd?: string;
    timeout?: number;
    precommitAvailable?: boolean;
    /** AbortSignal threaded to the linter subprocess (plan 33 WP-13). */
    signal?: AbortSignal;
  },
): Promise<LintOutcome> {
  const excluded = matchExclude(config, filePath, options?.cwd);
  if (excluded !== undefined) {
    return { skipped: true, reason: `excluded by "${excluded}"`, filePath };
  }

  const usePreCommit = config.precommit === "auto" && options?.precommitAvailable === true;
  const command = usePreCommit
    ? resolvePreCommitCommand(filePath)
    : resolveLintCommand(config, filePath);

  if (command === undefined) {
    return { skipped: true, reason: "no lint command configured for this file type", filePath };
  }

  // Ghost entries: the tracker holds every file touched this session and
  // only clears on pass, so files deleted mid-session are still listed.
  // There is nothing to lint in a file that isn't there — skip, never fail.
  // (A file deleted between this probe and the linter spawn is excused by
  // the re-probe below.)
  const absolute = toAbsolutePath(filePath, options?.cwd);
  if (!existsSync(absolute)) {
    return { skipped: true, reason: "file no longer exists", filePath };
  }

  const result = await run(command, {
    cwd: options?.cwd,
    timeout: options?.timeout ?? DEFAULT_LINT_TIMEOUT_SECONDS,
    signal: options?.signal,
  });
  if (result.timedOut || result.exitCode !== 0) {
    // TOCTOU safety net: the file may have vanished between the probe
    // above and the linter spawn. A missing file can never be at fault,
    // so re-probe before blaming it — skip rather than fail on a ghost.
    if (!existsSync(absolute)) {
      return { skipped: true, reason: "file no longer exists", filePath };
    }
  }
  return { skipped: false, filePath, command, result };
}

/** True when a lint outcome represents a failure (non-zero exit or timeout). */
export function isLintFailure(outcome: LintOutcome): boolean {
  if (outcome.skipped || outcome.result === undefined) {
    return false;
  }
  return outcome.result.timedOut || outcome.result.exitCode !== 0;
}

/** One-line summary of a lint outcome for logging. */
export function summarizeLint(outcome: LintOutcome): string {
  if (outcome.skipped) {
    return `lint skipped for ${outcome.filePath}: ${outcome.reason ?? "unknown reason"}`;
  }
  const result = outcome.result;
  if (result === undefined) {
    return `lint produced no result for ${outcome.filePath}`;
  }
  if (result.timedOut) {
    return `lint timed out for ${outcome.filePath}`;
  }
  if (result.exitCode !== 0) {
    return `lint failed for ${outcome.filePath} (exit ${result.exitCode})`;
  }
  return `lint passed for ${outcome.filePath}`;
}

export interface FormatOutcome {
  /** True when no formatter ran (file excluded or no command configured). */
  skipped: boolean;
  /** Why the file was skipped, when it was. */
  reason?: string;
  filePath: string;
  /** The argv that was executed, when a formatter ran. */
  command?: string[];
  result?: CommandResult;
}

/**
 * Resolve the format command for a file: the per-extension override wins over
 * the default command. The `{file}` token is replaced with the file path and
 * `{dir}` with the file's directory (same package-context rationale as lint —
 * some formatters resolve config per directory); commands with neither token
 * run as-is. Returns undefined when no format command is configured at all.
 */
export function resolveFormatCommand(
  config: ResolvedConfig,
  filePath: string,
): string[] | undefined {
  const { default: defaultCommand, byExtension } = normalizeCommandMap(config.commands.format);
  const template = byExtension[extname(filePath)] ?? defaultCommand;
  if (template === undefined) {
    return undefined;
  }
  const dir = dirname(filePath);
  return splitCommand(template).map((token) =>
    token.replaceAll("{file}", filePath).replaceAll("{dir}", dir),
  );
}

/**
 * Format a single file. Excluded files and file types without a configured
 * formatter are skipped; everything else runs through the injected runner.
 * Files that no longer exist (deleted mid-session but still tracked) are
 * skipped with reason "file no longer exists" — never failed. Relative
 * `filePath` values resolve against `options.cwd`; pass `cwd` at call
 * sites. Called by the DSH (post-execute) and Pi (`tool_result`) adapters;
 * the OpenCode adapter intentionally never calls `formatFile` (see plan 25).
 */
export async function formatFile(
  run: RunCommand,
  config: ResolvedConfig,
  filePath: string,
  options?: {
    cwd?: string;
    timeout?: number;
    /** AbortSignal threaded to the formatter subprocess (plan 33 WP-13). */
    signal?: AbortSignal;
  },
): Promise<FormatOutcome> {
  const excluded = matchExclude(config, filePath, options?.cwd);
  if (excluded !== undefined) {
    return { skipped: true, reason: `excluded by "${excluded}"`, filePath };
  }

  const command = resolveFormatCommand(config, filePath);

  if (command === undefined) {
    return { skipped: true, reason: "no format command configured for this file type", filePath };
  }

  // Ghost entries: the tracker holds every file touched this session and
  // only clears on pass, so files deleted mid-session are still listed.
  // There is nothing to format in a file that isn't there — skip, never fail.
  // (A file deleted between this probe and the formatter spawn is excused by
  // the re-probe below.)
  const absolute = toAbsolutePath(filePath, options?.cwd);
  if (!existsSync(absolute)) {
    return { skipped: true, reason: "file no longer exists", filePath };
  }

  const result = await run(command, {
    cwd: options?.cwd,
    timeout: options?.timeout ?? DEFAULT_FORMAT_TIMEOUT_SECONDS,
    signal: options?.signal,
  });
  if (result.timedOut || result.exitCode !== 0) {
    // TOCTOU safety net: the file may have vanished between the probe
    // above and the formatter spawn. A missing file can never be at fault,
    // so re-probe before blaming it — skip rather than fail on a ghost.
    if (!existsSync(absolute)) {
      return { skipped: true, reason: "file no longer exists", filePath };
    }
  }
  return { skipped: false, filePath, command, result };
}

/** True when a format outcome represents a failure (non-zero exit or timeout). */
export function isFormatFailure(outcome: FormatOutcome): boolean {
  if (outcome.skipped || outcome.result === undefined) {
    return false;
  }
  return outcome.result.timedOut || outcome.result.exitCode !== 0;
}

/** One-line summary of a format outcome for logging. */
export function summarizeFormat(outcome: FormatOutcome): string {
  if (outcome.skipped) {
    return `format skipped for ${outcome.filePath}: ${outcome.reason ?? "unknown reason"}`;
  }
  const result = outcome.result;
  if (result === undefined) {
    return `format produced no result for ${outcome.filePath}`;
  }
  if (result.timedOut) {
    return `format timed out for ${outcome.filePath}`;
  }
  if (result.exitCode !== 0) {
    return `format failed for ${outcome.filePath} (exit ${result.exitCode})`;
  }
  return `format passed for ${outcome.filePath}`;
}

/** Cap for the linter-output body in one feedback line (the `lint failed for…` header adds a little more). */
export const MAX_LINT_FEEDBACK_CHARS = 4000;

/** Maximum fault lines in one block decision; the tail names the rest. */
export const MAX_LINT_BLOCK_LINES = 5;

/** Suffix marking truncated feedback; the char cap is exact by construction. */
export const TRUNCATED_SUFFIX = "… (truncated)";

/**
 * Model-fault lint failures for a same-turn block decision. A finding
 * blames the edit, so the model sees it as a failed tool call and fixes
 * it in the same turn. A finding means: nonzero exit, no timeout, not
 * the 127 command-not-found convention, and the linter actually printed
 * something. Everything else (timeouts, spawn failures, missing binaries,
 * silent crashes and silent nonzero exits) is infra the model cannot fix
 * by editing: log it and keep gate tracking, never wedge the edit. Pure
 * for testability. Shared by the DSH (post-execute block) and Pi
 * (same-turn `tool_result`) adapters; previously a per-adapter twin in
 * each.
 */
export function lintBlockLines(outcomes: LintOutcome[]): string[] {
  const faults: Array<{ filePath: string; line: string }> = [];
  for (const outcome of outcomes) {
    if (outcome.skipped || outcome.result === undefined) {
      continue;
    }
    if (outcome.result.timedOut || outcome.result.exitCode === 0) {
      continue;
    }
    // Exit 127 is the command-not-found convention (shells and the
    // adapter's own spawn transport both use it): the linter never ran.
    if (outcome.result.exitCode === 127) {
      continue;
    }
    const output = [outcome.result.stdout, outcome.result.stderr]
      .map((part) => part.trim())
      .filter((part) => part !== "")
      .join("\n");
    // A nonzero exit with no output anywhere is infra noise, not evidence:
    // a linter with real findings prints them. The gate re-runs the same
    // command and surfaces whatever it says.
    if (output === "") {
      continue;
    }
    const capped =
      output.length > MAX_LINT_FEEDBACK_CHARS
        ? `${output.slice(0, MAX_LINT_FEEDBACK_CHARS - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`
        : output;
    faults.push({
      filePath: outcome.filePath,
      line: `lint failed for ${outcome.filePath} (exit ${outcome.result.exitCode}):\n${capped}`,
    });
  }
  if (faults.length <= MAX_LINT_BLOCK_LINES) {
    return faults.map((fault) => fault.line);
  }
  // Name the omitted files instead of asserting gate coverage: under the
  // default `standard` profile the gate does not re-lint, so the tail is
  // the only place the model learns which files still need attention.
  const shown = faults.slice(0, MAX_LINT_BLOCK_LINES);
  const omitted = faults.slice(MAX_LINT_BLOCK_LINES).map((fault) => fault.filePath);
  return [
    ...shown.map((fault) => fault.line),
    `(findings omitted for ${omitted.length} more files: ${omitted.join(", ")})`,
  ];
}

/**
 * Whether one file's post-edit pipeline may run concurrently with other
 * files' (plan 33 WP-10, first slice). Eligible means proven independent:
 * lint runs, no formatter is configured to rewrite the file first, the
 * lint template is a standalone `{file}` token (file-scoped argv, never
 * a `{dir}` or project-wide shape), and the file does not go through
 * pre-commit fan-out. Everything else — project-wide commands, `{dir}`
 * commands, formatter-bearing files, pre-commit runs — stays sequential.
 * A file with no lint command at all is trivially safe (its pipeline is
 * a skip, never a spawn).
 */
export function isParallelLintEligible(
  config: ResolvedConfig,
  filePath: string,
  options?: {
    precommitAvailable?: boolean;
  },
): boolean {
  if (config.on_edit.lint !== true) {
    return false;
  }
  // Pre-commit fan-out stays sequential: one shared probe feeds one hook
  // runner per file, in input order.
  if (config.precommit === "auto" && options?.precommitAvailable === true) {
    return false;
  }
  // Format-then-lint stays sequential per file: a formatter that rewrites
  // must run before the linter reads, so the pair is one ordered unit.
  if (config.on_edit.format === true && resolveFormatCommand(config, filePath) !== undefined) {
    return false;
  }
  const template = lintTemplateFor(config, filePath);
  if (template === undefined) {
    return true;
  }
  const tokens = splitCommand(template);
  // Standalone `{file}` scoping only: an embedded token is not proof of
  // file independence, and directory/project-wide shapes stay serial.
  if (!tokens.includes("{file}")) {
    return false;
  }
  if (tokens.some((token) => token.includes("{dir}") || token.includes("{files}"))) {
    return false;
  }
  // A literal pre-commit invocation is fan-out, not a file-scoped lint.
  if (tokens[0] === "pre-commit") {
    return false;
  }
  return true;
}

export interface PostEditBatchOptions {
  /**
   * Project directory for identity normalization. Aliases of one file
   * (`a.ts` vs `./a.ts` vs absolute) share one slot: identity is the
   * lexically normalized absolute path, the same rule the final-content
   * drain keys on, so one file can never occupy duplicate slots.
   */
  directory?: string;
  /** Identity override (e.g. a drain's bound `normalize`). Defaults to lexical normalization. */
  keyOf?: (filePath: string) => string;
  /** Per-file eligibility override. Defaults to `isParallelLintEligible`. */
  isEligible?: (filePath: string) => boolean;
  /** Concurrency bound for the parallel group. Defaults to `MAX_CONCURRENT_LINTS`. */
  limit?: number;
}

/**
 * Run one post-edit pipeline per file, batching the proven-independent
 * ones through the shared bounded mapper while the rest stay sequential
 * (plan 33 WP-10). Results return in input order regardless of completion
 * order; same-file aliases collapse to one run (first spelling wins).
 * Limiter acquisition stays inside `runOne` — the scheduler never holds
 * a limiter slot itself, so a slot is taken only when a command actually
 * runs. Every file settles before any error propagates: one rejection
 * neither cancels its siblings (they run to completion) nor hides their
 * side effects (their logging already landed); the first error then
 * rethrows for the caller's fail-open path.
 */
export async function runPostEditBatch<T>(
  files: string[],
  runOne: (filePath: string) => Promise<T>,
  options?: PostEditBatchOptions,
): Promise<T[]> {
  const keyOf =
    options?.keyOf ?? ((filePath: string) => toAbsolutePath(filePath, options?.directory));
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const file of files) {
    const key = keyOf(file);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(file);
    }
  }
  const isEligible = options?.isEligible ?? (() => true);
  const parallel: number[] = [];
  const serial: number[] = [];
  unique.forEach((file, index) => {
    (isEligible(file) ? parallel : serial).push(index);
  });
  const results = new Array<T>(unique.length);
  const errors: unknown[] = [];
  const runGuarded = async (index: number): Promise<void> => {
    try {
      results[index] = await runOne(unique[index] as string);
    } catch (error) {
      errors.push(error);
    }
  };
  // The parallel group first (the long pole starts early), bounded by the
  // shared mapper; the serial remainder follows in input order.
  const limit = options?.limit ?? MAX_CONCURRENT_LINTS;
  await mapBounded(parallel, limit, runGuarded);
  for (const index of serial) {
    await runGuarded(index);
  }
  if (errors.length > 0) {
    throw errors[0];
  }
  return results;
}
