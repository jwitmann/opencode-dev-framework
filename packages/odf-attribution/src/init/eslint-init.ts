/**
 * Shared `/df-init-eslint` flow: wire an ESLint findings producer into
 * `.dev-framework.yml` so the gate attributes lint findings to the
 * session instead of failing the agent for the team's old ones.
 *
 * Preconditions run before any write (companion translator registered,
 * ESLint config present, eslint runnable). The exact producer string
 * is trial-run through the real runner and translator; the block is
 * written active on pass and inert (`findings: false` with the reason
 * as a comment) on failure. No baseline tags, no rule presets — the
 * linter needs none of those.
 *
 * The producer-agnostic machinery (block read/write/refresh,
 * trial-run, command executor) lives in `attribution-init.ts`; this
 * module is the eslint front end over it.
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { registerInitFlow } from "opencode-dev-framework/dist/core/attribution.js";
import { type DfInitArgs, parseInitArgs } from "opencode-dev-framework/dist/core/commands.js";
import { loadConfig } from "opencode-dev-framework/dist/core/config.js";
import type { RunCommand } from "opencode-dev-framework/dist/core/host.js";
import { ESLINT_JSON_FORMAT } from "../scanners/formats.js";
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

/**
 * Parse `/df-init-eslint` raw input (shared by all harnesses — each
 * passes its own argument shape). Bare wires when unwired and reports
 * when already wired; `--refresh` re-detects (config, eslint prefix)
 * and rewrites the check/producer lines of a wired block in place.
 * Quote-aware via `splitCommand`, same as `parseBaselineArgs`. The
 * bare command name is tolerated (some hosts include it in the raw
 * input); anything else throws a readable error.
 */
export function parseEslintInitArgs(rawInput: string): DfInitArgs {
  return parseInitArgs(rawInput, "df-init-eslint");
}

/** Flat-config filenames (eslint.config.*), in probe order. */
const FLAT_CONFIGS = [
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
];

/** Legacy eslintrc filenames, in probe order. */
const LEGACY_CONFIGS = [
  ".eslintrc",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.json",
  ".eslintrc.yaml",
  ".eslintrc.yml",
];

export interface EslintConfigHit {
  /** Config path in relative form, for report wording. */
  file: string;
  kind: "flat" | "legacy";
}

async function isFile(directory: string, name: string): Promise<boolean> {
  try {
    return (await fs.stat(join(directory, name))).isFile();
  } catch {
    return false;
  }
}

/**
 * The ESLint config when the project has one (relative form, for
 * report wording), or null. Flat `eslint.config.*` wins over legacy
 * eslintrc; a `package.json` `eslintConfig` key counts as legacy.
 * Must be a file — a directory by that name does not count.
 */
export async function detectEslintConfig(directory: string): Promise<EslintConfigHit | null> {
  for (const name of FLAT_CONFIGS) {
    if (await isFile(directory, name)) return { file: name, kind: "flat" };
  }
  for (const name of LEGACY_CONFIGS) {
    if (await isFile(directory, name)) return { file: name, kind: "legacy" };
  }
  try {
    const pkg = JSON.parse(await fs.readFile(join(directory, "package.json"), "utf8")) as unknown;
    if (
      typeof pkg === "object" &&
      pkg !== null &&
      "eslintConfig" in pkg &&
      typeof (pkg as Record<string, unknown>).eslintConfig === "object" &&
      (pkg as Record<string, unknown>).eslintConfig !== null
    ) {
      return { file: "package.json (eslintConfig)", kind: "legacy" };
    }
  } catch {
    // Absent or broken package.json — no config via that route.
  }
  return null;
}

/**
 * `eslint --version` through the host runner — thin front end over the
 * shared two-step probe (direct, else project-local npx). Never
 * throws. The winning prefix is wired into the plan so the trial and
 * the gate run the same binary the check found.
 */
export async function checkEslintBinary(
  directory: string,
  run: RunCommand,
): Promise<ProducerVersion> {
  return probeProducerVersion(directory, run, "eslint");
}

/**
 * Build the exact check/producer strings. Unlike tsc these differ:
 * the check fails on any finding (`--max-warnings 0`) while the
 * producer emits the machine-readable JSON the translator parses.
 * `--format json` is load-bearing — human output is unparseable and
 * the translator throws on it (fail-closed). Single shell-less
 * commands — the loader rejects chaining and `{files}`.
 */
export function buildEslintAttributionPlan(prefix: string): AttributionPlan {
  return {
    check: `${prefix} --max-warnings 0 .`,
    producer: `${prefix} --format json .`,
    format: ESLINT_JSON_FORMAT,
  };
}

