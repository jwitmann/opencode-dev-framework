/**
 * Config loader for opencode-dev-framework.
 *
 * Implements the precedence, validation, and profile-default rules from
 * docs/plans/03-config-spec.md.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Document, isMap, isScalar, parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  armedAttributionEntries,
  attributionScopeContains,
  attributionScopeSegments,
  attributionScopesIntersect,
  normalizeAttributionScope,
} from "./attribution-selection.js";
import { normalizeCommandMap } from "./command-utils.js";
import type { AttributionConfig, Config, Profile, ProtectMode, ResolvedConfig } from "./types.js";

/**
 * Config file precedence, highest first. The first file found wins.
 * The neutral `.dev-framework.*` names are canonical; the
 * `.opencode-dev-framework.*` names stay readable so existing
 * deployments keep working without moving their config.
 */
export const CONFIG_FILE_PRECEDENCE = [
  ".dev-framework.yml",
  ".dev-framework.yaml",
  ".dev-framework.json",
  ".opencode-dev-framework.yml",
  ".opencode-dev-framework.yaml",
  ".opencode-dev-framework.json",
] as const;

/** Sensible default protected paths, used when `protect` is omitted. */
export const DEFAULT_PROTECT: string[] = [
  ".env",
  ".env.*",
  "**/.env",
  "**/.env.*",
  "**/node_modules/**",
  "**/vendor/**",
];

const commandMapSchema = z.union([z.string(), z.record(z.string(), z.string())]);

const acceptanceCheckSchema = z.object({
  name: z
    .string()
    .min(1, "acceptance check name must not be empty")
    .refine((s) => s.trim().length > 0, "acceptance check name must not be blank"),
  command: z
    .string()
    .min(1, "acceptance check command must not be empty")
    .refine((s) => s.trim().length > 0, "acceptance check command must not be blank"),
  timeout: z.number().positive("acceptance check timeout must be positive").optional(),
});

const acceptanceListSchema = z
  .array(acceptanceCheckSchema)
  .optional()
  .superRefine((checks, ctx) => {
    if (!checks) return;
    const seen = new Map<string, number>();
    checks.forEach((check, index) => {
      const first = seen.get(check.name);
      if (first !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: `duplicate acceptance check name "${check.name}" (first at index ${first})`,
          path: [index, "name"],
        });
      } else {
        seen.set(check.name, index);
      }
    });
  });

const attributionEntrySchema = z.object({
  name: z
    .string()
    .min(1, "attribution entry name must not be empty")
    .refine((s) => s.trim().length > 0, "attribution entry name must not be blank")
    .refine(
      (s) => !/^#\d+$/.test(s),
      "attribution entry name must not look like an index fallback (#<number>) — it would collide with unnamed entries' step names",
    )
    .optional(),
  scope: z
    .string()
    .min(1, "attribution entry scope must not be empty")
    .refine((s) => s.trim().length > 0, "attribution entry scope must not be blank")
    .optional(),
  findings: z.boolean().optional(),
  check: z.string().min(1).optional(),
  producer: z.string().min(1).optional(),
  // Open string by design (plan 42): core must not name companion
  // formats — the closed enum lives companion-side as its
  // registration contract. An unregistered value fails closed
  // regardless of what it is. Blank still refuses: an empty format
  // would silently evade the same-format grouping in overlap
  // validation below.
  format: z
    .string()
    .min(1, "attribution entry format must not be empty")
    .refine((s) => s.trim().length > 0, "attribution entry format must not be blank")
    .optional(),
});

