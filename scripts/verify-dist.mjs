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
  } catch {
    return failures;
  }
  const namedImport = /import\s+(type\s+)?\{([^}]*)\}\s+from\s+"(\.[^"]+)"/g;
  for (const match of source.matchAll(namedImport)) {
    const [, typeOnly, clause, specifier] = match;
    if (typeOnly !== undefined) continue;
    const names = clause
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name.length > 0 && !name.startsWith("type "));
    const modulePath = join(packageDir, specifier);
    let loaded;
    try {
      loaded = await import(pathToFileURL(modulePath).href);
    } catch (error) {
      failures.push(
        `tui.tsx ${specifier}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    const missing = names.filter((name) => !(name in loaded));
    if (missing.length > 0) {
      failures.push(`tui.tsx ${specifier}: missing export(s) ${missing.join(", ")}`);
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
