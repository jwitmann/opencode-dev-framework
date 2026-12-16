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
 * Scope is pinned with `-p`: trial and gate run the same tsconfig
 * project, unlike bare `tsc --noEmit` (scope discovered from the
 * cwd, like eslint's `.`), so they cannot disagree on scope. A tree
 * with more than one tsconfig project
 * (per-package typechecks in a monorepo) wires one `-p`-pinned block
 * per project as an attribution list (plan 49 slice 4) — each entry
 * named by its project path and scoped to its directory (the root
 * project stays unscoped: innermost-wins hands member files to the
 * member blocks). A single-project tree keeps the pre-list shape
 * exactly: one unscoped entry, no name, no scope.
 *
 * The producer-agnostic machinery (block read/write/refresh,
 * trial-run, command executor) lives in `attribution-init.ts`; this
 * module is the tsc front end over it.
 */

import type { Dirent } from "node:fs";
import { promises as fs } from "node:fs";
import { join, posix } from "node:path";
import { registerInitFlow } from "opencode-dev-framework/dist/core/attribution.js";
import { compileGlobMatchers } from "opencode-dev-framework/dist/core/command-utils.js";
import { type DfInitArgs, parseInitArgs } from "opencode-dev-framework/dist/core/commands.js";
import { loadConfig } from "opencode-dev-framework/dist/core/config.js";
import type { RunCommand } from "opencode-dev-framework/dist/core/host.js";
import { TSC_FORMAT } from "../scanners/formats.js";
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
  readAttributionBlocks,
  refreshAttributionBlock,
  refreshAttributionBlocks,
  runAttributionInitCommand,
  runProducerInitFlow,
  trialRunProducer,
  writeAttributionBlock,
  writeAttributionBlocks,
} from "./attribution-init.js";

/**
 * Parse `/df-init-tsc` raw input (shared by all harnesses — each
 * passes its own argument shape). Bare wires when unwired and reports
 * when already wired; `--refresh` re-detects (tsconfig, tsc prefix)
 * and rewrites the check/producer lines of a wired block in place.
 * Quote-aware via `splitCommand`, same as `parseBaselineArgs`. The
 * bare command name is tolerated (some hosts include it in the raw
 * input); anything else throws a readable error.
 */
export function parseTscInitArgs(rawInput: string): DfInitArgs {
  return parseInitArgs(rawInput, "df-init-tsc");
}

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
 * Every tsconfig project visible from the directory: the root
 * `tsconfig.json`, root `tsconfig.*.json` siblings, and the same for
 * each declared workspace package. Relative POSIX paths, sorted,
 * deduplicated. Every project found becomes its own `-p`-pinned
 * attribution block (plan 49 slice 4).
 *
 * Workspace membership comes from the root `package.json`
 * (`workspaces` array or `{ packages: [...] }` object form); any
 * other shape — absent, unreadable, or unparseable — means root only,
 * never a throw. Walk depth is bounded by the deepest pattern
 * (`**` patterns walk to a fixed cap — a globstar has no natural
 * depth, and trusting its segment count would silently miss nested
 * projects); dot-directories plus `node_modules` are never traversed.
 * Tsconfigs outside the declared workspaces are not projects for this
 * purpose: nothing declares them a separate typecheck.
 *
 * Configs that only serve as `extends` bases are not projects either:
 * a discovered config extended by another discovered config is shared
 * options, not an independent typecheck (counting it would wire a
 * phantom `-p` block for base-plus-main single-project trees).
 */
export async function detectTsconfigProjects(directory: string): Promise<string[]> {
  const projects: string[] = [];
  for (const name of await configNames(directory)) {
    projects.push(name);
  }
  for (const rel of await workspaceProjectDirs(directory)) {
    const abs = join(directory, ...rel.split("/"));
    for (const name of await configNames(abs)) {
      projects.push(`${rel}/${name}`);
    }
  }
  const unique = [...new Set(projects)].sort();
  return excludeExtendsBases(directory, unique);
}

/** Walk cap for `**` workspace patterns, which have no natural depth. */
const GLOBSTAR_MAX_DEPTH = 10;

/** `tsconfig.json` plus `tsconfig.*.json` siblings that are files. */
async function configNames(dir: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name !== "tsconfig.json" && !isSiblingConfig(entry.name)) continue;
    found.push(entry.name);
  }
  return found;
}

function isSiblingConfig(name: string): boolean {
  return name.startsWith("tsconfig.") && name.endsWith(".json");
}

