#!/usr/bin/env node
// Atomic package build: emit into `dist.staging`, verify, then swap.
//
// `tsc` emits file by file, seconds at a time. Building straight into `dist/`
// exposes every live watcher (server, TUI) to a half-emitted, mixed-generation
// module graph — the host imports a module that is still being written and
// reports `failed to load plugin` (or, in the TUI, a missing named export).
// Emitting elsewhere and renaming the finished tree in makes the visible
// window two renames instead of a multi-second emit.
//
// Phases (chained by the package `build` script, so a failed emit aborts before
// anything is swapped):
//   begin   — clear the staging tree
//   commit  — import every staged entry; on success swap it in, on failure
//             leave the current `dist/` exactly as it was
//
// The verification uses the staged build's own dist-health module (it is part
// of what is being verified), so a broken staging tree cannot pass by checking
// itself with the previous tree's code.

import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const phase = process.argv[2];
const packageDir = process.cwd();
const staging = join(packageDir, "dist.staging");
const dist = join(packageDir, "dist");
const previous = join(packageDir, "dist.old");

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function fail(message, detail) {
  console.error(`build: ${message}`);
  if (detail !== undefined) console.error(`  ${detail}`);
  process.exit(1);
}

/**
 * The checker for a staged tree. Core stages its own (so a broken
 * dist-health module fails its own build); a companion stages only itself,
 * so it falls back to the installed core package by name.
 */
async function loadHealth() {
  try {
    return await import(pathToFileURL(join(staging, "core", "dist-health.js")).href);
  } catch {
    // Not core: fall through to the resolved core package.
  }
  try {
    return await import("opencode-dev-framework/dist/core/dist-health.js");
  } catch (error) {
    fail(
      "cannot load a dist-health module to verify this build — dist/ was left untouched",
      error instanceof Error ? error.message : String(error),
    );
  }
}

if (phase === "begin") {
  await rm(staging, { recursive: true, force: true });
  await rm(previous, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
} else if (phase === "commit") {
  const health = await loadHealth();
  const { entries, failures } = await health.checkBuiltEntries(packageDir, { distDir: staging });
  if (entries.length === 0) {
    fail("the staged build exports no JS entry to verify — dist/ was left untouched");
  }
  if (failures.length > 0) {
    console.error(
      `build: ${failures.length} staged entr(ies) cannot load — dist/ was left untouched:`,
    );
    for (const failure of failures) {
      console.error(`  - ${failure.key}: ${failure.error} (${failure.entry})`);
    }
    process.exit(1);
  }
  const hadDist = await pathExists(dist);
  if (hadDist) await rename(dist, previous);
  try {
    await rename(staging, dist);
  } catch (error) {
    // Never leave the package without a build because a swap half-failed.
    if (hadDist) await rename(previous, dist);
    throw error;
  }
  if (hadDist) await rm(previous, { recursive: true, force: true });
  console.log(`build: swapped in a verified dist/ (${entries.length} entry/entries)`);
} else {
  fail(`unknown phase "${phase ?? ""}" (expected begin or commit)`);
}
