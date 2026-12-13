#!/usr/bin/env node
// Post-build integrity check.
//
// The host imports each package's built entry directly and hot-reloads it on
// file events, so a build that is truncated, interrupted, or observed mid-emit
// makes the plugin fail to load — reported only as a WARN in the host log.
// Importing the same entries here turns that silent runtime failure into a
// loud build failure. Runs as part of `npm run build` (and in CI).
//
// Two surfaces are checked:
//   1. every JS entry the manifest exports (`checkBuiltEntries`) — the DSH
//      entry is loaded by its own host and breaks independently;
//   2. the TUI entry, which is TypeScript source (`tui.tsx`) and not importable
//      from Node: its named imports are matched against the built modules they
//      name, which catches a symbol that moved or a half-emitted module.

import { readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const coreDir = join(root, "packages", "odf-core");
const targets = [coreDir, join(root, "packages", "odf-attribution")];

let distHealth;
try {
  distHealth = await import(pathToFileURL(join(coreDir, "dist", "core", "dist-health.js")).href);
} catch (error) {
  console.error(
    `verify-dist: cannot import the built core module dist/core/dist-health.js — the build is incomplete.\n  ${error instanceof Error ? error.message : error}`,
  );
  process.exit(1);
}
// A partially refreshed `dist/` can carry an old dist-health without the
// helpers this script needs: fail with the same actionable message instead
// of a bare TypeError.
if (typeof distHealth.checkBuiltEntries !== "function") {
  console.error(
    "verify-dist: dist/core/dist-health.js is missing checkBuiltEntries — the build is incomplete (rebuild core first).",
  );
  process.exit(1);
}

/** Named runtime imports in a `.tsx` entry, matched to the built modules. */
async function checkTuiImports(packageDir) {
  const failures = [];
  let source;
  try {
    source = await readFile(join(packageDir, "tui.tsx"), "utf8");
  } catch (error) {
    // A package whose manifest declares ./tui must ship the entry; a package
    // without that export legitimately has no tui.tsx.
    let declaresTui = false;
    try {
      const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
      declaresTui = manifest?.exports !== undefined && "./tui" in manifest.exports;
    } catch {
      declaresTui = false;
    }
    if (declaresTui) {
      failures.push(
        `tui.tsx: manifest exports ./tui but the entry cannot be read (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    return failures;
  }
  const loadedByPath = new Map();
  async function loadRelative(specifier) {
    if (!loadedByPath.has(specifier)) {
      try {
        loadedByPath.set(specifier, await import(pathToFileURL(join(packageDir, specifier)).href));
      } catch (error) {
        loadedByPath.set(specifier, error);
      }
    }
    const loaded = loadedByPath.get(specifier);
    if (loaded instanceof Error) {
      failures.push(`tui.tsx ${specifier}: ${loaded.message}`);
      return undefined;
    }
    return loaded;
  }
  // Every import form a .tsx entry can use: named clauses (aliases checked by
  // their left-hand name), default, namespace, and side-effect imports are all
  // verified by importing the named built module.
  const importStatement =
    /import\s+(type\s+)?(?:\{([^}]*)\}|[A-Za-z_$][\w$]*|\*\s+as\s+[A-Za-z_$][\w$]*)?\s*(?:from\s*)?["'](\.[^"']*)["']/g;
  for (const match of source.matchAll(importStatement)) {
    const [, typeOnly, clause, specifier] = match;
    const loaded = await loadRelative(specifier);
    if (loaded === undefined || typeOnly !== undefined || clause === undefined) continue;
    const names = clause
      .split(",")
      .map((part) => part.trim())
      // Inline `type X` specifiers are erased at compile time: no runtime
      // export exists to check, and demanding one false-fails the build.
      .filter((part) => part.length > 0 && !/^type\s+/.test(part))
      .map((part) => part.split(/\s+as\s+/)[0].trim());
    const missing = names.filter((name) => !(name in loaded));
    if (missing.length > 0) {
      failures.push(`tui.tsx ${specifier}: missing export(s) ${missing.join(", ")}`);
    }
  }
  const reExport = /export\s+(type\s+)?(?:\{([^}]*)\}|\*)\s+from\s*["'](\.[^"']*)["']/g;
  for (const match of source.matchAll(reExport)) {
    const [, typeOnly, clause, specifier] = match;
    const loaded = await loadRelative(specifier);
    if (loaded === undefined || typeOnly !== undefined || clause === undefined) continue;
    const names = clause
      .split(",")
      .map((part) => part.trim())
      // Inline `type X` specifiers are erased at compile time: no runtime
      // export exists to check, and demanding one false-fails the build.
      .filter((part) => part.length > 0 && !/^type\s+/.test(part))
      .map((part) => part.split(/\s+as\s+/)[0].trim());
    const missing = names.filter((name) => !(name in loaded));
    if (missing.length > 0) {
      failures.push(`tui.tsx (re-export) ${specifier}: missing export(s) ${missing.join(", ")}`);
    }
  }
  return failures;
}

const failures = [];
for (const target of targets) {
  const label = relative(root, target);
  const { entries, failures: entryFailures } = await distHealth.checkBuiltEntries(target);
  if (entries.length === 0) {
    failures.push(`${label}: manifest exports no built JS entry to check`);
  }
  for (const failure of entryFailures) {
    failures.push(`${label} ${failure.key}: ${failure.error} (${failure.entry})`);
  }
  for (const failure of await checkTuiImports(target)) {
    failures.push(`${label} ${failure}`);
  }
}

if (failures.length > 0) {
  console.error(`verify-dist: ${failures.length} built entr(ies) cannot load:`);
  for (const failure of failures) {
    console.error(`  - ${failure}`);
  }
  process.exit(1);
}
console.log(
  `verify-dist: ${targets.map((target) => relative(root, target)).join(", ")} import cleanly`,
);
