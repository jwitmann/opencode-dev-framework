/**
 * Shared `/df-init-semgrep` flow: wire a Semgrep findings producer into
 * `.dev-framework.yml` so the gate attributes findings to the session
 * instead of failing the agent for the team's old ones.
 *
 * Preconditions run before any write (companion translator registered,
 * semgrep binary runnable). Detection picks the rules source
 * (`--config auto` always — proven to work logged-out — plus a local
 * rules path when one exists). The exact producer string is trial-run
 * through the real runner and translator; the block is written active
 * on pass and inert (`findings: false` with the reason as a comment —
 * commented-out YAML would be invisible to the next re-run, so the
 * command could never detect and repair it) on failure.
 *
 * The producer-agnostic machinery (block read/write/refresh,
 * trial-run, command executor) lives in `attribution-init.ts`; this
 * module is the semgrep front end over it. All three hosts and `bin/df`
 * are callers of this implementation; the per-caller difference is
 * prompting (TTY asks, in-session resolves the brief).
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { registerInitFlow } from "opencode-dev-framework/dist/core/attribution.js";
import { type DfInitArgs, parseInitArgs } from "opencode-dev-framework/dist/core/commands.js";
import { detectProject } from "opencode-dev-framework/dist/core/detect.js";
import type { CommandResult, RunCommand } from "opencode-dev-framework/dist/core/host.js";
import { TRIAL_RUN_TIMEOUT_SECONDS } from "opencode-dev-framework/dist/core/installer.js";
import {
  type AttributionBlockState,
  type AttributionInitCommandDeps,
  type AttributionInitOutcome,
  type AttributionRefreshResult,
  type AttributionTrialResult,
  type AttributionWriteResult,
  checkAttributionWirable,
  readAttributionBlock,
  refreshAttributionBlock,
  runAttributionInitCommand,
  runProducerInitFlow,
  trialRunProducer,
  writeAttributionBlock,
} from "./attribution-init.js";

/**
 * Parse `/df-init-semgrep` raw input (shared by all harnesses — each
 * passes its own argument shape). Bare wires when unwired and reports
 * when already wired; `--refresh` re-detects (tag, local rules) and
 * rewrites the check/producer lines of a wired block in place.
 * Quote-aware via `splitCommand`, same as `parseBaselineArgs`. The
 * bare command name is tolerated (some hosts include it in the raw
 * input); anything else throws a readable error.
 */
export function parseSemgrepInitArgs(rawInput: string): DfInitArgs {
  return parseInitArgs(rawInput, "df-init-semgrep");
}

/** Local rules locations, highest precedence first. First hit wins. */
export const SEMGREP_RULES_CANDIDATES = [
  ".semgrep/",
  ".semgrep.yaml",
  ".semgrep.yml",
  "semgrep.yaml",
  "semgrep.yml",
] as const;

import { SARIF_FORMAT } from "../scanners/formats.js";

/**
 * First rules location that exists under the directory (relative form
 * as written into `--config`), or null when the project has no local
 * rules. Directories count (`.semgrep/`); anything else must be a file.
 */
export async function detectSemgrepRules(directory: string): Promise<string | null> {
  for (const candidate of SEMGREP_RULES_CANDIDATES) {
    try {
      const stat = await fs.stat(join(directory, candidate));
      if (candidate.endsWith("/") ? stat.isDirectory() : stat.isFile()) {
        return candidate;
      }
    } catch {
      // Absent — try the next candidate.
    }
  }
  return null;
}

/**
 * `semgrep --version` through the host runner, in the target directory
 * so monorepo use probes the right environment. Never throws.
 */
