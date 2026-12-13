/**
 * Build-artifact health + plugin-load assessment (`df doctor`).
 *
 * The host imports this package's built entry (`dist/...`) directly and
 * reloads it on file events. A build that is truncated, interrupted, or
 * observed mid-emit leaves modules that cannot resolve their imports, and
 * the host's response is one WARN line in its log — the plugin is then
 * absent with no other signal: no gate, no guardrails, no review duty.
 * Because a plugin that failed to load cannot report anything itself, the
 * check has to run outside the plugin; these functions back the `df
 * doctor` CLI command. Read-only: nothing here writes or repairs.
 *
 * Load/failure history arrives normalized (`PluginLoadHistory`); parsing a
 * host's log grammar is the adapter's job (`adapters/opencode/log-scan.ts`).
 */

import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

/** Result of importing the package's built entry the way the host does. */
export interface DistImportCheck {
  ok: boolean;
  /** Absolute path of the built entry that was imported. */
  entry: string;
  /** Import or shape error; present only when `ok` is false. */
  error?: string;
}

/** Built entry a host can load, as declared by the package manifest. */
export interface BuiltEntry {
  /** Export key (`"."`, `"./dsh"`, …). */
  key: string;
  /** Absolute path of the built file. */
  entry: string;
}

/** Built artifact vs. source tree comparison. */
export interface DistFreshness {
  /** False when the package ships without a `src/` tree (installed build). */
  applicable: boolean;
  stale: boolean;
  /** Newest `src/**\/*.ts(x)` file; present when a source tree exists. */
  newestSource?: { file: string; mtimeMs: number };
  /** Entry file mtime; present when the entry exists. */
  builtAt?: number;
  /**
   * `src/` exists but could not be walked (EACCES, transient I/O). Distinct
   * from `applicable: false`, which means "installed build, no source tree":
   * an unreadable checkout is unknown freshness, not a clean one.
   */
  unreadable?: boolean;
}

/** One plugin load or load-failure line from a host log. */
export interface PluginLoadEvent {
  /** ISO timestamp as written by the host. */
  at: string;
  /** Failure cause (`cause=` field); absent for successful loads. */
  cause?: string;
}

/** Plugin-load history for one package path across the scanned logs. */
export interface PluginLoadHistory {
  /** Log files that existed and were scanned (absolute paths). */
  scanned: string[];
  loads: number;
  failures: number;
  lastLoad?: PluginLoadEvent;
  lastFailure?: PluginLoadEvent;
  /**
   * Plugin load/failure lines that named some other plugin. Lets the caller
   * say "the log has plugin lines, none name this package" instead of
   * implying the log was silent — an unmatched grammar is not evidence of a
   * healthy load.
   */
  otherPlugins: number;
}

/** Doctor's verdict over a build check plus a load history. */
export interface PluginLoadVerdict {
  status: "broken" | "failing" | "loadable";
  /** True when the verdict is a failure (broken build / last load failed). */
  isError: boolean;
  /** Human-readable verdict lines, already labeled `verdict:`. */
  lines: string[];
}

const SOURCE_EXTENSIONS = [".ts", ".tsx"] as const;
const SOURCE_SKIP_DIRS = new Set(["node_modules", "dist", ".git"]);

/** Whether a path names the package directory or something inside it. */
export function isWithinPackage(candidate: string, packageDir: string): boolean {
  const inside = relative(packageDir, candidate);
  return (
    inside === "" || (!inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside))
  );
}

/**
 * Whether a host-log reference names this package. Hosts log the *spec* they
 * loaded, not a resolved path: a registry install logs `id=opencode-dev-framework`
 * or `id=name@1.2.3`, a linked checkout logs a path. Matching only paths leaves
 * an installed build's log unscanned — silent green, the one verdict this
 * command must never give by accident.
 */
