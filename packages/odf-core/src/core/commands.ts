import { join } from "node:path";
import { z } from "zod";
import { invalidateGlobMatchers, splitCommand } from "./command-utils.js";
import { existingConfigPath, loadConfig } from "./config.js";
import type { GateReport } from "./gate.js";
import { type CompletionInspection, inspectCompletion, type PassCache } from "./harness.js";
import { isAbortedSignal, type RunCommand } from "./host.js";
import {
  BaselineCommandError,
  printBaseline,
  pruneBaseline,
  setProfileInFile,
  storeGateIgnores,
  writeBaseline,
} from "./installer.js";
import { createLintLimiter } from "./lint.js";
import type { Profile, ResolvedConfig } from "./types.js";

/**
 * Change the project profile by editing the config file on disk. The server
 * plugin reloads the in-memory config on the next tool call / gate run (see
 * `reloadConfigIfChanged` in index.ts), so the change does not require a
 * restart. Used by both the `/df-profile` TUI command and the
 * `dev_framework_set_profile` custom tool.
 */
export async function changeProfile(directory: string, profile: Profile): Promise<string> {
  // New file only when no config exists under any supported name; an
  // established deployment is edited in place, never shadowed.
  const configPath = existingConfigPath(directory) ?? join(directory, ".dev-framework.yml");
  await setProfileInFile(configPath, profile);
  return `opencode-dev-framework profile set to "${profile}". Change applies on the next tool call / gate run.`;
}

/**
 * Manual verification result. `verdict` reports the raw inspection outcome:
 * PASS only when the gate passes AND review (when required) is satisfied
 * AND the pre-flight record (when tasks are configured) exists.
 * Advisory profiles report raw FAIL here — the non-blocking behavior lives
 * in the idle policy (`evaluateCompletion`), not in this verdict.
 */
export interface VerifyResult {
  report: GateReport;
  inspection: CompletionInspection;
  verdict: "PASS" | "FAIL";
  summary: string;
}

/**
 * Live session cache + tracker callbacks for manual verify write-through.
 * Precondition (not encoded in `passCacheKey`): `passCache` and the tracker's
 * root `directory` and `sessionIgnores` must belong to the same project root
 * and ignore set passed to this `verifyGate` call (`sessionVerifyCache`
 * satisfies this when given the matching holder).
 */
export interface VerifySessionCache {
  passCache: PassCache;
  getTrackerFiles: () => string[];
  getTrackerGeneration: () => number;
}

/** Bind a live session state's pass cache and tracker for manual verify. */
export function sessionVerifyCache(state: {
  passCache: PassCache;
  tracker: { getChangedFiles(): string[]; getGeneration(): number };
}): VerifySessionCache {
  return {
    passCache: state.passCache,
    getTrackerFiles: () => state.tracker.getChangedFiles(),
    getTrackerGeneration: () => state.tracker.getGeneration(),
  };
}

/**
 * Run manual verification for a project: the same full completion contract
 * as the idle gate (gate commands plus review state), without any retry
 * policy. Gate commands ALWAYS run live — this function never replays a
 * cached pass, so `report` always describes this run's executed steps.
 * Without `sessionCache` it has no session-state side effects: it receives
 * only a read-only changed-file snapshot and has no handle on the tracker,
 * the block store, or session input. With `sessionCache` (plan 55) it touches
 * ONLY that pass cache: a stable, genuinely clean live pass is banked for the
 * automatic idle gate to reuse, while live failures/clears follow
 * `inspectCompletion`'s existing pass-cache rules. Git discovery is included
 * so a verify with an empty tracker still sees worktree changes. A failed
 * run may write each step's bounded output tail under
 * `.dev-framework/gate-output/<run>/` (best effort, filesystem only, never an
 * input to the verdict) so the summary names where the failure text is.
 *
 * When `config` is omitted the project config is loaded from disk.
 * `changedFiles` is normally the server's live tracker snapshot (empty for
 * TUI callers); Git-discovered files are unioned in either way. When
 * `signal` is set (e.g. the calling tool's cooperative-stop signal), it
 * threads into the inspection: a pre-aborted signal runs no gate command
 * and an abort mid-run resolves `cancelled` instead of a pass/fail
 * verdict.
 */
