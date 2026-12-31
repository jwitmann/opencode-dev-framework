/**
 * Completion gate: run typecheck / test / lint-changed commands when the
 * session goes idle, plus the changed-file tracking that feeds it.
 *
 * The gate runs from two call sites:
 * - `experimental.idle` hook: same-execution synthetic continuation on
 *   failure, up to `gate.max_blocks`.
 * - `session.execution.succeeded` event net: fallback continuation for the
 *   boundaries the hook skips.
 */

import { existsSync } from "node:fs";
import { armedAttributionEntries, selectAttributionEntries } from "./attribution-selection.js";
import { normalizeProjectPath, splitCommand, toAbsolutePath } from "./command-utils.js";
import type { CommandResult, RunCommand } from "./host.js";
import { isAbortedSignal } from "./host.js";
import { type LintLimiter, lintFile, MAX_CONCURRENT_LINTS, mapBounded } from "./lint.js";
import type { AttributionConfig, ResolvedConfig } from "./types.js";

/** Fallback per-command timeout (seconds) when `gate.timeout` is unset. */
export const DEFAULT_GATE_TIMEOUT_SECONDS = 300;

/** Gate step name for the finding-attribution scanner check (plan 41): the
 * producer (gate.ts) and the trigger (harness.ts) share this const so a
 * rename cannot silently disarm attribution. */
export const ATTRIBUTION_STEP_NAME = "attribution";

/**
 * Per-entry attribution step name (plan 49 slice 3): a lone armed
 * entry keeps the bare plan-41 name (byte-identical single-block
 * behavior); with several armed entries each step is namespaced by
 * entry identity so failures attribute to their block.
 */
export function attributionStepName(
  entry: AttributionConfig,
  armedCount: number,
  armedIndex: number,
): string {
  if (armedCount <= 1) return ATTRIBUTION_STEP_NAME;
  return `${ATTRIBUTION_STEP_NAME}:${entry.name ?? entry.scope ?? `#${armedIndex}`}`;
}

/** True when a step name is an attribution step (bare or namespaced). */
export function isAttributionStepName(name: string): boolean {
  return name === ATTRIBUTION_STEP_NAME || name.startsWith(`${ATTRIBUTION_STEP_NAME}:`);
}

/** Tracks files edited during a session so the gate can scope work. */
export interface ChangedFileTracker {
  /**
   * Record a file. Returns false (recording nothing) when an absolute path
   * resolves outside `directory`: the gate is project-scoped, and tracking
   * an out-of-tree file would demand the review name a `../` path no
   * artifact can cover. Host filesystem watchers report whatever changed
   * on disk (including sibling repos' `.git/` metadata), so this is the
   * choke point that keeps the changed set in-tree for every adapter.
   * Also returns false (without bumping generation) for a normalized path
   * that starts with an unexpanded shell variable (`$VAR`, `${VAR}`,
   * `$1`, `$$`, `$?`): `extractRedirectTargets` does not expand shell
   * variables, so recording its `$T/...` output as a literal relative
   * filename leaves phantom changed paths no real edit or review can clear.
   */
  add: (filePath: string, directory?: string) => boolean;
  /** True when the (normalized) path is already tracked. */
  has: (filePath: string, directory?: string) => boolean;
  getChangedFiles: () => string[];
  /** Monotonic mutation generation; increments on every accepted add and clear. */
  getGeneration: () => number;
  clearChangedFiles: () => void;
  /**
   * Remove exactly the evaluated snapshot (per-session verdicts on a
   * shared per-directory tracker). Other sessions' not-yet-evaluated
   * files survive; `clearChangedFiles` stays for whole-tree resets.
   * Bumps the generation when anything was removed.
   */
  removeFiles: (files: string[], directory?: string) => void;
}

/** True when a normalized candidate escapes the project directory. */
function escapesDirectory(candidate: string): boolean {
  return candidate === ".." || candidate.startsWith("../");
}