const configSchema = z.object({
  profile: z.enum(["off", "advisory", "standard", "strict"]).optional(),
  commands: z
    .object({
      test: z.string().optional(),
      typecheck: z.string().optional(),
      format: commandMapSchema.optional(),
      lint: commandMapSchema.optional(),
      test_changed: z.string().optional(),
    })
    .optional(),
  protect: z.array(z.string()).optional(),
  protect_mode: z.enum(["warn", "deny"]).optional(),
  protect_off: z.boolean().optional(),
  gate: z
    .object({
      run_typecheck: z.boolean().optional(),
      run_tests: z.boolean().optional(),
      block_on_failure: z.boolean().optional(),
      skip_unchanged: z.boolean().optional(),
      scope: z.enum(["all", "changed"]).optional(),
      lint_changed: z.boolean().optional(),
      require_review: z.boolean().optional(),
      timeout: z.number().positive().optional(),
      max_blocks: z.number().int().positive().optional(),
      findings_budget: z.number().int().positive().optional(),
      ignore: z.array(z.string()).optional(),
      acceptance: acceptanceListSchema,
      baseline: z
        .object({
          file: z.string().min(1),
          checks: z.array(z.string()).min(1),
          stale: z.enum(["notify", "fail"]).optional(),
          prune: z.enum(["manual", "auto"]).optional(),
        })
        .optional(),
      attribution: z.union([attributionEntrySchema, z.array(attributionEntrySchema)]).optional(),
    })
    .optional(),
  preflight: z.union([z.array(z.string()), z.string()]).optional(),
  on_edit: z
    .object({
      format: z.boolean().optional(),
      lint: z.boolean().optional(),
    })
    .optional(),
  update: z
    .object({
      exclude: z.array(z.string()).optional(),
    })
    .optional(),
  exclude: z.array(z.string()).optional(),
  rules: z
    .union([
      z.array(z.string()),
      z.object({
        mode: z.enum(["replace", "append"]),
        files: z.array(z.string()),
      }),
    ])
    .optional(),
  style_guide: z.string().optional(),
  precommit: z.enum(["auto", "off"]).optional(),
});

/** Highest-precedence existing config path, or undefined when no
 * config file exists under any supported name. Writers use this so a
 * legacy-named deployment is edited in place instead of shadowed. */
export function existingConfigPath(directory: string): string | undefined {
  return findConfigFile(directory);
}

/** Newest mtime across all six supported config names; undefined when none exists. */
export function configMtimeMs(directory: string): number | undefined {
  let newest: number | undefined;
  for (const name of CONFIG_FILE_PRECEDENCE) {
    try {
      const mtimeMs = statSync(join(directory, name)).mtimeMs;
      if (newest === undefined || mtimeMs > newest) {
        newest = mtimeMs;
      }
    } catch {
      // name absent
    }
  }
  return newest;
}

/** Find the highest-precedence config file in a directory, if any. */
export function findConfigFile(directory: string): string | undefined {
  for (const name of CONFIG_FILE_PRECEDENCE) {
    const candidate = join(directory, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** Split a whitespace-separated glob string (or pass through an array). */
export function splitGlobs(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(String);
  }
  if (typeof value === "string") {
    return value.split(/\s+/).filter(Boolean);
  }
  return [];
}

function toBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "yes" || normalized === "1") {
      return true;
    }
    if (normalized === "false" || normalized === "no" || normalized === "0") {
      return false;
    }
  }
  return undefined;
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
}

/**
 * Map a flat-key YAML document onto the native config shape. Tried
 * whenever the native shape fails to validate (any `.yml`/`.yaml`
 * name); unknown keys are ignored. See the compatibility table in
 * docs/plans/03-config-spec.md.
 */