export async function verifyGate(
  run: RunCommand,
  directory: string,
  config?: ResolvedConfig,
  changedFiles: string[] = [],
  sessionIgnores: readonly string[] = [],
  signal?: AbortSignal,
  sessionCache?: VerifySessionCache,
): Promise<VerifyResult> {
  const cfg = config ?? loadConfig(directory);
  const passCacheBefore = sessionCache
    ? { key: sessionCache.passCache.key, summary: sessionCache.passCache.summary }
    : undefined;
  const inspection = await inspectCompletion({
    run,
    config: cfg,
    directory,
    trackerFiles: changedFiles,
    sessionIgnores,
    // Fresh limiter per manual verify (bounds its own lint burst). Write-only
    // cache wiring: explicit verify always inspects the live tree, never
    // replays `passCache`, but its clean pass may be reused by the idle gate.
    lintLimiter: createLintLimiter(),
    ...(sessionCache !== undefined
      ? {
          passCache: sessionCache.passCache,
          passCacheWriteOnly: true,
          getTrackerFiles: sessionCache.getTrackerFiles,
          getTrackerGeneration: sessionCache.getTrackerGeneration,
        }
      : {}),
    ...(signal !== undefined ? { signal } : {}),
  });
  if (
    sessionCache !== undefined &&
    passCacheBefore !== undefined &&
    (inspection.cancelled === true || isAbortedSignal(signal))
  ) {
    sessionCache.passCache.key = passCacheBefore.key;
    sessionCache.passCache.summary = passCacheBefore.summary;
  }
  const verdict: VerifyResult["verdict"] = inspection.ok ? "PASS" : "FAIL";
  const summary = `DEV_FRAMEWORK_VERDICT: ${verdict}\n${inspection.summary}`;
  return { report: inspection.report, inspection, verdict, summary };
}

/** Parsed `/df-ignore` arguments. `patterns` add to the session hotlist,
 * `remove` drops from it, `store` persists, `list` reports. Bare
 * invocation (everything empty) lists. */
export interface DfIgnoreArgs {
  patterns: string[];
  store: boolean;
  list: boolean;
  remove: string[];
}

const ignoreToolInputSchema = z
  .object({
    patterns: z.array(z.string()).default([]),
    store: z.boolean().default(false),
    list: z.boolean().default(false),
    remove: z.array(z.string()).default([]),
    directory: z.string().optional(),
  })
  .strict();

export type DfIgnoreToolInput = z.infer<typeof ignoreToolInputSchema>;

/**
 * Validate a direct `dev_framework_ignore` tool call. The hosts normally
 * enforce the advertised JSON Schema, but the execute seam accepts unknown
 * input and tests or other integrations can call it directly. Return a
 * readable error instead of letting a type assertion turn bad input into an
 * uncaught TypeError. Defaults are normalized here for both adapters.
 */
export function parseIgnoreToolInput(
  input: unknown,
): { ok: true; args: DfIgnoreToolInput } | { ok: false; error: string } {
  const result = ignoreToolInputSchema.safeParse(input);
  if (result.success) return { ok: true, args: result.data };
  const issues = result.error.issues
    .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("\n");
  return { ok: false, error: `Invalid dev_framework_ignore input:\n${issues}` };
}

/**
 * Parse `/df-ignore` raw input (the DSH slash form). Flags anywhere:
 * `-s|--store`, `-l|--list`, `-r|--remove` (following non-flag tokens are
 * removals), `--` ends flag parsing. Quote-aware via `splitCommand`, so
 * patterns with spaces quote (`"my dir/**"`). Throws a readable error on
 * unknown flags instead of silently ignoring them.
 */