export function matchesPackageReference(
  candidate: string,
  packageDir: string,
  packageName?: string,
): boolean {
  const reference = candidate.replace(/^["']+/, "").replace(/["',;]+$/, "");
  if (reference.length === 0) return false;
  if (isAbsolute(reference)) return isWithinPackage(reference, packageDir);
  if (reference.startsWith("./") || reference.startsWith("../")) {
    // Relative to the host's cwd, which is not ours to assume: refuse rather
    // than guess a match that may belong to another checkout.
    return false;
  }
  if (packageName === undefined || packageName.length === 0) return false;
  if (reference === packageName || reference.startsWith(`${packageName}@`)) return true;
  // Path tail written relative-ish, e.g. `node_modules/opencode-dev-framework`.
  const segments = reference.split(/[\\/]+/).filter((segment) => segment.length > 0);
  return segments.length > 0 && segments[segments.length - 1] === packageName;
}

/** One built entry that failed to import or was not a plugin definition. */
export interface BuiltEntryFailure {
  key: string;
  entry: string;
  error: string;
}

/** Outcome of importing every built entry a package exports. */
export interface BuiltEntryCheck {
  /** Entries the manifest declares (empty when the manifest is unreadable). */
  entries: BuiltEntry[];
  failures: BuiltEntryFailure[];
}

/**
 * Every built entry the manifest exports (wildcard and non-JS targets
 * excluded), so a build check can import all of them rather than the root
 * alone — the DSH entry is loaded by its own host and breaks independently.
 *
 * `distDir` resolves the same manifest against a different tree (a staging
 * build), which is how a build can be verified before it replaces `dist/`.
 */
export async function listBuiltEntries(
  packageDir: string,
  options: { distDir?: string } = {},
): Promise<BuiltEntry[]> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
  } catch {
    return [];
  }
  const exportsMap = (manifest as { exports?: Record<string, unknown> }).exports;
  if (exportsMap === undefined || exportsMap === null) return [];
  const entries: BuiltEntry[] = [];
  for (const [key, target] of Object.entries(exportsMap)) {
    if (key.includes("*")) continue;
    const imported =
      typeof target === "object" && target !== null
        ? (target as { import?: unknown }).import
        : target;
    if (typeof imported !== "string" || !/\.(?:js|mjs|cjs)$/.test(imported)) continue;
    const resolved = isAbsolute(imported) ? imported : join(packageDir, imported);
    entries.push({
      key,
      entry:
        options.distDir === undefined
          ? resolved
          : rebaseInto(resolved, join(packageDir, "dist"), options.distDir),
    });
  }
  return entries;
}

/** Map a built path from `dist/` into another build tree; leave outsiders alone. */
function rebaseInto(entry: string, distDir: string, targetDir: string): string {
  const inside = relative(distDir, entry);
  if (inside.length === 0 || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    return entry;
  return join(targetDir, inside);
}

function pluginShapeError(loaded: { default?: unknown }): string | undefined {
  const plugin = loaded.default as { id?: unknown; setup?: unknown } | null | undefined;
  if (
    typeof plugin !== "object" ||
    plugin === null ||
    typeof plugin.id !== "string" ||
    typeof plugin.setup !== "function"
  ) {
    return "default export is not a V2 plugin definition (id/setup missing)";
  }
  return undefined;
}

/**
 * Import every built entry and report the ones that fail. The root export
 * must be a V2 plugin definition; other entries (`./dsh`, `./init`) export
 * host-specific shapes and are checked for importability only.
 */
export async function checkBuiltEntries(
  packageDir: string,
  options: { distDir?: string } = {},
): Promise<BuiltEntryCheck> {
  const entries = await listBuiltEntries(packageDir, options);
  const failures: BuiltEntryFailure[] = [];
  for (const { key, entry } of entries) {
    if (options.distDir !== undefined && !isWithinPackage(entry, options.distDir)) {
      // An entry that resolves outside the staged tree would import the live
      // build during verification — that is not a check of what will swap in.
      failures.push({
        key,
        entry,
        error: "entry resolves outside the staged tree and cannot be verified before swap",
      });
      continue;
    }
    let loaded: { default?: unknown };
    try {
      loaded = (await import(pathToFileURL(entry).href)) as { default?: unknown };
    } catch (error) {
      failures.push({ key, entry, error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (key !== ".") continue;
    const shapeError = pluginShapeError(loaded);
    if (shapeError !== undefined) failures.push({ key, entry, error: shapeError });
  }
  return { entries, failures };
}

/**
 * Resolve the entry a host would import for this package: the `exports`
 * root import target, else `main`, else a conventional `dist` directory
 * (returned so the caller reports a meaningful path when nothing exists).
 */
async function resolvePackageEntry(packageDir: string): Promise<string> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
  } catch {
    return join(packageDir, "dist");
  }
  const record = manifest as {
    main?: unknown;
    exports?: Record<string, unknown>;
  };
  const rootExport = record.exports?.["."];
  const imported =
    typeof rootExport === "object" && rootExport !== null
      ? (rootExport as { import?: unknown }).import
      : rootExport;
  if (typeof imported === "string" && imported.length > 0) {
    return isAbsolute(imported) ? imported : join(packageDir, imported);
  }
  if (typeof record.main === "string" && record.main.length > 0) {
    return isAbsolute(record.main) ? record.main : join(packageDir, record.main);
  }
  return join(packageDir, "dist");
}

/** Import the built entry and verify it is a V2 plugin definition. */
export async function checkDistImports(packageDir: string): Promise<DistImportCheck> {
  const entry = await resolvePackageEntry(packageDir);
  let loaded: { default?: unknown };
  try {
    loaded = (await import(pathToFileURL(entry).href)) as { default?: unknown };
  } catch (error) {
    return { ok: false, entry, error: error instanceof Error ? error.message : String(error) };
  }
  const shapeError = pluginShapeError(loaded);
  if (shapeError !== undefined) {
    return { ok: false, entry, error: shapeError };
  }
  return { ok: true, entry };
}

async function newestSourceUnder(
  directory: string,
  current: { file: string; mtimeMs: number } | undefined,
  state: { unreadable: boolean },
): Promise<{ file: string; mtimeMs: number } | undefined> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    // Any unreadable directory (not just the top) makes the walk partial:
    // freshness from an incomplete walk must read as unknown, not clean.
    state.unreadable = true;
    return current;
  }
  let newest = current;
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (SOURCE_SKIP_DIRS.has(entry.name)) continue;
      newest = await newestSourceUnder(path, newest, state);
      continue;
    }
    if (!SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) continue;
    try {
      const info = await stat(path);
      if (newest === undefined || info.mtimeMs > newest.mtimeMs) {
        newest = { file: path, mtimeMs: info.mtimeMs };
      }
    } catch {
      // Vanished mid-walk (editor save): ignore, the next run sees it.
    }
  }
  return newest;
}