/** Leading unexpanded shell variable operand (`$T/x`, `${T}.log`, `$1/x`, `$$`). */
const LEADING_SHELL_VARIABLE_RE = /^\$(?:\{[^}]+\}|[A-Za-z_][A-Za-z0-9_]*|[0-9]+|\?|\$|!)/;

function hasLeadingShellVariable(filePath: string): boolean {
  return LEADING_SHELL_VARIABLE_RE.test(filePath.trim());
}

function normalizeTrackedPath(filePath: string, directory?: string): string {
  return normalizeProjectPath(filePath, directory);
}

/**
 * Create a changed-file tracker. Paths are deduplicated and stored relative
 * to the project directory when one is provided.
 */
export function createChangedFileTracker(): ChangedFileTracker {
  const files = new Set<string>();
  let generation = 0;
  return {
    add(filePath, directory) {
      const candidate = normalizeTrackedPath(filePath, directory);
      if (escapesDirectory(candidate) || hasLeadingShellVariable(candidate)) {
        return false;
      }
      files.add(candidate);
      generation += 1;
      return true;
    },
    has(filePath, directory) {
      return files.has(normalizeTrackedPath(filePath, directory));
    },
    getChangedFiles() {
      return [...files];
    },
    getGeneration() {
      return generation;
    },
    removeFiles(filesToRemove, directory) {
      let removed = false;
      for (const file of filesToRemove) {
        if (files.delete(normalizeTrackedPath(file, directory))) {
          removed = true;
        }
      }
      if (removed) {
        generation += 1;
      }
    },
    clearChangedFiles() {
      files.clear();
      generation += 1;
    },
  };
}

export interface GateStep {
  /** `typecheck`, `test`, `attribution`, `attribution:<entry>` (multi-entry), `lint:<file>`, or `acceptance:<name>`. */
  name: string;
  command?: string[];
  skipped: boolean;
  reason?: string;
  /**
   * Display annotation appended to the outcome phrase (plan 49
   * slice 6): a scoped attribution block whose scope owns no changed
   * file carries `out-of-scope (no changed files in scope)`, so the
   * phrase reads `passed — out-of-scope (…)` or
   * `failed (exit N) — out-of-scope (…)` — never a bare outcome that
   * implies full coverage. Never a verdict input — failure
   * accounting reads `skipped`/`result` only.
   */
  note?: string;
  /**
   * Project-relative path of the captured output tail (plan 51), set
   * only for failed non-attribution steps whose output was written.
   * The block names it so an agent reads the real failure instead of
   * re-running to rediscover it.
   */
  outputPath?: string;
  result?: CommandResult;
}

export interface GateReport {
  /** False when the gate did not run (unchanged project, nothing configured). */
  ran: boolean;
  reason?: string;
  steps: GateStep[];
  /** True when every executed step passed (vacuously true when nothing ran). */
  ok: boolean;
  failedSteps: GateStep[];
  /**
   * True when the gate was cancelled via `signal` (plan 33 WP-13).
   * Cancellation is not failure: consumers must check this before `ok`.
   * A cancelled report never populates the pass cache and never advances
   * block accounting — it records only that no verdict was reached.
   */
  cancelled?: boolean;
  /**
   * Per-block attribution rows (plan 49 slice 6): entry, scope,
   * step verdict or skipped-as-out-of-scope, owned-file count —
   * recorded for `/df-status` (the harness fold overwrites them with
   * attribution-aware verdicts when the fold runs). Absent when no
   * entry is armed.
   */
  attributionRows?: string[];
}

function isFailure(result: CommandResult): boolean {
  return result.timedOut || result.exitCode !== 0;
}

/**
 * True when any of a step's substituted inputs vanished mid-run: the failure
 * may blame a ghost rather than the tree. Callers convert such failures to
 * skips — the next idle re-evaluates with the ghost filtered out, so a
 * genuine failure is only ever deferred by one idle, never masked. Steps
 * whose commands name no files cannot race this way.
 */
function ghostRace(files: string[], cwd?: string): boolean {
  return files.some((file) => !existsSync(toAbsolutePath(file, cwd)));
}