/**
 * Drop discovered configs that another discovered config extends.
 * The exclusion set resolves `extends` relative to each config's
 * directory (string or array form, with or without the `.json`
 * suffix); bare package specifiers never match discovered files.
 * A plain `tsconfig.json` is never demoted — by convention it is the
 * project itself, and demoting one would collapse a genuinely
 * multi-project tree into a false single-project write (the dangerous
 * direction). Only a strict-JSON-parseable target is demoted; JSONC
 * bases (comments, trailing commas — legal in tsconfig) keep their
 * vote and become a block of their own, never a guessed exclusion.
 * Unreadable configs keep their vote — detection degrades to today's
 * count, never to an exclusion. An exclusion that would empty the
 * list is discarded (an extends cycle is a broken tree; the full
 * discovered list is wired instead of an empty guess).
 */
async function excludeExtendsBases(directory: string, projects: string[]): Promise<string[]> {
  if (projects.length < 2) return projects;
  const known = new Set(projects);
  const targets = new Set<string>();
  await Promise.all(
    projects.map(async (rel) => {
      for (const target of await extendsTargets(directory, rel)) {
        // Only a parseable non-plain config can be demoted to a base —
        // a plain tsconfig.json is the project itself, and an
        // unparseable target keeps its vote (never guess).
        if (
          known.has(target) &&
          posix.basename(target) !== "tsconfig.json" &&
          (await isJsonConfig(directory, target))
        ) {
          targets.add(target);
        }
      }
    }),
  );
  if (targets.size === 0) return projects;
  const kept = projects.filter((p) => !targets.has(p));
  return kept.length > 0 ? kept : projects;
}

/** True when the discovered config reads and strict-parses as JSON. Never throws. */
async function isJsonConfig(directory: string, rel: string): Promise<boolean> {
  try {
    JSON.parse(await fs.readFile(join(directory, ...rel.split("/")), "utf8"));
    return true;
  } catch {
    return false;
  }
}

/**
 * `extends` targets of one discovered config, as project-relative
 * paths. Both string and array form; each spec resolves against the
 * config's own directory, emitted with and without the `.json`
 * suffix (the caller matches against discovered names). Bare package
 * specifiers and escapes above the root can never match. Unreadable
 * or unparseable configs yield `[]`. Never throws.
 */
async function extendsTargets(directory: string, rel: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await fs.readFile(join(directory, ...rel.split("/")), "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  const ext = (parsed as { extends?: unknown } | null)?.extends;
  const specs =
    typeof ext === "string"
      ? [ext]
      : Array.isArray(ext)
        ? ext.filter((s): s is string => typeof s === "string")
        : [];
  const dirParts = rel.split("/").slice(0, -1);
  const out: string[] = [];
  for (const spec of specs) {
    if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
    const normalized = posix.normalize([...dirParts, spec].join("/"));
    out.push(normalized);
    if (!normalized.endsWith(".json")) out.push(`${normalized}.json`);
  }
  return out;
}

/**
 * Workspace member directories as relative POSIX paths. Patterns test
 * against full relative paths through picomatch (the same matcher the
 * guardrails use), so `packages/*`, exact names, and deeper globs all
 * resolve — bounded by the deepest pattern's own depth.
 */
async function workspaceProjectDirs(directory: string): Promise<string[]> {
  const patterns = await workspacePatterns(directory);
  if (patterns.length === 0) return [];
  const matchers = compileGlobMatchers(patterns);
  const isMatch = (rel: string): boolean => matchers.some((m) => m.match(rel));
  // A globstar has no natural depth (packages/** matches packages/a/nested
  // below its own segment count) — bounding by the pattern's depth would
  // silently miss nested projects and fail open. Cap generously instead.
  const maxDepth = patterns.some((p) => p.includes("**"))
    ? GLOBSTAR_MAX_DEPTH
    : Math.max(...patterns.map((p) => p.split("/").length));
  const matched: string[] = [];
  const visit = async (rel: string, depth: number): Promise<void> => {
    if (depth > 0 && isMatch(rel)) matched.push(rel);
    if (depth === maxDepth) return;
    const abs = rel === "" ? directory : join(directory, ...rel.split("/"));
    let entries: Dirent[];
    try {
      entries = await fs.readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      await visit(rel === "" ? entry.name : `${rel}/${entry.name}`, depth + 1);
    }
  };
  await visit("", 0);
  return matched;
}

/** Declared workspace patterns, or []. Never throws. */
async function workspacePatterns(directory: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await fs.readFile(join(directory, "package.json"), "utf8");
  } catch {
    return [];
  }
  let workspaces: unknown;
  try {
    const pkg = JSON.parse(raw) as { workspaces?: unknown };
    workspaces = Array.isArray(pkg.workspaces)
      ? pkg.workspaces
      : (pkg.workspaces as { packages?: unknown } | undefined)?.packages;
  } catch {
    return [];
  }
  if (!Array.isArray(workspaces)) return [];
  // Empty (or blank) entries can never name a package, and picomatch
  // throws on empty patterns — drop them so detection degrades to
  // root-only instead of crashing the precheck.
  return workspaces.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
}