/**
 * Compare the newest source file against the built entry. A checkout that
 * moved ahead of `dist/` still loads (consistently old), which is why this
 * is a warning rather than a failure — but it is exactly the state that
 * turns the next rebuild into a mixed-generation window.
 */
export async function checkDistFreshness(packageDir: string): Promise<DistFreshness> {
  const sourceDir = join(packageDir, "src");
  try {
    await stat(sourceDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Only a missing tree means "installed build"; anything else (EACCES,
    // EIO) leaves freshness unknown and must not read as clean.
    return code === "ENOENT"
      ? { applicable: false, stale: false }
      : { applicable: true, stale: false, unreadable: true };
  }
  const walk = { unreadable: false };
  const newestSource = await newestSourceUnder(sourceDir, undefined, walk);
  if (newestSource === undefined) {
    return { applicable: true, stale: false, unreadable: true };
  }
  const entry = await resolvePackageEntry(packageDir);
  let builtAt: number | undefined;
  try {
    builtAt = (await stat(entry)).mtimeMs;
  } catch {
    // No built entry at all: stale by definition.
    return { applicable: true, stale: true, newestSource };
  }
  return {
    applicable: true,
    stale: newestSource.mtimeMs > builtAt,
    newestSource,
    builtAt,
    ...(walk.unreadable ? { unreadable: true } : {}),
  };
}

/**
 * Turn a build check plus a load history into the doctor verdict. The
 * non-obvious rule lives here, not in the CLI: a failure only counts as
 * current when no load followed it — an older failure means a rebuild
 * already recovered and the evidence is historical.
 */
export function assessPluginLoad(input: {
  buildOk: boolean;
  history: PluginLoadHistory;
}): PluginLoadVerdict {
  if (!input.buildOk) {
    return {
      status: "broken",
      isError: true,
      lines: ["verdict: build is broken — the host loads no plugin until it is rebuilt"],
    };
  }
  const { lastFailure, lastLoad } = input.history;
  const failureAhead =
    lastFailure !== undefined &&
    (lastLoad === undefined || Date.parse(lastFailure.at) > Date.parse(lastLoad.at));
  if (failureAhead) {
    return {
      status: "failing",
      isError: true,
      lines: ["verdict: last plugin load FAILED — rebuild, then restart the session"],
    };
  }
  return { status: "loadable", isError: false, lines: ["verdict: plugin build is loadable"] };
}