export function mapFlatConfig(flat: Record<string, unknown>): Config {
  const config: Config = {};
  const commands: NonNullable<Config["commands"]> = {};
  const gate: NonNullable<Config["gate"]> = {};
  const onEdit: NonNullable<Config["on_edit"]> = {};
  const formatByExt: Record<string, string> = {};
  const lintByExt: Record<string, string> = {};

  const assignCommand = (target: Record<string, string>, keyPrefix: string, value: unknown) => {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      for (const [ext, cmd] of Object.entries(value as Record<string, unknown>)) {
        target[ext] = String(cmd);
      }
      return true;
    }
    if (typeof value === "string") {
      commands[keyPrefix === "format" ? "format" : "lint"] = value;
      return true;
    }
    return false;
  };

  for (const [key, value] of Object.entries(flat)) {
    // Skip commented-out debris: an explicitly empty key parses as null
    // and must not coerce to a live value (`String(null)` → "null" as a
    // gate command, `splitGlobs(null)` → [] silently disabling protection).
    if (value === null || value === undefined) {
      continue;
    }
    if (key.startsWith("format.")) {
      const ext = key.slice("format.".length);
      formatByExt[ext.startsWith(".") ? ext : `.${ext}`] = String(value);
      continue;
    }
    if (key.startsWith("lint.")) {
      const ext = key.slice("lint.".length);
      lintByExt[ext.startsWith(".") ? ext : `.${ext}`] = String(value);
      continue;
    }
    switch (key) {
      case "profile":
        config.profile = value as Config["profile"];
        break;
      case "test":
        commands.test = String(value);
        break;
      case "typecheck":
        commands.typecheck = String(value);
        break;
      case "format":
        assignCommand(formatByExt, "format", value);
        break;
      case "lint":
        assignCommand(lintByExt, "lint", value);
        break;
      case "test_changed":
        commands.test_changed = String(value);
        break;
      case "format_on_edit":
        onEdit.format = toBoolean(value);
        break;
      case "lint_on_edit":
        onEdit.lint = toBoolean(value);
        break;
      case "gate_run_typecheck":
        gate.run_typecheck = toBoolean(value);
        break;
      case "gate_run_tests":
        gate.run_tests = toBoolean(value);
        break;
      case "gate_block_on_failure":
        gate.block_on_failure = toBoolean(value);
        break;
      case "gate_skip_unchanged":
        gate.skip_unchanged = toBoolean(value);
        break;
      case "gate_scope":
        gate.scope = value === "changed" ? "changed" : value === "all" ? "all" : undefined;
        break;
      case "gate_lint_changed":
        gate.lint_changed = toBoolean(value);
        break;
      case "gate_require_review":
        gate.require_review = toBoolean(value);
        break;
      case "gate_timeout":
        gate.timeout = toNumber(value);
        break;
      case "gate_max_blocks":
        gate.max_blocks = toNumber(value);
        break;
      case "gate_findings_budget":
        gate.findings_budget = toNumber(value);
        break;
      case "gate_ignore":
        gate.ignore = splitGlobs(value);
        break;
      case "protect_off":
        config.protect_off = toBoolean(value);
        break;
      case "protect_mode":
        config.protect_mode = value as ProtectMode;
        break;
      case "protect":
        config.protect = splitGlobs(value);
        break;
      case "update_exclude":
        config.update = { exclude: splitGlobs(value) };
        break;
      case "exclude":
        config.exclude = splitGlobs(value);
        break;
      case "rules":
        config.rules = { mode: "replace", files: splitGlobs(value) };
        break;
      case "style_guide":
        config.style_guide = String(value);
        break;
      case "precommit":
        config.precommit = value === "auto" || value === true ? "auto" : "off";
        break;
      case "preflight":
        if (Array.isArray(value)) {
          config.preflight = value.map(String).filter((t) => t.trim() !== "");
        } else if (typeof value === "string") {
          config.preflight = value
            .split("\n")
            .map((t) => t.trim())
            .filter((t) => t !== "" && !t.startsWith("#"));
        }
        break;
      default:
        // Unknown flat keys are ignored for forward compatibility.
        break;
    }
  }

  if (Object.keys(formatByExt).length > 0) {
    commands.format = formatByExt;
  }
  if (Object.keys(lintByExt).length > 0) {
    commands.lint = lintByExt;
  }
  if (Object.keys(commands).length > 0) {
    config.commands = commands;
  }
  if (Object.values(gate).some((v) => v !== undefined)) {
    config.gate = gate;
  }
  if (Object.values(onEdit).some((v) => v !== undefined)) {
    config.on_edit = onEdit;
  }
  return config;
}

interface ProfileDefaults {
  protect_mode: ProtectMode;
  block_on_failure: boolean;
  lint_changed: boolean;
  on_edit_format: boolean;
  on_edit_lint: boolean;
}

function profileDefaults(profile: Profile): ProfileDefaults {
  return {
    protect_mode: profile === "advisory" ? "warn" : "deny",
    block_on_failure: profile === "standard" || profile === "strict",
    lint_changed: profile === "strict",
    on_edit_format: profile !== "off",
    on_edit_lint: profile !== "off",
  };
}

/**
 * Apply profile defaults to a validated raw config. Explicit config keys
 * always override profile defaults.
 */