/** Cap a project list for report wording. */
function formatProjectList(projects: string[]): string {
  const shown = projects.slice(0, 10);
  const rest = projects.length - shown.length;
  return rest === 0 ? shown.join(", ") : `${shown.join(", ")} ... and ${rest} more`;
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
 * translator throws on it (fail-closed). `-p` is load-bearing too: it
 * pins the scope to the named project, so trial and gate run the same
 * files even though bare `tsc --noEmit` would discover its scope from
 * the cwd. Single shell-less commands — the loader rejects chaining
 * and `{files}`.
 */
export function buildTscAttributionPlan(prefix: string, project: string): AttributionPlan {
  const command = `${prefix} --noEmit --pretty false -p ${project}`;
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

/** Write a multi-entry block list — tsc front end over the shared writer. */
export async function writeTscAttributionBlocks(
  directory: string,
  entries: Array<{ plan: AttributionPlan; active: boolean; reason?: string }>,
): Promise<AttributionWriteResult> {
  return writeAttributionBlocks(directory, entries, "tsc");
}

/** Read every wired entry — tsc front end over the shared reader. */
export async function readTscAttributionBlocks(
  directory: string,
): Promise<
  { entries: AttributionBlockState[]; list: boolean; configPath: string; json: boolean } | undefined
> {
  return readAttributionBlocks(directory, "tsc");
}

/** Re-sync a wired container — tsc front end over the shared re-sync. */
export async function refreshTscAttributionBlocks(
  directory: string,
  wired: {
    entries: AttributionBlockState[];
    list: boolean;
    configPath?: string;
    json?: boolean;
  },
  attempts: Array<{ plan: AttributionPlan; trialOk: boolean }>,
): Promise<AttributionRefreshResult> {
  return refreshAttributionBlocks(directory, wired, attempts, "tsc");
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
      // Every discovered project gets its own `-p`-pinned block
      // (plan 49 slice 4 supersedes the Phase-56 multi-project
      // refusal): bare `tsc --noEmit` would typecheck files the
      // per-package projects exclude, so no single producer string
      // may stand in for the set.
      const projects = await detectTsconfigProjects(dir);
      if (projects.length === 0) {
        return {
          ok: false as const,
          lines: [
            `df-init-tsc: no tsconfig project discovered in ${dir} — ` +
              "looked for tsconfig.json, tsconfig.*.json siblings, and declared-workspace configs. Nothing written.",
          ],
        };
      }
      const lines = [
        binary.prefix === "tsc"
          ? `tsc ${binary.version}`
          : `tsc ${binary.version} (via ${binary.prefix})`,
        projects.length === 1
          ? "project: tsconfig.json (wired with -p, so trial and gate share the scope)"
          : `${projects.length} tsconfig projects (${formatProjectList(projects)}) — one -p block per project, so trial and gate share each scope`,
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
      // Identity is written only when N > 1 (direction §7): a later
      // second project arrives via refresh re-discovery converting
      // the shape, never via a behavior-changing first write.
      const plans =
        projects.length === 1
          ? [buildTscAttributionPlan(binary.prefix, "tsconfig.json")]
          : projects.map((project) => {
              const dirName = posix.dirname(project);
              return {
                ...buildTscAttributionPlan(binary.prefix, project),
                name: project,
                ...(dirName === "." ? {} : { scope: dirName }),
              };
            });
      return {
        ok: true as const,
        lines,
        questions,
        plans,
      };
    },
  });
}

/** Command deps — the shared shape minus the injected command identity. */
export type TscInitCommandDeps = Omit<AttributionInitCommandDeps, "commandName" | "runFlow">;

/** Command executor — tsc front end over the shared executor. */
export async function runTscInitCommand(deps: TscInitCommandDeps): Promise<boolean> {
  return runAttributionInitCommand({ ...deps, commandName: "df-init-tsc", runFlow: runTscInit });
}

/**
 * Flow registration: importing this module registers the tsc flow so
 * adapters dispatch through the registry. The companion entry
 * side-effect-imports this module (plan 48 slice 2); registration
 * lands whenever the companion loads — adapters resolve the flow at
 * invoke time (plan 53), so load order is irrelevant.
 */
registerInitFlow({
  label: "tsc",
  format: TSC_FORMAT,
  helpLine:
    "Wire a tsc findings producer (attribution block, trial-run, brief; --refresh re-syncs)",
  parseArgs: parseTscInitArgs,
  runCommand: runTscInitCommand,
});