export async function checkSemgrepBinary(
  directory: string,
  run: RunCommand,
): Promise<{ ok: true; version: string } | { ok: false; error: string }> {
  let result: CommandResult;
  try {
    result = await run(["semgrep", "--version"], {
      cwd: directory,
      timeout: TRIAL_RUN_TIMEOUT_SECONDS,
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (result.timedOut || result.exitCode !== 0) {
    const detail = result.timedOut ? "timed out" : `exit ${result.exitCode}`;
    const stderr = result.stderr.trim();
    return { ok: false, error: `semgrep --version ${detail}${stderr ? `: ${stderr}` : ""}` };
  }
  return { ok: true, version: result.stdout.trim() };
}

export interface SemgrepAttributionPlan {
  check: string;
  producer: string;
  format: typeof SARIF_FORMAT;
  rulesSource: string | null;
  releaseTag: string | null;
}

/**
 * Build the exact check/producer strings. `--error` on the check is
 * load-bearing (without it semgrep exits 0 and the producer never
 * runs); the producer flag matches the format. `--baseline-commit`
 * only when a tag was detected. Single shell-less commands —
 * the loader rejects chaining and `{files}`.
 */
export function buildSemgrepAttributionPlan(
  rulesSource: string | null,
  releaseTag: string | null,
): SemgrepAttributionPlan {
  const configs = ["--config auto", ...(rulesSource === null ? [] : [`--config ${rulesSource}`])];
  const baseline = releaseTag === null ? [] : [`--baseline-commit ${releaseTag}`];
  const configPart = configs.join(" ");
  const baselinePart = baseline.length > 0 ? ` ${baseline.join(" ")}` : "";
  return {
    check: `semgrep scan --error${baselinePart} ${configPart}`,
    producer: `semgrep scan --sarif --quiet${baselinePart} ${configPart}`,
    format: SARIF_FORMAT,
    rulesSource,
    releaseTag,
  };
}

/** Starter example rule per detected language. Null means no scaffold (note it instead). */
export async function starterRuleFor(
  language: string | null,
  directory: string,
): Promise<string | null> {
  let semgrepLanguage: string | null = null;
  switch (language) {
    case "python":
    case "ruby":
    case "php":
      semgrepLanguage = language;
      break;
    case "node": {
      // The detector only says "node" — a tsconfig means TypeScript rules.
      try {
        await fs.stat(join(directory, "tsconfig.json"));
        semgrepLanguage = "typescript";
      } catch {
        semgrepLanguage = "javascript";
      }
      break;
    }
    default:
      return null;
  }
  return [
    "rules:",
    "  - id: no-eval",
    "    message: eval() is banned here",
    "    severity: WARNING",
    `    languages: [${semgrepLanguage}]`,
    "    pattern: eval(...)",
    "",
  ].join("\n");
}

export type SemgrepAttributionWriteResult = AttributionWriteResult;

/** Merge the attribution block — semgrep front end over the shared writer. */
export async function writeSemgrepAttribution(
  directory: string,
  plan: SemgrepAttributionPlan,
  opts: { active: boolean; reason?: string },
): Promise<AttributionWriteResult> {
  return writeAttributionBlock(directory, plan, opts, "semgrep");
}

export { assertNativeShape } from "./attribution-init.js";

export type SemgrepAttributionState = AttributionBlockState;

/** Read the wired block — semgrep front end over the shared reader. */
export async function readSemgrepAttribution(
  directory: string,
): Promise<SemgrepAttributionState | undefined> {
  return readAttributionBlock(directory, "semgrep");
}

export type SemgrepRefreshResult = AttributionRefreshResult;

/** Re-sync a wired block — semgrep front end over the shared refresher. */
export async function refreshSemgrepAttribution(
  state: SemgrepAttributionState,
  plan: SemgrepAttributionPlan,
): Promise<SemgrepRefreshResult> {
  return refreshAttributionBlock(state, plan, "semgrep");
}

export type SemgrepTrialResult = AttributionTrialResult;

/** Trial-run the exact producer string — semgrep front end over the shared trial. */
export async function trialRunSemgrepProducer(
  directory: string,
  run: RunCommand,
  producer: string,
  opts: { timeout?: number; signal?: AbortSignal } = {},
): Promise<SemgrepTrialResult> {
  return trialRunProducer(directory, run, producer, SARIF_FORMAT, opts);
}

export type SemgrepInitOutcome = AttributionInitOutcome;

/** `git describe` newest reachable release tag, or null when git/tags are absent. Never throws. */
export async function detectReleaseTag(directory: string, run: RunCommand): Promise<string | null> {
  try {
    const result = await run(["git", "describe", "--tags", "--abbrev=0"], {
      cwd: directory,
      timeout: TRIAL_RUN_TIMEOUT_SECONDS,
    });
    if (result.exitCode !== 0 || result.timedOut) {
      return null;
    }
    const tag = result.stdout.trim();
    return tag === "" ? null : tag;
  } catch {
    return null;
  }
}

/**
 * Full deterministic flow: preconditions, detection, trial-run,
 * write (active or inert), starter rules, report. Writes nothing
 * unless both preconditions pass or the trial is cancelled. Never
 * throws on a failed trial — that is the inert-write path, not an
 * error. Shape failures throw a readable error (fix the config,
 * then re-run).
 *
 * With `refresh`, a wired block is re-synced instead of refused:
 * fresh detection is compared field-by-field and differing
 * check/producer/format lines are rewritten in place (findings and
 * comments untouched). A block already matching detection reports
 * current without a trial or a write; a failed trial leaves the
 * existing block untouched (fail closed — refresh never disarms an
 * active gate). Refresh on an unwired directory is plain init.
 */
export async function runSemgrepInit(
  directory: string,
  run: RunCommand,
  opts: { signal?: AbortSignal; refresh?: boolean } = {},
): Promise<SemgrepInitOutcome> {
  // Starter scaffold context: computed in precheck, consumed in
  // postWrite. Only semgrep scaffolds (local-rules onboarding).
  let scaffold: { rulesSource: string | null; language: string | null } | null = null;
  return runProducerInitFlow(directory, run, opts, {
    commandName: "df-init-semgrep",
    label: "semgrep",
    format: SARIF_FORMAT,
    precheck: async (dir, r) => {
      const binary = await checkSemgrepBinary(dir, r);
      if (!binary.ok) {
        return {
          ok: false as const,
          lines: [
            `df-init-semgrep: semgrep is not runnable (${binary.error}) — ` +
              "install it (`pip install semgrep` or `brew install semgrep`) and re-run. Nothing written.",
          ],
        };
      }
      const lines = [`semgrep ${binary.version}`];
      const questions: string[] = [];
      const { language } = detectProject(dir);
      const rulesSource = await detectSemgrepRules(dir);
      lines.push(
        rulesSource === null
          ? "Local rules: none found — registry only (`--config auto`)."
          : `Local rules: ${rulesSource} (layered after --config auto).`,
      );
      const releaseTag = await detectReleaseTag(dir, r);
      if (releaseTag === null) {
        questions.push(
          "No release tag detected — the producer scans without --baseline-commit. " +
            "Add `--baseline-commit <tag>` to both commands once you tag a release.",
        );
      } else {
        lines.push(`Baseline: --baseline-commit ${releaseTag}.`);
      }
      scaffold = { rulesSource, language };
      return {
        ok: true as const,
        lines,
        questions,
        plans: [buildSemgrepAttributionPlan(rulesSource, releaseTag)],
      };
    },
    postWrite: async (dir, _r, trialOk) => {
      if (scaffold?.rulesSource === null && trialOk) {
        return scaffoldStarter(dir, scaffold.language);
      }
      return [];
    },
  });
}

/**
 * Pre-trial writability check — semgrep front end over the shared check.
 */
export async function checkSemgrepWirable(directory: string): Promise<void> {
  return checkAttributionWirable(directory, "semgrep");
}

/**
 * Starter example rule, created only when the project has no local
 * rules and the trial passed. Never overwrites: an existing
 * `starter.yaml` is left untouched, and a scaffold failure degrades
 * to a warning line — the wiring already written stays valid.
 * Exported for direct unit tests (the exists-branch is a race guard
 * the full flow can barely reach).
 */
export async function scaffoldStarter(
  directory: string,
  language: string | null,
): Promise<string[]> {
  const starterPath = join(directory, ".semgrep", "starter.yaml");
  try {
    await fs.stat(starterPath);
    return ["Starter: .semgrep/starter.yaml already present — left untouched."];
  } catch {
    // Absent — scaffold below.
  }
  try {
    const starter = await starterRuleFor(language, directory);
    if (starter === null) {
      return [
        `Starter: skipped (no example rule for detected language ${language ?? "unknown"} — add your own under .semgrep/).`,
      ];
    }
    await fs.mkdir(join(directory, ".semgrep"), { recursive: true });
    await fs.writeFile(starterPath, starter, "utf8");
    return ["Starter: created .semgrep/starter.yaml (example rule — edit or delete)."];
  } catch (error) {
    return [
      `Starter: skipped (${error instanceof Error ? error.message : String(error)}) — add rules under .semgrep/ manually.`,
    ];
  }
}

/** Command deps — the shared shape minus the injected command identity. */
export type SemgrepInitCommandDeps = Omit<AttributionInitCommandDeps, "commandName" | "runFlow">;

/** Command executor — semgrep front end over the shared executor. */
export async function runSemgrepInitCommand(deps: SemgrepInitCommandDeps): Promise<boolean> {
  return runAttributionInitCommand({
    ...deps,
    commandName: "df-init-semgrep",
    runFlow: runSemgrepInit,
  });
}

/**
 * Flow registration: importing this module registers the semgrep flow
 * so adapters dispatch through the registry. The companion entry
 * side-effect-imports this module (plan 48 slice 2); the host loads
 * the companion before core so registration lands before adapter
 * setup runs.
 */
registerInitFlow({
  label: "semgrep",
  // SARIF, not JSON: logged-out `--json` redacts `extra.lines` to
  // "requires login" while `region.snippet` still carries the code
  // (proven 2026-12-11, semgrep 1.189.0).
  format: SARIF_FORMAT,
  helpLine:
    "Wire a Semgrep findings producer (attribution block, trial-run, brief; --refresh re-syncs)",
  parseArgs: parseSemgrepInitArgs,
  runCommand: runSemgrepInitCommand,
});