export function resolveConfig(raw: Config, configPath?: string): ResolvedConfig {
  const profile: Profile = raw.profile ?? (configPath ? "standard" : "off");
  const defaults = profileDefaults(profile);
  const resolved: ResolvedConfig = {
    profile,
    configPath,
    commands: raw.commands ?? {},
    protect: raw.protect ?? DEFAULT_PROTECT,
    protect_mode: raw.protect_mode ?? defaults.protect_mode,
    protect_off: raw.protect_off ?? false,
    gate: {
      run_typecheck: raw.gate?.run_typecheck ?? true,
      run_tests: raw.gate?.run_tests ?? true,
      block_on_failure: raw.gate?.block_on_failure ?? defaults.block_on_failure,
      skip_unchanged: raw.gate?.skip_unchanged ?? true,
      scope: raw.gate?.scope ?? "all",
      lint_changed: raw.gate?.lint_changed ?? defaults.lint_changed,
      require_review: raw.gate?.require_review ?? profile !== "off",
      timeout: raw.gate?.timeout,
      max_blocks: raw.gate?.max_blocks ?? 3,
      findings_budget: raw.gate?.findings_budget ?? 10,
      ignore: raw.gate?.ignore ?? [],
      acceptance: raw.gate?.acceptance ?? [],
      baseline:
        raw.gate?.baseline === undefined
          ? undefined
          : {
              ...raw.gate.baseline,
              stale: raw.gate.baseline.stale ?? "notify",
              prune: raw.gate.baseline.prune ?? "manual",
            },
      attribution: normalizeAttribution(raw.gate?.attribution),
    },
    on_edit: {
      format: raw.on_edit?.format ?? defaults.on_edit_format,
      lint: raw.on_edit?.lint ?? defaults.on_edit_lint,
    },
    update: {
      exclude: raw.update?.exclude ?? [],
    },
    exclude: raw.exclude ?? [],
    rules: Array.isArray(raw.rules) ? { mode: "replace", files: raw.rules } : raw.rules,
    style_guide: raw.style_guide,
    precommit: raw.precommit ?? "off",
    preflight: raw.preflight ?? [],
  };
  assertBaselineChecks(resolved);
  assertAttributionConfig(resolved);
  return resolved;
}

function assertBaselineChecks(config: ResolvedConfig): void {
  const checks = config.gate.baseline?.checks;
  if (checks?.some((check) => check !== "lint")) {
    throw new Error(
      'gate.baseline.checks: only "lint" is supported in v1 ' +
        "(test/typecheck baselining needs separate approval — plan 36).",
    );
  }
}

type AttributionInput = AttributionConfig | AttributionConfig[] | undefined;

/**
 * Normalize the raw attribution input (plan 49 slice 1): a single
 * map becomes a one-entry list with no scope — absent scope means
 * unconditional, preserving the pre-list behavior exactly. Entry
 * `name` defaults to the normalized `scope`; `format` defaults to
 * the interchange convention. An empty list is absent (feature off).
 */
function normalizeAttribution(
  input: AttributionInput,
): NonNullable<ResolvedConfig["gate"]["attribution"]> | undefined {
  if (input === undefined) return undefined;
  const list = Array.isArray(input) ? input : [input];
  if (list.length === 0) return undefined;
  return list.map((entry) => {
    // Scope grammar refusal binds armed entries only: an inert
    // entry never runs, so retaining one with a stale or malformed
    // scope must not brick load (the §2 contract the duplicate/
    // overlap checks already honor). Its raw scope is preserved;
    // arming it later re-runs this refusal with the load error.
    let scope: string | undefined;
    if (entry.findings === true) {
      scope = normalizeAttributionScope(entry.scope);
    } else {
      try {
        scope = normalizeAttributionScope(entry.scope);
      } catch {
        scope = entry.scope;
      }
    }
    const name = entry.name ?? scope;
    return {
      ...(name !== undefined ? { name } : {}),
      ...(scope !== undefined ? { scope } : {}),
      findings: entry.findings ?? false,
      check: entry.check,
      producer: entry.producer,
      // Default documents the interchange convention (plan 42): an
      // unregistered value fails closed regardless of what it is, so
      // the default is a convention, not a built-in.
      format: entry.format ?? "sarif",
    };
  });
}