/**
 * Substitute the `{files}` token with the changed-file list. A token that is
 * exactly `{files}` expands to multiple argv entries (the commands run
 * without a shell); an embedded token is replaced inline.
 */
export function substituteFiles(template: string, files: string[]): string[] {
  // Fast path (plan 33 WP-15): most gate templates name no files. Skipping
  // the per-token scan avoids rebuilding the argv the split already made.
  if (!template.includes("{files}")) {
    return splitCommand(template);
  }
  return splitCommand(template).flatMap((token) =>
    token === "{files}" ? files : [token.replaceAll("{files}", files.join(" "))],
  );
}

/** Options for `runGate`. */
export interface GateOptions {
  /** Project directory to run commands in. */
  cwd?: string;
  /** Shared limiter bounding concurrent linter subprocesses; lints run direct when absent. */
  lintLimiter?: LintLimiter;
  /**
   * AbortSignal threading cancellation (plan 33 WP-13). A pre-aborted
   * signal runs nothing; an abort mid-run resolves every pending step
   * through the `cancelled` result flag and the report carries
   * `cancelled: true` instead of a pass/fail verdict.
   */
  signal?: AbortSignal;
}

/**
 * Run the completion gate. Independent steps (typecheck, test) run
 * concurrently while the reported step order stays stable (typecheck, test,
 * lint per file, acceptance in declaration order). All results are
 * aggregated — a failing step does not abort the remaining steps.
 * `changedFiles` carries the full session journal, deletions included:
 * a deleted file can break dependents, so typecheck/test still run.
 * Only path-consuming legs filter: `{files}` substitution drops
 * nonexistent paths (runners cannot take them), and `lintFile` skips
 * deleted entries (there is nothing to lint).
 */
