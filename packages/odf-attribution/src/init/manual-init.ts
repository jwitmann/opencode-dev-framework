/**
 * Shared `/df-init-manual` flow: wire a user-declared attribution
 * entry into `.dev-framework.yml` (plan 49 slice 5). The operator
 * supplies the scope/check/producer/format quadruple — the flow
 * discovers and guesses nothing. It trial-runs the exact producer
 * string through the real translator for the declared format, then
 * writes the block active on pass and inert (`findings: false` with
 * the reason as a comment) on failure, exactly like the detection
 * flows. This is the wiring path for every producer shape without a
 * discovery rule — projects whose build system (a Makefile above
 * all) already carries the duties declare their check there and
 * point the producer at whatever emits findings in a registered
 * format.
 *
 * `--refresh` re-declares: the same quadruple is re-supplied,
 * re-trialed, and re-synced into the wired entry; a format differing
 * from the wired entry's refuses before the trial producer runs
 * (the shared flow's declared-entry ownership rule) and a failed
 * trial leaves the existing block untouched. Declared refresh
 * matches by entry identity and preserves every other wired entry —
 * a declaration enumerates one entry, never a rediscovery.
 *
 * A fresh declaration against an already-wired config refuses
 * loudly unless the declared quadruple exactly matches a wired
 * entry (the idempotent re-run) — `--refresh` is the converge path.
 *
 * Unlike its siblings this front end has no detection step to wrap;
 * the thin `runManualInitCommand` wrapper below mirrors the sibling
 * command shape so every host registers the four flows uniformly.
 *
 * The producer-agnostic machinery (block read/write/refresh,
 * trial-run, command executor) lives in `attribution-init.ts`; this
 * module is the manual front end over it.
 */

import type { ManualAttributionArgs } from "opencode-dev-framework/dist/core/attribution.js";
import { registerInitFlow } from "opencode-dev-framework/dist/core/attribution.js";
import { normalizeAttributionScope } from "opencode-dev-framework/dist/core/attribution-selection.js";
import { splitCommand } from "opencode-dev-framework/dist/core/command-utils.js";
import type { RunCommand } from "opencode-dev-framework/dist/core/host.js";
import {
  ESLINT_JSON_FORMAT,
  SARIF_FORMAT,
  SARIF_SANITIZED_FORMAT,
  SEMGREP_JSON_FORMAT,
  SEMGREP_JSON_SANITIZED_FORMAT,
  TSC_FORMAT,
} from "../scanners/formats.js";
import {
  type AttributionInitCommandDeps,
  type AttributionInitOutcome,
  type AttributionPlan,
  attributionEntryLabel,
  canonicalAttributionScope,
  readAttributionBlocks,
  runAttributionInitCommand,
  runProducerInitFlow,
} from "./attribution-init.js";

const USAGE =
  '/df-init-manual --check "<command>" --producer "<command>" --format <key> [--scope <dir>] [--refresh]';

const VALUE_FLAGS = ["--check", "--producer", "--format", "--scope"] as const;

/**
 * The value-flag set external splitters (`bin/df` argv handling)
 * consume alongside the parser — exported so the CLI never grows a
 * second copy of the flag list that drifts from this parser.
 */
export const MANUAL_VALUE_FLAGS: readonly string[] = VALUE_FLAGS;

/**
 * Parse `/df-init-manual` raw input (shared by all harnesses — each
 * passes its own argument shape). Quote-aware via `splitCommand`, so
 * `--check "make check"` stays one token. The bare command name is
 * tolerated (some hosts include it in the raw input); unknown flags,
 * duplicates, missing values, and missing required flags throw a
 * readable error.
 */
export function parseManualInitArgs(rawInput: string): {
  refresh: boolean;
  manual: ManualAttributionArgs;
} {
  return parseManualInitArgTokens(splitCommand(rawInput));
}

/**
 * Token-level parse — the one parser every surface shares (`bin/df`
 * passes argv tokens directly, preserving quoted multi-word values
 * a re-join would break).
 */