function assertAttributionConfig(config: ResolvedConfig): void {
  const entries = config.gate.attribution;
  if (entries === undefined) return;
  // Per-entry inner validation (generalized from the single-block
  // assert): armed entries need check + producer, and neither may
  // carry {files} — scanners scope themselves.
  entries.forEach((entry, index) => {
    if (entry.findings !== true) return;
    for (const key of ["check", "producer"] as const) {
      if (entry[key] === undefined) {
        throw new Error(
          `gate.attribution[${index}].${key} is required when gate.attribution[${index}].findings is true. ` +
            `Declare the verdict command (${key === "check" ? "check" : "structured feed"}) or set findings: false.`,
        );
      }
    }
    for (const key of ["check", "producer"] as const) {
      if (entry[key]?.includes("{files}") === true) {
        throw new Error(
          `gate.attribution[${index}].${key} must not contain {files} — the scanner always runs full-tree ` +
            `and attribution scopes the findings; per-file substitution would silently narrow the scan.`,
        );
      }
    }
  });
  // Duplicate names refuse at load: the name is the key namespace,
  // so a collision would merge two blocks' keys silently. Structural
  // refusals cover armed entries only — an inert (findings: false)
  // block never runs or reports, so retaining one must not brick
  // config load.
  const seenNames = new Map<string, number>();
  entries.forEach((entry, index) => {
    if (entry.findings !== true || entry.name === undefined) return;
    const first = seenNames.get(entry.name);
    if (first !== undefined) {
      throw new Error(
        `duplicate attribution entry name "${entry.name}" ` +
          `(gate.attribution[${first}] and gate.attribution[${index}]). ` +
          `Entry names namespace finding keys — rename one entry.`,
      );
    }
    seenNames.set(entry.name, index);
  });
  // Effective step identity must also be unique among armed
  // entries: the gate names a nameless unconditional entry by its
  // armed index (`attribution:#<n>`), which can collide with a
  // scope-derived name (a scope literally "#1"). Step lookups key
  // off that identity, so a collision cross-fires check results.
  const seenSteps = new Map<string, number>();
  let armedIndex = 0;
  entries.forEach((entry, index) => {
    if (entry.findings !== true) return;
    const effective = entry.name ?? `#${armedIndex}`;
    armedIndex += 1;
    const first = seenSteps.get(effective);
    if (first !== undefined) {
      throw new Error(
        `duplicate attribution step name "${effective}" ` +
          `(gate.attribution[${first}] and gate.attribution[${index}]). ` +
          `Step names key gate reporting — give one entry an explicit name.`,
      );
    }
    seenSteps.set(effective, index);
  });
  // Structural refusals within one translator (format), armed
  // entries only: exact duplicates would double-report identically,
  // and scopes that intersect without containment would
  // double-report the intersection. Nesting passes — innermost-wins
  // will resolve it at runtime (plan 49 slices 2–3); until then the
  // first armed entry drives the fold.
  for (let left = 0; left < entries.length; left++) {
    for (let right = left + 1; right < entries.length; right++) {
      const a = entries[left];
      const b = entries[right];
      if (
        a === undefined ||
        b === undefined ||
        a.findings !== true ||
        b.findings !== true ||
        a.format !== b.format
      ) {
        continue;
      }
      if (a.scope === b.scope && a.producer !== undefined && a.producer === b.producer) {
        throw new Error(
          `gate.attribution[${left}] and gate.attribution[${right}] are exact duplicates ` +
            `(same scope, format "${a.format ?? "sarif"}", and producer) — ` +
            `remove one; identical blocks would double-report every finding.`,
        );
      }
      const aSegments = attributionScopeSegments(a.scope);
      const bSegments = attributionScopeSegments(b.scope);
      if (
        attributionScopesIntersect(aSegments, bSegments) &&
        !attributionScopeContains(aSegments, bSegments) &&
        !attributionScopeContains(bSegments, aSegments)
      ) {
        throw new Error(
          `gate.attribution[${left}] scope "${a.scope ?? "(unconditional)"}" partially overlaps ` +
            `gate.attribution[${right}] scope "${b.scope ?? "(unconditional)"}" for format "${a.format ?? "sarif"}" — ` +
            `the intersection would be double-reported. Nest one scope inside the other or make them disjoint.`,
        );
      }
    }
  }
}

/**
 * Static "meaningful check" predicate for `/df-goal` (plan §3.3).
 *
 * A verified goal must imply deterministic evidence where none would exist
 * otherwise, so `/df-goal` refuses to delegate when the resolved
 * configuration provides no real completion check at all. A check counts
 * only when its step would actually run — a `run_*` flag with no command
 * behind it produces a skipped step, which is vacuous. The review check
 * runs in the harness (`reviewMissing`), not in `runGate`, but counts all
 * the same. Users wanting a purely semantic objective use native `/goal`
 * directly.
 */