export async function runGate(
  run: RunCommand,
  config: ResolvedConfig,
  changedFiles: string[],
  options?: GateOptions,
): Promise<GateReport> {
  if (!config.gate) {
    return {
      ran: false,
      reason: "incomplete plugin config: gate section missing",
      ok: true,
      steps: [],
      failedSteps: [],
    };
  }
  if (config.gate.skip_unchanged && changedFiles.length === 0) {
    return { ran: false, reason: "no changed files", steps: [], ok: true, failedSteps: [] };
  }

  const timeout = config.gate.timeout ?? DEFAULT_GATE_TIMEOUT_SECONDS;
  const runOptions = { cwd: options?.cwd, timeout, signal: options?.signal };

  // A pre-aborted signal runs nothing: cancellation before work must not
  // cost a subprocess (plan 33 WP-08/WP-13 pre-abort exits).
  if (isAbortedSignal(options?.signal)) {
    return {
      ran: false,
      reason: "cancelled before any command ran",
      steps: [],
      ok: false,
      failedSteps: [],
      cancelled: true,
    };
  }

  const steps: GateStep[] = [];

  // Typecheck and test are independent — run them concurrently and report in
  // stable order. Skipped steps assign synchronously and never enter the
  // promise flow.
  let typecheckStep: GateStep | null = null;
  let testStep: GateStep | null = null;
  const independent: Array<Promise<void>> = [];

  if (config.gate.run_typecheck) {
    if (config.commands.typecheck !== undefined) {
      const command = splitCommand(config.commands.typecheck);
      independent.push(
        run(command, runOptions).then((result) => {
          typecheckStep = { name: "typecheck", command, skipped: false, result };
        }),
      );
    } else {
      typecheckStep = {
        name: "typecheck",
        skipped: true,
        reason: "no typecheck command configured",
      };
    }
  }

  // Ghost entries (tracked files deleted mid-session) are filtered out of
  // `{files}` substitution inputs only: commands cannot run against paths
  // that aren't there. Typecheck/test still run (a deletion can break
  // dependents); the lint loop still sees the full list so ghosts surface
  // as visible skips. Existence is checked here, not in the harness, so
  // the journal semantics of `changedFiles` stay intact for skip_unchanged,
  // review, signature, and verdict consumers. Lazy (plan 33 WP-15): the
  // per-file stat runs at most once, and never when no `{files}` template
  // consumes it.
  let existingCache: string[] | undefined;
  const getExistingFiles = (): string[] =>
    (existingCache ??= changedFiles.filter((file) =>
      existsSync(toAbsolutePath(file, options?.cwd)),
    ));

  // Timing parity (plan 33 review hardening): when any configured template
  // (test or acceptance) consumes `{files}`, snapshot existence up front —
  // the same point the old eager filter ran — so a mid-run deletion lands
  // in `ghostRace` instead of silently narrowing argv. When nothing
  // consumes `{files}`, the stat never runs at all.
  const testTemplateForScope =
    config.gate.scope === "changed" ? config.commands.test_changed : config.commands.test;
  if (
    (config.gate.run_tests && (testTemplateForScope?.includes("{files}") ?? false)) ||
    config.gate.acceptance.some((check) => check.command.includes("{files}"))
  ) {
    getExistingFiles();
  }

  if (config.gate.run_tests) {
    const template =
      config.gate.scope === "changed" ? config.commands.test_changed : config.commands.test;
    if (template !== undefined) {
      const substituted = template.includes("{files}") ? getExistingFiles() : [];
      const command = substituteFiles(template, substituted);
      independent.push(
        run(command, runOptions).then((result) => {
          if (isFailure(result) && ghostRace(substituted, options?.cwd)) {
            testStep = {
              name: "test",
              command,
              skipped: true,
              reason: "inputs changed mid-run (tracked file deleted)",
            };
          } else {
            testStep = { name: "test", command, skipped: false, result };
          }
        }),
      );
    } else {
      const reason =
        config.gate.scope === "changed"
          ? "no test_changed command configured"
          : "no test command configured";
      testStep = { name: "test", skipped: true, reason };
    }
  }

  // Finding attribution (plan 41): the scanner check runs as a gate
  // step when enabled. Always full-tree — attribution (blame plus
  // scope selection) scopes the findings, never the command text;
  // `{files}` is rejected at config load. Runs with
  // test/typecheck in the independent set; a failure arms the
  // attribution producer in the harness. Collected into an array (not
  // a closure-assigned local) so control-flow narrowing stays sound.
  // Index-assigned slots (like typecheckStep/testStep): reported step
  // order is declaration order, not completion order.
  const attributionSteps: Array<GateStep | undefined> = [];
  // Plan 49 slice 3: one step per armed entry. Each check still runs
  // full-tree (scanners scope themselves); scope selection decides
  // which blocks the harness evaluates in the fold. A lone armed
  // entry keeps the bare step name — single-block parity.
  // Selection runs BEFORE the checks (review batch B): a scoped
  // entry owning no changed file is skipped without paying its
  // check — its pre-existing errors are not this session's to
  // waive or block on, and the skipped step still reports loudly.
  // Runnable checks fan out bounded (MAX_CONCURRENT_LINTS), like
  // the lint legs, instead of one process per entry unbounded.
  const armedAttribution = armedAttributionEntries(config.gate.attribution);
  const attributionSelection =
    armedAttribution.length > 0
      ? selectAttributionEntries(armedAttribution, changedFiles)
      : undefined;
  const runnableAttributionChecks: Array<{
    index: number;
    stepName: string;
    command: string[];
  }> = [];
  armedAttribution.forEach((entry, index) => {
    if (entry.check === undefined) return;
    const command = splitCommand(entry.check);
    const stepName = attributionStepName(entry, armedAttribution.length, index);
    if (attributionSelection?.perEntry[index]?.skipped === true) {
      attributionSteps[index] = {
        name: stepName,
        command,
        skipped: true,
        reason: "out-of-scope (no changed files in scope)",
      };
      return;
    }
    runnableAttributionChecks.push({ index, stepName, command });
  });
  if (runnableAttributionChecks.length > 0) {
    independent.push(
      mapBounded(runnableAttributionChecks, MAX_CONCURRENT_LINTS, async (check) => {
        const result = await run(check.command, runOptions);
        attributionSteps[check.index] = {
          name: check.stepName,
          command: check.command,
          skipped: false,
          result,
        };
      }).then(() => {}),
    );
  }

  await Promise.all(independent);
  if (typecheckStep !== null) {
    steps.push(typecheckStep);
  }
  if (testStep !== null) {
    steps.push(testStep);
  }
  steps.push(...attributionSteps.filter((step): step is GateStep => step !== undefined));

  // Cancellation outranks aggregation: an aborted test/typecheck run
  // resolves through the `cancelled` flag (exit 0, never a failure), so
  // the report must carry it explicitly instead of reading as a pass.
  const stepCancelled =
    isAbortedSignal(options?.signal) ||
    [typecheckStep?.result, testStep?.result].some((result) => result?.cancelled === true) ||
    attributionSteps.some((step) => step?.result?.cancelled === true);
  if (stepCancelled) {
    return {
      ran: true,
      reason: "cancelled",
      steps,
      ok: false,
      failedSteps: [],
      cancelled: true,
    };
  }

  if (config.gate.lint_changed) {
    // Per-file lints are independent — bound concurrency instead of running
    // them one at a time. When the session limiter is provided it also
    // applies, so gate bursts share headroom with per-edit lints.
    const limiter = options?.lintLimiter;
    const runOne = (file: string) =>
      limiter !== undefined
        ? limiter.run(() => lintFile(run, config, file, runOptions))
        : lintFile(run, config, file, runOptions);
    const outcomes = await mapBounded(changedFiles, MAX_CONCURRENT_LINTS, runOne);
    for (const [index, outcome] of outcomes.entries()) {
      steps.push({
        name: `lint:${changedFiles[index]}`,
        command: outcome.command,
        skipped: outcome.skipped,
        reason: outcome.reason,
        result: outcome.result,
      });
    }
    // A lint run aborted mid-file resolves through the `cancelled` flag,
    // not as a pass or a failure.
    if (
      isAbortedSignal(options?.signal) ||
      outcomes.some((outcome) => outcome.result?.cancelled === true)
    ) {
      return {
        ran: true,
        reason: "cancelled",
        steps,
        ok: false,
        failedSteps: [],
        cancelled: true,
      };
    }
  }

  // Named acceptance checks run last, sequentially, in declaration order.
  // Like every other step, a failure is aggregated — it does not abort the
  // remaining steps. `{files}` substitution and the project `cwd` match the
  // test-command semantics; per-check timeout overrides the gate default.
  for (const check of config.gate.acceptance) {
    // An abort between checks stops the sequence: remaining checks never
    // run, and the report carries cancellation instead of a partial pass.
    if (isAbortedSignal(options?.signal)) {
      return {
        ran: true,
        reason: "cancelled",
        steps,
        ok: false,
        failedSteps: [],
        cancelled: true,
      };
    }
    const substituted = check.command.includes("{files}") ? getExistingFiles() : [];
    const command = substituteFiles(check.command, substituted);
    const result = await run(command, {
      cwd: options?.cwd,
      timeout: check.timeout ?? timeout,
      signal: options?.signal,
    });
    if (result.cancelled === true) {
      return {
        ran: true,
        reason: "cancelled",
        steps,
        ok: false,
        failedSteps: [],
        cancelled: true,
      };
    }
    if (isFailure(result) && ghostRace(substituted, options?.cwd)) {
      steps.push({
        name: `acceptance:${check.name}`,
        command,
        skipped: true,
        reason: "inputs changed mid-run (tracked file deleted)",
      });
    } else {
      steps.push({
        name: `acceptance:${check.name}`,
        command,
        skipped: false,
        result,
      });
    }
  }

  // Per-block attribution reporting (plan 49 slice 6): selection over
  // the session files marks scoped blocks that own none — their step
  // line carries the out-of-scope note so a green gate never reads as
  // full coverage — and every armed entry contributes a status row.
  // The harness fold overwrites the rows with attribution verdicts
  // when it runs; on a clean gate these step-level rows stand.
  let attributionRows: string[] | undefined;
  if (armedAttribution.length > 0 && attributionSelection !== undefined) {
    const selection = attributionSelection;
    attributionRows = armedAttribution.map((entry, index) => {
      const stepName = attributionStepName(entry, armedAttribution.length, index);
      const row = selection.perEntry[index];
      const scopeLabel = attributionScopeLabel(entry);
      const step = steps.find((s) => s.name === stepName);
      if (row?.skipped === true) {
        if (step !== undefined && !step.skipped) {
          step.note = "out-of-scope (no changed files in scope)";
        }
        return formatAttributionRow(stepName, scopeLabel, ATTRIBUTION_OUT_OF_SCOPE_VERDICT, 0);
      }
      const verdict = step === undefined ? "no result" : describeStepOutcome(step);
      return formatAttributionRow(stepName, scopeLabel, verdict, row?.files.length ?? 0);
    });
  }

  const ran = steps.some((step) => !step.skipped);
  const failedSteps = steps.filter(
    (step) => !step.skipped && step.result !== undefined && isFailure(step.result),
  );
  return {
    ran,
    reason: ran ? undefined : "no gate commands configured",
    steps,
    ok: failedSteps.length === 0,
    failedSteps,
    ...(attributionRows !== undefined ? { attributionRows } : {}),
  };
}

