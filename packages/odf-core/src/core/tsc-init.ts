/**
 * Shared `/df-init-tsc` flow: wire a tsc findings producer into
 * `.dev-framework.yml` so the gate attributes type errors to the
 * session instead of failing the agent for the team's old ones.
 *
 * Preconditions run before any write (companion translator registered,
 * `tsconfig.json` present, tsc runnable). The exact producer string is
 * trial-run through the real runner and translator; the block is
 * written active on pass and inert (`findings: false` with the reason
 * as a comment) on failure. No baseline tags, no rule presets, no
 * starter scaffold — the compiler needs none of those.
 *
 * The producer-agnostic machinery (block read/write/refresh,
 * trial-run, command executor) lives in `attribution-init.ts`; this
 * module is the tsc front end over it.
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import {
  type AttributionBlockState,
  type AttributionInitOutcome,
  type AttributionPlan,
  type AttributionRefreshResult,
  type AttributionTrialResult,
  type AttributionWriteResult,
  checkAttributionWirable,
  readAttributionBlock,
  refreshAttributionBlock,
  runAttributionInitCommand,
  translatorRegistered,
  trialRunProducer,
  writeAttributionBlock,
} from "./attribution-init.js";
import { loadConfig } from "./config.js";
import { type CommandResult, isAbortedSignal, type RunCommand } from "./host.js";
import { TRIAL_RUN_TIMEOUT_SECONDS } from "./installer.js";

/** Format this command wires. One finding per `path(line,col)` diagnostic. */
export const TSC_FORMAT = "tsc";

/**
 * The `tsconfig.json` path when the project has one (relative form,
 * for report wording), or null. Must be a file — a directory by that
 * name does not count.
 */
export async function detectTsconfig(directory: string): Promise<string | null> {
  try {
    const stat = await fs.stat(join(directory, "tsconfig.json"));
    return stat.isFile() ? "tsconfig.json" : null;
  } catch {
    return null;
  }
}

export type TscBinary =
  | { ok: true; prefix: string; version: string }
  | { ok: false; error: string };