export function parseManualInitArgTokens(input: string[]): {
  refresh: boolean;
  manual: ManualAttributionArgs;
} {
  const tokens = [...input];
  if (tokens[0] === "df-init-manual") tokens.shift();
  let refresh = false;
  const values = new Map<string, string>();
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    if (token === "--refresh") {
      refresh = true;
      continue;
    }
    if (!(VALUE_FLAGS as readonly string[]).includes(token)) {
      throw new Error(`Unexpected /df-init-manual argument "${token}". Usage: ${USAGE}`);
    }
    if (values.has(token)) {
      throw new Error(`Duplicate ${token} in /df-init-manual arguments. Usage: ${USAGE}`);
    }
    const value = tokens[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${token} requires a value. Usage: ${USAGE}`);
    }
    if (value.trim() === "") {
      throw new Error(`${token} requires a non-empty value. Usage: ${USAGE}`);
    }
    values.set(token, value);
    i += 1;
  }
  for (const required of ["--check", "--producer", "--format"] as const) {
    if (!values.has(required)) {
      throw new Error(`/df-init-manual requires ${required}. Usage: ${USAGE}`);
    }
  }
  const scope = values.get("--scope");
  return {
    refresh,
    manual: {
      check: values.get("--check") as string,
      producer: values.get("--producer") as string,
      format: values.get("--format") as string,
      ...(scope === undefined ? {} : { scope }),
    },
  };
}

/** The declared quadruple as a shared-flow plan (scope only when declared). */
export function buildManualAttributionPlan(manual: ManualAttributionArgs): AttributionPlan {
  return {
    check: manual.check,
    producer: manual.producer,
    format: manual.format,
    ...(manual.scope === undefined ? {} : { scope: manual.scope }),
  };
}

/**
 * Full deterministic flow: translator precondition, declaration
 * echo, trial-run, write (active or inert), report — the shared
 * skeleton over the declared plan. Writes nothing unless the
 * preconditions pass. Never throws on a failed trial — that is the
 * inert-write path, not an error. Shape failures throw a readable
 * error (fix the config, then re-run).
 *
 * With `refresh`, the wired entry is re-synced from the re-declared
 * quadruple; a failed trial leaves the existing block untouched
 * (fail closed — refresh never disarms an active gate). Refresh on
 * an unwired directory is plain init.
 */
export async function runManualInit(
  directory: string,
  run: RunCommand,
  opts: { signal?: AbortSignal; refresh?: boolean; manual?: ManualAttributionArgs } = {},
): Promise<AttributionInitOutcome> {
  const manual = opts.manual;
  if (manual === undefined) {
    return {
      clean: true,
      handoff: true,
      lines: [
        `df-init-manual: no declaration supplied — the manual flow wires exactly what you declare and nothing is discovered. Usage: ${USAGE}. Nothing written.`,
      ],
      questions: [],
    };
  }
  const plan = buildManualAttributionPlan(manual);
  return runProducerInitFlow(directory, run, opts, {
    commandName: "df-init-manual",
    label: "manual",
    format: manual.format,
    declared: true,
    translatorMissingLines: (format) => [
      `df-init-manual: no translator is registered for format \`${format}\` — ` +
        `formats come from the installed companion (${[SARIF_FORMAT, SARIF_SANITIZED_FORMAT, SEMGREP_JSON_FORMAT, SEMGREP_JSON_SANITIZED_FORMAT, ESLINT_JSON_FORMAT, TSC_FORMAT].join(", ")}); ` +
        "check the spelling and re-run. Nothing written.",
    ],
    precheck: async () => {
      // Load-grammar validation BEFORE the trial (review batch A):
      // the manual front end is the one place operator strings go
      // straight to disk, and a scope/check the loader would refuse
      // (`..`/absolute/glob-class scope, `{files}` substitution)
      // must never be written — an unloadable file bricks every
      // later load until hand-edited. The scope is normalized once
      // here so the plan, the identity compares, and the written
      // entry all share the canonical form the loader produces.
      for (const key of ["check", "producer"] as const) {
        if (manual[key].includes("{files}")) {
          return {
            ok: false as const,
            lines: [
              `df-init-manual: --${key} must not contain {files} — scanners scope themselves; per-file substitution would silently narrow the scan. Nothing written.`,
            ],
          };
        }
      }
      let normalizedScope: string | undefined;
      try {
        normalizedScope = normalizeAttributionScope(manual.scope);
      } catch (error) {
        return {
          ok: false as const,
          lines: [
            `df-init-manual: ${error instanceof Error ? error.message : String(error)} Nothing written.`,
          ],
        };
      }
      if (normalizedScope === undefined) {
        delete plan.scope;
      } else {
        plan.scope = normalizedScope;
      }
      // Fresh declaration against an already-wired config: only an
      // exact quadruple match is the idempotent re-run; anything
      // else refuses loudly (the shared writer would silently skip).
      if (opts.refresh !== true) {
        const wired = await readAttributionBlocks(directory, "manual");
        if (wired !== undefined && wired.entries.length > 0) {
          const exact = wired.entries.some(
            (entry) =>
              entry.check === plan.check &&
              entry.producer === plan.producer &&
              entry.format === plan.format &&
              canonicalAttributionScope(entry.scope) === canonicalAttributionScope(plan.scope),
          );
          if (!exact) {
            const existing = wired.entries.map((entry) => attributionEntryLabel(entry)).join(", ");
            return {
              ok: false as const,
              lines: [
                `df-init-manual: gate.attribution is already wired (${existing}) — nothing written. ` +
                  "Re-run with --refresh to re-sync the declared entry, or remove the existing block to declare fresh.",
              ],
            };
          }
        }
      }
      return {
        ok: true as const,
        lines: [
          `manual declaration: format ${manual.format}` +
            (manual.scope === undefined ? " (unscoped)" : `, scope ${manual.scope}`),
          `check: ${manual.check}`,
          `producer: ${manual.producer}`,
        ],
        questions: [],
        plans: [plan],
      };
    },
  });
}

/** Command deps — the shared shape minus the injected command identity. */
export type ManualInitCommandDeps = Omit<AttributionInitCommandDeps, "commandName" | "runFlow">;

/** Command executor — manual front end over the shared executor. */
export async function runManualInitCommand(deps: ManualInitCommandDeps): Promise<boolean> {
  return runAttributionInitCommand({
    ...deps,
    commandName: "df-init-manual",
    runFlow: runManualInit,
  });
}

/**
 * Flow registration: importing this module registers the manual flow
 * so adapters dispatch through the registry. The companion entry
 * side-effect-imports this module (plan 48 slice 2); registration
 * lands whenever the companion loads — adapters resolve the flow at
 * invoke time (plan 53), so load order is irrelevant. The registered `format` is a placeholder — the manual
 * flow's translator key comes from the declared args, never from
 * this registration.
 */
registerInitFlow({
  label: "manual",
  format: "manual",
  helpLine:
    "Wire a manually declared attribution entry (--scope/--check/--producer/--format, trial-run, brief; --refresh re-syncs)",
  parseArgs: parseManualInitArgs,
  runCommand: runManualInitCommand,
});