export function hasMeaningfulChecks(config: ResolvedConfig): boolean {
  const gate = config.gate;
  if (!gate) return false;
  if (gate.require_review) return true;
  if (gate.acceptance.length > 0) return true;
  if (gate.run_typecheck && config.commands.typecheck !== undefined) return true;
  if (gate.run_tests) {
    const template = gate.scope === "changed" ? config.commands.test_changed : config.commands.test;
    if (template !== undefined) return true;
  }
  if (gate.lint_changed) {
    // Same resolution as the gate's per-file lint (lint.ts): a plain string
    // is the default command, a record holds default and/or per-extension
    // overrides. Any configured command counts as meaningful here — the
    // per-file skip (excluded path, unmatched extension) is decided at
    // gate time with the file list this static check does not have.
    const { default: defaultLint, byExtension } = normalizeCommandMap(config.commands.lint);
    if (defaultLint !== undefined || Object.keys(byExtension).length > 0) {
      return true;
    }
  }
  // Finding attribution (plan 41): the check step runs a real command,
  // so it counts — but only when enabled (disabled runs nothing).
  if (armedAttributionEntries(gate.attribution).length > 0) {
    return true;
  }
  return false;
}

export type ConfigEnforceability = { ok: true } | { ok: false; error: string };

/**
 * Enforceability bar shared by `/df-goal` and init validation (plan 15):
 * a blocking profile plus at least one meaningful check. Every failure
 * names the exact cause and points at the alternatives. The native-`/goal`
 * availability check stays in `checkGoalAvailability` (`src/core/goal.ts`) —
 * this is the config half only, so agent-drafted configs can be validated
 * without a live core.
 */
export function checkConfigEnforceable(config: ResolvedConfig): ConfigEnforceability {
  if (config.profile === "off") {
    return {
      ok: false,
      error:
        'Cannot start a verified goal: profile is "off", so verification would be vacuous. ' +
        "Enable a blocking profile (standard or strict), or use native /goal directly " +
        "for an unverified objective.",
    };
  }
  if (!config.gate?.block_on_failure) {
    const found = config.gate?.block_on_failure;
    return {
      ok: false,
      error:
        `Cannot start a verified goal: gate.block_on_failure is ${String(found)}, ` +
        "but /df-goal requires it to be true. Advisory mode must not gain a blocking " +
        "side channel through /df-goal. Enable a blocking profile (standard or strict), " +
        "or use native /goal directly.",
    };
  }
  if (!hasMeaningfulChecks(config)) {
    return {
      ok: false,
      error:
        "Cannot start a verified goal: the resolved configuration provides no meaningful " +
        "completion check (no typecheck/test command, no changed-file lint, no acceptance " +
        "commands, no attribution check, and no review requirement). Configure at least one check, or use native " +
        "/goal directly for a purely semantic objective.",
    };
  }
  return { ok: true };
}

function validateConfig(data: unknown, configPath: string): Config {
  const result = configSchema.safeParse(data);
  if (!result.success) {
    // A failed union (attribution map|list, rules, preflight) reports
    // one `invalid_union` issue with the branch errors nested inside;
    // surface those so the entry index and field survive into the
    // message instead of a bare path.
    const lines: string[] = [];
    for (const issue of result.error.issues) {
      const nested = (
        issue as {
          errors?: Array<{ issues: Array<{ path: Array<string | number>; message: string }> }>;
        }
      ).errors;
      if (nested !== undefined && nested.length > 0) {
        for (const branch of nested) {
          for (const sub of branch.issues) {
            lines.push(`  - ${[...issue.path, ...sub.path].join(".") || "(root)"}: ${sub.message}`);
          }
        }
      } else {
        lines.push(`  - ${issue.path.join(".") || "(root)"}: ${issue.message}`);
      }
    }
    throw new Error(`Invalid configuration in ${configPath}:\n${lines.join("\n")}`);
  }
  const config = result.data;
  // Normalize the preflight union to a plain string list.
  const preflight =
    typeof config.preflight === "string"
      ? config.preflight
          .split("\n")
          .map((t) => t.trim())
          .filter((t) => t !== "")
      : config.preflight;
  return { ...config, preflight };
}

const configCache = new Map<string, ResolvedConfig>();

/** Keys that only exist in the native config shape (the flat mapper
 * drops them). Their presence means the document is attempting native
 * shape — see selectConfigRecord below. Scalar keys (`profile`,
 * `protect`, `protect_mode`, `exclude`, `preflight`, ...) are
 * dual-shape — the flat mapper handles both forms — as are
 * string/array `rules` (only the `{ mode, files }` object form counts
 * as native here). */
