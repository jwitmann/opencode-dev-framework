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
  type AttributionInitCommandDeps,
  type AttributionInitOutcome,
  type AttributionPlan,
  type AttributionRefreshResult,
  type AttributionTrialResult,
  type AttributionWriteResult,
  checkAttributionWirable,
  type ProducerVersion,
  probeProducerVersion,
  readAttributionBlock,
  refreshAttributionBlock,
  runAttributionInitCommand,
  runProducerInitFlow,
  trialRunProducer,
  writeAttributionBlock,
} from "./attribution-init.js";
import { loadConfig } from "./config.js";
import type { RunCommand } from "./host.js";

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

/**
 * `tsc --version` through the host runner — thin front end over the
 * shared two-step probe (direct, else project-local npx). Never
 * throws. The winning prefix is wired into the plan so the trial and
 * the gate run the same binary the check found.
 */
export async function checkTscBinary(directory: string, run: RunCommand): Promise<ProducerVersion> {
  return probeProducerVersion(directory, run, "tsc");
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
  return runProducerInitFlow(directory, run, opts, {
    commandName: "df-init-tsc",
    label: "tsc",
    format: TSC_FORMAT,
    precheck: async (dir, r) => {
      const tsconfig = await detectTsconfig(dir);
      if (tsconfig === null) {
        return {
          ok: false as const,
          lines: [
            `df-init-tsc: no tsconfig.json in ${dir} — ` +
              "tsc has nothing to typecheck. Add one, then re-run. Nothing written.",
          ],
        };
      }
      const binary = await checkTscBinary(dir, r);
      if (!binary.ok) {
        return {
          ok: false as const,
          lines: [
            `df-init-tsc: tsc is not runnable (${binary.error}) — ` +
              "install it (`npm i -D typescript`) and re-run. Nothing written.",
          ],
        };
      }
      const lines = [
        binary.prefix === "tsc"
          ? `tsc ${binary.version}`
          : `tsc ${binary.version} (via ${binary.prefix})`,
      ];
      // The recipe's wiring rule, asked only when it bites: a plain
      // commands.typecheck step running tsc fails on any error before the
      // attribution split. A broken config reads as absent — the shape
      // check below throws readably before the trial anyway.
      const questions: string[] = [];
      try {
        const typecheck = loadConfig(dir).commands?.typecheck;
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
      return { ok: true as const, lines, questions, plan: buildTscAttributionPlan(binary.prefix) };
    },
  });
}

/** Command deps — the shared shape minus the injected command identity. */
export type TscInitCommandDeps = Omit<AttributionInitCommandDeps, "commandName" | "runFlow">;

/** Command executor — tsc front end over the shared executor. */
export async function runTscInitCommand(deps: TscInitCommandDeps): Promise<boolean> {
  return runAttributionInitCommand({ ...deps, commandName: "df-init-tsc", runFlow: runTscInit });
}