export function parseIgnoreArgs(rawInput: string): DfIgnoreArgs {
  const args: DfIgnoreArgs = { patterns: [], store: false, list: false, remove: [] };
  let toRemove = false;
  let flagsOpen = true;
  for (const token of splitCommand(rawInput)) {
    if (flagsOpen && !toRemove && (token === "-s" || token === "--store")) {
      args.store = true;
      continue;
    }
    if (flagsOpen && !toRemove && (token === "-l" || token === "--list")) {
      args.list = true;
      continue;
    }
    if (flagsOpen && (token === "-r" || token === "--remove")) {
      toRemove = true;
      continue;
    }
    if (flagsOpen && token === "--") {
      flagsOpen = false;
      continue;
    }
    if (flagsOpen && !toRemove && token.startsWith("-") && token !== "-") {
      throw new Error(
        `Unknown /df-ignore flag "${token}". Flags: -s|--store, -l|--list, -r|--remove, -- to end flag parsing.`,
      );
    }
    (toRemove ? args.remove : args.patterns).push(token);
  }
  return args;
}

export interface DfIgnoreResult {
  message: string;
  added: string[];
  alreadyPresent: string[];
  removed: string[];
  notFound: string[];
  stored: string[];
  sessionIgnores: string[];
  configIgnores: string[];
}

/**
 * Run the `/df-ignore` hotlist command: session add/remove in place (the
 * caller's live array, so existing references keep working), optional `-s`
 * persistence to the config file, `-l`/bare listing of both sources.
 * Storing writes the file but does not reload it — the caller refreshes
 * its in-memory config the way `/df-profile` does.
 *
 * The session array is the cache key for the shared glob-matcher cache
 * (see `compileGlobMatchers`), so every invocation that actually adds or
 * removes at least one pattern invalidates that array's cached compilation.
 * No-op invocations leave the cache untouched.
 */
export async function dfIgnore(
  directory: string,
  sessionIgnores: string[],
  config: ResolvedConfig,
  args: DfIgnoreArgs,
): Promise<DfIgnoreResult> {
  const added: string[] = [];
  const alreadyPresent: string[] = [];
  const removed: string[] = [];
  const notFound: string[] = [];
  let stored: string[] = [];

  for (const pattern of args.remove) {
    const index = sessionIgnores.indexOf(pattern);
    if (index !== -1) {
      sessionIgnores.splice(index, 1);
      removed.push(pattern);
    } else {
      notFound.push(pattern);
    }
  }
  for (const pattern of args.patterns) {
    if (sessionIgnores.includes(pattern)) {
      alreadyPresent.push(pattern);
    } else {
      sessionIgnores.push(pattern);
      added.push(pattern);
    }
  }
  // The session array keys the shared glob-matcher cache by identity, so a
  // mutation that changed its contents must drop the stale compilation.
  // No-op invocations (only already-present / not-found) keep the cache.
  if (added.length > 0 || removed.length > 0) {
    invalidateGlobMatchers(sessionIgnores);
  }
  const lines: string[] = [];
  if (added.length > 0) {
    lines.push(`Ignored for this session: ${added.join(", ")}.`);
  }
  if (alreadyPresent.length > 0) {
    lines.push(`Already ignored this session: ${alreadyPresent.join(", ")}.`);
  }
  if (removed.length > 0) {
    lines.push(`Removed from session ignores: ${removed.join(", ")}.`);
  }
  if (notFound.length > 0) {
    lines.push(`Not in session ignores: ${notFound.join(", ")}.`);
  }
  if (args.store) {
    const toStore = args.patterns.length > 0 ? args.patterns : [...sessionIgnores];
    if (toStore.length > 0) {
      const configPath = existingConfigPath(directory) ?? join(directory, ".dev-framework.yml");
      stored = await storeGateIgnores(configPath, toStore);
    } else {
      lines.push(`Nothing to store.`);
    }
  }

  // Post-store snapshot: `stored` holds exactly what the file gained, so
  // the list line reflects the disk state the adapters reload right after.
  const configIgnores = [...config.gate.ignore, ...stored];
  if (args.store && stored.length > 0) {
    lines.push(`Stored permanently (gate.ignore): ${stored.join(", ")}.`);
  } else if (args.store && lines[lines.length - 1] !== `Nothing to store.`) {
    lines.push(`Nothing new to store — already in gate.ignore.`);
  }
  if (args.list || lines.length === 0) {
    const session = sessionIgnores.length > 0 ? sessionIgnores.join(", ") : "(none)";
    const storedList = configIgnores.length > 0 ? configIgnores.join(", ") : "(none)";
    lines.push(`Session ignores: ${session}. Config gate.ignore: ${storedList}.`);
  } else if (!args.store) {
    lines.push(`Session-scoped only; re-run with -s to store permanently.`);
  }
  return {
    message: lines.join(" "),
    added,
    alreadyPresent,
    removed,
    notFound,
    stored,
    sessionIgnores: [...sessionIgnores],
    configIgnores,
  };
}