/** Merge the attribution block — eslint front end over the shared writer. */
export async function writeEslintAttribution(
  directory: string,
  plan: AttributionPlan,
  opts: { active: boolean; reason?: string },
): Promise<AttributionWriteResult> {
  return writeAttributionBlock(directory, plan, opts, "eslint");
}

/** Read the wired block — eslint front end over the shared reader. */
export async function readEslintAttribution(
  directory: string,
): Promise<AttributionBlockState | undefined> {
  return readAttributionBlock(directory, "eslint");
}

/** Re-sync a wired block — eslint front end over the shared refresher. */
export async function refreshEslintAttribution(
  state: AttributionBlockState,
  plan: AttributionPlan,
): Promise<AttributionRefreshResult> {
  return refreshAttributionBlock(state, plan, "eslint");
}

/** Trial-run the exact producer string — eslint front end over the shared trial. */
export async function trialRunEslintProducer(
  directory: string,
  run: RunCommand,
  producer: string,
  opts: { timeout?: number; signal?: AbortSignal } = {},
): Promise<AttributionTrialResult> {
  return trialRunProducer(directory, run, producer, ESLINT_JSON_FORMAT, opts);
}

/**
 * Pre-trial writability check — eslint front end over the shared check.
 */
export async function checkEslintWirable(directory: string): Promise<void> {
  return checkAttributionWirable(directory, "eslint");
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
export async function runEslintInit(
  directory: string,
  run: RunCommand,
  opts: { signal?: AbortSignal; refresh?: boolean } = {},
): Promise<AttributionInitOutcome> {
  return runProducerInitFlow(directory, run, opts, {
    commandName: "df-init-eslint",
    label: "eslint",
    format: ESLINT_JSON_FORMAT,
    precheck: async (dir, r) => {
      const config = await detectEslintConfig(dir);
      if (config === null) {
        return {
          ok: false as const,
          lines: [
            `df-init-eslint: no ESLint config in ${dir} — ` +
              "eslint has nothing to lint. Add an eslint.config.js, then re-run. Nothing written.",
          ],
        };
      }
      const binary = await checkEslintBinary(dir, r);
      if (!binary.ok) {
        return {
          ok: false as const,
          lines: [
            `df-init-eslint: eslint is not runnable (${binary.error}) — ` +
              "install it (`npm i -D eslint`) and re-run. Nothing written.",
          ],
        };
      }
      const lines = [
        `ESLint ${config.kind} config ${config.file}; ` +
          (binary.prefix === "eslint"
            ? `eslint ${binary.version}`
            : `eslint ${binary.version} (via ${binary.prefix})`),
      ];
      // The recipe's wiring rule, asked only when it bites: a plain
      // commands.lint step running eslint fails on any finding before the
      // attribution split. A broken config reads as absent — the shape
      // check below throws readably before the trial anyway.
      const questions: string[] = [];
      try {
        const lint = loadConfig(dir).commands?.lint;
        if (typeof lint === "string" && lint.includes("eslint")) {
          questions.push(
            `commands.lint still runs eslint (\`${lint}\`) — the plain step fails on any finding ` +
              "before the block/notice split. Move it under gate.attribution and drop it from " +
              "commands so blame owns the verdict (strictness is preserved — the check still fails on any finding).",
          );
        }
      } catch {
        // Absent or broken config — the writability check reports it.
      }
      return {
        ok: true as const,
        lines,
        questions,
        plans: [buildEslintAttributionPlan(binary.prefix)],
      };
    },
  });
}

/** Command deps — the shared shape minus the injected command identity. */
export type EslintInitCommandDeps = Omit<AttributionInitCommandDeps, "commandName" | "runFlow">;

/** Command executor — eslint front end over the shared executor. */
export async function runEslintInitCommand(deps: EslintInitCommandDeps): Promise<boolean> {
  return runAttributionInitCommand({
    ...deps,
    commandName: "df-init-eslint",
    runFlow: runEslintInit,
  });
}

/**
 * Flow registration: importing this module registers the eslint flow
 * so adapters dispatch through the registry. The companion entry
 * side-effect-imports this module (plan 48 slice 2); registration
 * lands whenever the companion loads — adapters resolve the flow at
 * invoke time (plan 53), so load order is irrelevant.
 */
registerInitFlow({
  label: "eslint",
  format: ESLINT_JSON_FORMAT,
  helpLine:
    "Wire an ESLint findings producer (attribution block, trial-run, brief; --refresh re-syncs)",
  parseArgs: parseEslintInitArgs,
  runCommand: runEslintInitCommand,
});
