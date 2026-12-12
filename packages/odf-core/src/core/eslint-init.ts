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
import {
  type AttributionBlockState,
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
  translatorRegistered,
  trialRunProducer,
  writeAttributionBlock,
} from "./attribution-init.js";
import { loadConfig } from "./config.js";
import { isAbortedSignal, type RunCommand } from "./host.js";

/** Format this command wires. ESLint's JSON formatter output. */
export const ESLINT_JSON_FORMAT = "eslint-json";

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
  const lines: string[] = [];
  const questions: string[] = [];
  if (!translatorRegistered(ESLINT_JSON_FORMAT)) {
    return {
      clean: true,
      handoff: true,
      lines: [
        "df-init-eslint: no translator is registered for format `eslint-json` — " +
          "install the opencode-dev-framework-attribution companion (after core) and re-run. Nothing written.",
      ],
      questions,
    };
  }
  const config = await detectEslintConfig(directory);
  if (config === null) {
    return {
      clean: true,
      handoff: true,
      lines: [
        `df-init-eslint: no ESLint config in ${directory} — ` +
          "eslint has nothing to lint. Add an eslint.config.js, then re-run. Nothing written.",
      ],
      questions,
    };
  }
  const binary = await checkEslintBinary(directory, run);
  if (!binary.ok) {
    return {
      clean: true,
      handoff: true,
      lines: [
        `df-init-eslint: eslint is not runnable (${binary.error}) — ` +
          "install it (`npm i -D eslint`) and re-run. Nothing written.",
      ],
      questions,
    };
  }
  lines.push(
    `ESLint ${config.kind} config ${config.file}; ` +
      (binary.prefix === "eslint"
        ? `eslint ${binary.version}`
        : `eslint ${binary.version} (via ${binary.prefix})`),
  );
  // The recipe's wiring rule, asked only when it bites: a plain
  // commands.lint step running eslint fails on any finding before the
  // attribution split. A broken config reads as absent — the shape
  // check below throws readably before the trial anyway.
  try {
    const lint = loadConfig(directory).commands?.lint;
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
  const plan = buildEslintAttributionPlan(binary.prefix);
  // Shape check before the trial: a flat-shape or JSON-broken config
  // would fail at the write anyway — fail before spending the trial.
  await checkEslintWirable(directory);
  // Refresh reads the wired block up front (same readable errors as
  // the writers); absent means this refresh is plain init.
  const wired = opts.refresh ? await readEslintAttribution(directory) : undefined;
  const trial = await trialRunEslintProducer(directory, run, plan.producer, {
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
      `Trial-run: PASS (${trial.findings ?? 0} finding(s) through the ${ESLINT_JSON_FORMAT} translator).`,
    );
    const refreshed = await refreshEslintAttribution(wired, plan);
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
      `Trial-run: PASS (${trial.findings ?? 0} finding(s) through the ${ESLINT_JSON_FORMAT} translator).`,
    );
  } else {
    lines.push(
      `Trial-run: FAIL (${trial.error ?? `exit ${trial.exitCode}`}) — writing the block inert.`,
    );
  }
  const write = await writeEslintAttribution(directory, plan, {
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

export interface EslintInitCommandDeps {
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

/** Command executor — eslint front end over the shared executor. */
export async function runEslintInitCommand(deps: EslintInitCommandDeps): Promise<boolean> {
  return runAttributionInitCommand({
    ...deps,
    commandName: "df-init-eslint",
    runFlow: runEslintInit,
  });
}