const NATIVE_OBJECT_KEYS: ReadonlyArray<string> = ["commands", "gate", "on_edit", "update"];

/**
 * Document-level native-shape sniff, mirroring `selectConfigRecord`
 * below: a parsed YAML document counts as native when any
 * NATIVE_OBJECT_KEYS entry is present with a non-null value (the loader
 * filters nulls, so commented-out `key:` debris must not count) or
 * `rules:` is the `{ mode, files }` object form. This is the single
 * source of truth for the shape decision — writers (`installer.ts`
 * gate ignores, `semgrep-init.ts` attribution) must call this instead
 * of hand-copying the key list, so a new native key can never drift
 * one call site into misclassification again.
 */
export function docHasNativeKeys(doc: Document): boolean {
  const live = (key: string): boolean => {
    const node = doc.get(key, true);
    return node !== undefined && node !== null && !(isScalar(node) && node.value == null);
  };
  return NATIVE_OBJECT_KEYS.some(live) || isMap(doc.get("rules", true));
}

/** Keys the native schema strips but the flat mapper honors: present
 * alongside a native key, they would be silently dropped. */
const FLAT_ONLY_KEYS: ReadonlySet<string> = new Set([
  "test",
  "typecheck",
  "format",
  "lint",
  "test_changed",
  "format_on_edit",
  "lint_on_edit",
  "gate_run_typecheck",
  "gate_run_tests",
  "gate_block_on_failure",
  "gate_skip_unchanged",
  "gate_scope",
  "gate_lint_changed",
  "gate_require_review",
  "gate_timeout",
  "gate_max_blocks",
  "gate_findings_budget",
  "gate_ignore",
  "update_exclude",
]);

function isFlatDottedKey(key: string): boolean {
  return key.startsWith("format.") || key.startsWith("lint.");
}

/** Select the document validateConfig will check: native shape when the
 * document uses native-only keys, flat mapping otherwise. Null-valued
 * keys (commented-out YAML debris) count as absent for sniffing. A
 * document mixing both shapes fails loudly naming the dropped flat
 * keys, instead of silently running a different gate than written.
 * Either name accepts either shape; JSON stays native-only. */
function selectConfigRecord(configPath: string, asRecord: Record<string, unknown>): unknown {
  const keys = Object.keys(asRecord).filter(
    (key) => asRecord[key] !== null && asRecord[key] !== undefined,
  );
  if (configPath.endsWith(".json")) {
    return asRecord;
  }
  const nativeHit =
    NATIVE_OBJECT_KEYS.some((key) => keys.includes(key)) ||
    (typeof asRecord.rules === "object" &&
      asRecord.rules !== null &&
      !Array.isArray(asRecord.rules));
  if (!nativeHit) {
    return mapFlatConfig(asRecord);
  }
  const dropped = keys.filter((key) => FLAT_ONLY_KEYS.has(key) || isFlatDottedKey(key));
  if (dropped.length > 0) {
    throw new Error(
      `Invalid configuration in ${configPath}: mixes native and flat keys ` +
        `(flat keys ${dropped.join(", ")} are ignored when native keys are present). ` +
        `Move them into commands:/gate:/on_edit: or drop the native keys to use flat shape.`,
    );
  }
  return asRecord;
}

/** Clear the per-session config cache (mainly for tests). */
export function clearConfigCache(): void {
  configCache.clear();
}

/**
 * Load and resolve the config for a project directory. Results are cached
 * per directory for the lifetime of the session.
 */
export function loadConfig(directory: string): ResolvedConfig {
  const cached = configCache.get(directory);
  if (cached) {
    return cached;
  }

  const configPath = findConfigFile(directory);
  let resolved: ResolvedConfig;
  if (!configPath) {
    resolved = resolveConfig({});
  } else {
    const parsed: unknown = parseYaml(readFileSync(configPath, "utf8"));
    const asRecord =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    // Shape-sniffed: native keys validate natively, flat keys map over.
    // Either name accepts either shape.
    resolved = resolveConfig(
      validateConfig(selectConfigRecord(configPath, asRecord), configPath),
      configPath,
    );
  }

  configCache.set(directory, resolved);
  return resolved;
}