async function tryVersion(
  directory: string,
  run: RunCommand,
  command: string[],
): Promise<{ ok: true; version: string } | { ok: false; error: string }> {
  let result: CommandResult;
  try {
    result = await run(command, { cwd: directory, timeout: TRIAL_RUN_TIMEOUT_SECONDS });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (result.timedOut || result.exitCode !== 0) {
    const detail = result.timedOut ? "timed out" : `exit ${result.exitCode}`;
    const stderr = result.stderr.trim();
    return { ok: false, error: `${command.join(" ")} ${detail}${stderr ? `: ${stderr}` : ""}` };
  }
  return { ok: true, version: result.stdout.split("\n")[0]?.trim() ?? "" };
}

/**
 * `tsc --version` through the host runner, falling back to
 * `npx --no-install tsc --version` for project-local installs.
 * Never throws. Probes run in the target directory so the npx
 * fallback resolves the project's own install, not the process cwd's.
 * The winning prefix is wired into the plan so the trial and the gate
 * run the same binary the check found.
 */
export async function checkTscBinary(directory: string, run: RunCommand): Promise<TscBinary> {
  const direct = await tryVersion(directory, run, ["tsc", "--version"]);
  if (direct.ok) {
    return { ok: true, prefix: "tsc", version: direct.version };
  }
  const local = await tryVersion(directory, run, ["npx", "--no-install", "tsc", "--version"]);
  if (local.ok) {
    return { ok: true, prefix: "npx --no-install tsc", version: local.version };
  }
  return { ok: false, error: `${direct.error}; ${local.error}` };
}

/**
 * Build the exact check/producer strings. Check and producer are the
 * same command: tsc exits nonzero on errors and the trial ignores
 * exit codes, so one string serves both. `--pretty false` is
 * load-bearing — pretty output is multi-line and unparseable, and the
 * translator throws on it (fail-closed). Single shell-less commands —
 * the loader rejects chaining and `{files}`.
 */
export function buildTscAttributionPlan(prefix: string): AttributionPlan {
  const command = `${prefix} --noEmit --pretty false`;
  return { check: command, producer: command, format: TSC_FORMAT };
}

/** Merge the attribution block — tsc front end over the shared writer. */
export async function writeTscAttribution(
  directory: string,
  plan: AttributionPlan,
  opts: { active: boolean; reason?: string },
): Promise<AttributionWriteResult> {
  return writeAttributionBlock(directory, plan, opts, "tsc");
}

/** Read the wired block — tsc front end over the shared reader. */
export async function readTscAttribution(
  directory: string,
): Promise<AttributionBlockState | undefined> {
  return readAttributionBlock(directory, "tsc");
}

/** Re-sync a wired block — tsc front end over the shared refresher. */
export async function refreshTscAttribution(
  state: AttributionBlockState,
  plan: AttributionPlan,
): Promise<AttributionRefreshResult> {
  return refreshAttributionBlock(state, plan, "tsc");
}

/** Trial-run the exact producer string — tsc front end over the shared trial. */
export async function trialRunTscProducer(
  directory: string,
  run: RunCommand,
  producer: string,
  opts: { timeout?: number; signal?: AbortSignal } = {},
): Promise<AttributionTrialResult> {
  return trialRunProducer(directory, run, producer, TSC_FORMAT, opts);
}

/**
 * Pre-trial writability check — tsc front end over the shared check.
 */
export async function checkTscWirable(directory: string): Promise<void> {
  return checkAttributionWirable(directory, "tsc");
}

/**
 * Full deterministic flow: preconditions, detection, trial-run,
 * write (active or inert), report. Writes nothing unless the
 * preconditions pass. Never throws on a failed trial — that is the
 * inert-write path, not an error. Shape failures throw a readable
 * error (fix the config, then re-run).
 *
 * With `refresh`, a wired block is re-synced instead of refused;
 * a failed trial leaves the existing block untouched (fail closed —
 * refresh never disarms an active gate). Refresh on an unwired
 * directory is plain init.
 */
export async function runTscInit(
  directory: string,
  run: RunCommand,
  opts: { signal?: AbortSignal; refresh?: boolean } = {},
): Promise<AttributionInitOutcome> {
  const lines: string[] = [];
  const questions: string[] = [];
  if (!translatorRegistered(TSC_FORMAT)) {
    return {
      clean: true,
      handoff: true,
      lines: [
        "df-init-tsc: no translator is registered for format `tsc` — " +
          "install the opencode-dev-framework-attribution companion (after core) and re-run. Nothing written.",
      ],
      questions,
    };
  }
  const tsconfig = await detectTsconfig(directory);
  if (tsconfig === null) {
    return {
      clean: true,
      handoff: true,
      lines: [
        `df-init-tsc: no tsconfig.json in ${directory} — ` +
          "tsc has nothing to typecheck. Add one, then re-run. Nothing written.",
      ],
      questions,
    };
  }
  const binary = await checkTscBinary(directory, run);
  if (!binary.ok) {
    return {
      clean: true,
      handoff: true,
      lines: [
        `df-init-tsc: tsc is not runnable (${binary.error}) — ` +
          "install it (`npm i -D typescript`) and re-run. Nothing written.",
      ],
      questions,
    };
  }
  lines.push(
    binary.prefix === "tsc"
      ? `tsc ${binary.version}`
      : `tsc ${binary.version} (via ${binary.prefix})`,
  );
  // The recipe's wiring rule, asked only when it bites: a plain
  // commands.typecheck step running tsc fails on any error before the
  // attribution split. A broken config reads as absent — the shape
  // check below throws readably before the trial anyway.
  try {
    const typecheck = loadConfig(directory).commands?.typecheck;
    if (typeof typecheck === "string" && typecheck.includes("tsc")) {
      questions.push(
        `commands.typecheck still runs tsc (\`${typecheck}\`) — the plain step fails on any type ` +
          "error before the block/notice split. Move it under gate.attribution and drop it from " +
          "commands so blame owns the verdict (strictness is preserved — the check still fails on any error).",
      );
    }
  } catch {
    // Absent or broken config — the writability check reports it.
  }
  const plan = buildTscAttributionPlan(binary.prefix);
  // Shape check before the trial: a flat-shape or JSON-broken config
  // would fail at the write anyway — fail before spending the trial.
  await checkTscWirable(directory);
  // Refresh reads the wired block up front (same readable errors as
  // the writers); absent means this refresh is plain init.
  const wired = opts.refresh ? await readTscAttribution(directory) : undefined;
  const trial = await trialRunTscProducer(directory, run, plan.producer, {
    signal: opts.signal,
  });
  // Transport-independent abort check: runners may surface an abort as
  // 127, a timeout, or a throw — re-reading the caller's signal after
  // the await catches every representation. Cancelled never writes.
  if (trial.cancelled === true || isAbortedSignal(opts.signal)) {
    return {
      clean: true,
      handoff: false,
      lines: ["Trial cancelled — nothing written."],
      questions,
    };
  }
  if (wired !== undefined) {
    if (!trial.ok) {
      lines.push(
        `Trial-run: FAIL (${trial.error ?? `producer exit ${trial.exitCode}`}) — existing block left untouched.`,
      );
      return { clean: true, handoff: true, lines, questions };
    }
    lines.push(
      `Trial-run: PASS (${trial.findings ?? 0} finding(s) through the ${TSC_FORMAT} translator).`,
    );
    const refreshed = await refreshTscAttribution(wired, plan);
    if (refreshed.action === "current") {
      lines.push(
        "Config: gate.attribution already current (matches fresh detection) — nothing written.",
      );
      return { clean: true, handoff: false, lines, questions };
    }
    lines.push(
      `Config: gate.attribution refreshed (${refreshed.changes.join(", ")}) — findings preserved (${wired.findings ? "stays active" : "stays inert"})` +
        (wired.findings ? "." : " (trial passes now — flip findings: true when ready)."),
    );
    return { clean: false, handoff: true, lines, questions };
  }
  const active = trial.ok;
  if (trial.ok) {
    lines.push(
      `Trial-run: PASS (${trial.findings ?? 0} finding(s) through the ${TSC_FORMAT} translator).`,
    );
  } else {
    lines.push(
      `Trial-run: FAIL (${trial.error ?? `exit ${trial.exitCode}`}) — writing the block inert.`,
    );
  }
  const write = await writeTscAttribution(directory, plan, {
    active,
    reason: trial.error ?? `producer exit ${trial.exitCode}`,
  });
  if (write.action === "skipped-present") {
    lines.push("Config: gate.attribution already present — left untouched (remove it to re-wire).");
    return { clean: true, handoff: false, lines, questions };
  }
  lines.push(
    `Config: gate.attribution ${write.action} (${active ? "active" : "inert: findings: false — flip to true after fixing the trial"}).`,
  );
  return { clean: false, handoff: true, lines, questions };
}

export interface TscInitCommandDeps {
  directory: string;
  run: RunCommand;
  delivery: unknown;
  /** Re-sync a wired block (rewrite check/producer in place). */
  refresh: boolean;
  /** Abort signal for the trial run, where the host exposes one. */
  signal?: AbortSignal;
  /** Throws when the owning setup/state went stale mid-run. */
  checkAlive: () => void;
  /** Reload the project config after wiring; throws on invalid config. */
  reload: () => Promise<void>;
  /** Deliver the report to the session; throws on transport failure. */
  deliver: (text: string, delivery: unknown) => Promise<void>;
  /** Side-channel observe (warn on reload failure). Never throws. */
  note: (level: "warn", message: string, extra?: Record<string, unknown>) => Promise<void>;
}

/** Command executor — tsc front end over the shared executor. */
export async function runTscInitCommand(deps: TscInitCommandDeps): Promise<boolean> {
  return runAttributionInitCommand({ ...deps, commandName: "df-init-tsc", runFlow: runTscInit });
}