export interface DfInitArgs {
  refresh: boolean;
}

/**
 * Shared `/df-init-*` argument parser (all harnesses pass their own
 * argument shape). Bare wires when unwired and reports when already
 * wired; `--refresh` re-detects and rewrites the check/producer lines
 * of a wired block in place. Quote-aware via `splitCommand`, same as
 * `parseBaselineArgs`. The bare command name is tolerated (some hosts
 * include it in the raw input); anything else throws a readable error.
 */
export function parseInitArgs(rawInput: string, commandName: string): DfInitArgs {
  const tokens = splitCommand(rawInput);
  if (tokens[0] === commandName) tokens.shift();
  const args: DfInitArgs = { refresh: false };
  for (const token of tokens) {
    if (token === "--refresh") {
      args.refresh = true;
    } else {
      throw new Error(
        `Unexpected /${commandName} argument "${token}". Usage: /${commandName} [--refresh]`,
      );
    }
  }
  return args;
}

export type BaselineAction = "print" | "write" | "prune";

/**
 * Parse `/df-baseline` raw input (shared by all harnesses — each passes
 * its own argument shape). Bare (or the bare command name) prints the
 * command name — some hosts include it in the raw input) prints the
 * proposed entries; `--write` merges them into the baseline file;
 * `--prune` removes stale entries. Quote-aware via `splitCommand`, same
 * as `parseIgnoreArgs`. Refuses `--write --prune` together and throws a
 * readable error on anything else.
 */
export function parseBaselineArgs(rawInput: string): BaselineAction {
  const tokens = splitCommand(rawInput);
  if (tokens[0] === "df-baseline") tokens.shift();
  let action: BaselineAction = "print";
  for (const token of tokens) {
    if (token === "--write" || token === "--prune") {
      if (action !== "print") {
        throw new Error("Cannot use both --write and --prune");
      }
      action = token === "--write" ? "write" : "prune";
    } else {
      throw new Error(
        `Unexpected /df-baseline argument "${token}". Usage: /df-baseline [--write|--prune]`,
      );
    }
  }
  return action;
}

export interface BaselineCommandResult {
  text: string;
  isError: boolean;
}

/**
 * Shared `/df-baseline` execution (and `bin/df baseline`): parse-level
 * dispatch over the installer primitives with byte-identical messages to
 * the shell command. `BaselineCommandError` (corrupt file, clean tree on
 * write) becomes an error result; anything else rethrows. No config
 * reload needed: the baseline file is read from disk on every
 * evaluation, so writes take effect immediately. The abort signal is
 * optional — threaded to the gate run when the host provides one.
 */
export async function runBaselineCommand(args: {
  directory: string;
  run: RunCommand;
  action: BaselineAction;
  signal?: AbortSignal;
}): Promise<BaselineCommandResult> {
  try {
    if (args.action === "write") {
      const written = await writeBaseline(args.directory, args.run, args.signal);
      return {
        text: `Wrote ${written.path}: ${written.added} new, ${written.kept} kept`,
        isError: false,
      };
    }
    if (args.action === "prune") {
      const result = await pruneBaseline(args.directory, args.run, args.signal);
      const lines = result.pruned.map((signature) => `Pruned stale entry: ${signature}`);
      lines.push(
        result.removed === 0
          ? "Nothing to prune"
          : `Pruned ${result.removed}, ${result.remaining} remaining`,
      );
      return { text: lines.join("\n"), isError: false };
    }
    return { text: await printBaseline(args.directory, args.run, args.signal), isError: false };
  } catch (error) {
    if (error instanceof BaselineCommandError) return { text: error.message, isError: true };
    throw error;
  }
}