/** One-line outcome phrase for a gate step, shared by `summarizeGate` and
 * the findings-block renderer (plan 40) so the two wordings cannot diverge. */
export function describeStepOutcome(step: GateStep): string {
  if (step.skipped) {
    return `skipped (${step.reason ?? "unknown reason"})`;
  }
  const result = step.result;
  if (result === undefined) {
    return "no result";
  }
  // A signal death has no exit code of its own (`code ?? 1` synthesizes one):
  // saying "failed (exit 1)" would claim a failing run that never completed.
  // Still a failure — the verdict never reads this phrase.
  const phrase = result.timedOut
    ? "timed out"
    : result.exitCode === 0
      ? "passed"
      : result.signal !== undefined
        ? `failed (killed by ${result.signal} — no completed run)`
        : `failed (exit ${result.exitCode})`;
  const withNote = step.note === undefined ? phrase : `${phrase} — ${step.note}`;
  return step.outputPath === undefined ? withNote : `${withNote} — output: ${step.outputPath}`;
}

/**
 * Verdict phrase for a scoped attribution block owning no changed
 * file (plan 49 slices 2+6) — shared by the gate-seeded rows and
 * the harness fold rows so the skipped wording cannot diverge.
 */
export const ATTRIBUTION_OUT_OF_SCOPE_VERDICT =
  "skipped — out-of-scope (no changed files in scope)";

/**
 * One per-block attribution row (plan 49 slice 6): the single shape
 * for gate-seeded rows (`describeStepOutcome` verdicts) and fold
 * rows (attribution verdicts), so `/df-status` wording cannot
 * diverge by which evaluation path recorded it.
 */
/** Scope display label for attribution rows — one derivation for gate-seeded and fold rows. */
export function attributionScopeLabel(entry: AttributionConfig): string {
  return entry.scope ?? "root";
}

export function formatAttributionRow(
  stepName: string,
  scopeLabel: string,
  verdict: string,
  fileCount: number,
): string {
  return `- ${stepName} (scope ${scopeLabel}): ${verdict} · ${fileCount} changed file(s) in scope`;
}

/** One-line-per-step summary of a gate report for logging. */
export function summarizeGate(report: GateReport): string {
  if (!report.ran) {
    return `completion gate skipped: ${report.reason ?? "unknown reason"}`;
  }
  const lines = report.steps.map((step) => `${step.name}: ${describeStepOutcome(step)}`);
  const verdict = report.ok ? "passed" : "FAILED";
  return `completion gate ${verdict}\n${lines.join("\n")}`;
}
