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
// The verification runs through a dist-health module: core stages its own
// (so a broken dist-health fails its own build), a companion falls back to
// the resolved core package. Either way the swap only happens after every
// staged entry imported successfully.
//
// Core's TUI declaration step runs AFTER commit, never into staging:
// tui.tsx imports `./dist/...` at runtime, so its types only resolve once
// the swapped `dist/` exists — on a fresh checkout there is no prior dist
// to resolve against (CI clean-build failure, 2026-12-13). The step emits
// only `tui.d.ts`, so post-commit ordering cannot expose partial JS.

import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const phase = process.argv[2];
const packageDir = process.cwd();
const staging = join(packageDir, "dist.staging");
const dist = join(packageDir, "dist");
const previous = join(packageDir, "dist.old");
const lockDir = join(packageDir, "dist.build-lock");
const lockOwner = join(lockDir, "owner.txt");
// Concurrent builds (the completion gate runs typecheck and test — hence two
// builds — in parallel) must not share one staging tree: a second `begin`
// would delete the first build's emit mid-flight. The lock serializes the
// whole begin→commit sequence; a lock older than the stale window is broken,
// so a crashed build cannot wedge every later one.
const LOCK_WAIT_MS = 300_000;
const LOCK_POLL_MS = 250;
const LOCK_STALE_MS = 180_000;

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

async function acquireLock() {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await mkdir(lockDir);
      // Owner is the parent shell running the chain: it stays alive for the
      // whole begin→emit→commit sequence, so its death means the build died.
      await writeFile(lockOwner, `${process.ppid} ${new Date().toISOString()}\n`, "utf8");
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    // Held by another build: wait, unless the holder died or went stale.
    try {
      const owner = await readFile(lockOwner, "utf8");
      const [pidText, claimedText] = owner.split(/\s+/);
      const pid = Number(pidText);
      let ownerDead = false;
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
        } catch (killError) {
          ownerDead = killError.code === "ESRCH";
        }
      }
      const claimedAt = Date.parse(claimedText ?? "");
      const stale =
        ownerDead || (Number.isFinite(claimedAt) && Date.now() - claimedAt > LOCK_STALE_MS);
      if (stale) {
        await rm(lockDir, { recursive: true, force: true });
        continue;
      }
    } catch {
      // Owner file not written yet (holder is between mkdir and write): wait.
    }
    if (Date.now() > deadline) {
      fail(
        `timed out waiting for the build lock (${lockDir}) — another build may be wedged; remove the lock directory if no build is running`,
      );
    }
    await new Promise((resolveMs) => setTimeout(resolveMs, LOCK_POLL_MS));
  }
}

async function releaseLock() {
  await rm(lockDir, { recursive: true, force: true });
}

/**
 * The checker for a staged tree. Core stages its own dist-health module, so
 * if that file exists its import failure must fail closed — falling back to
 * the live tree would let a broken checker verify a broken build. Only a
 * package that stages no core module (a companion) may use the resolved
 * core package by name.
 */
async function loadHealth(failClosed) {
  const stagedHealth = join(staging, "core", "dist-health.js");
  if (await pathExists(stagedHealth)) {
    try {
      return await import(pathToFileURL(stagedHealth).href);
    } catch (error) {
      await failClosed(
        "the staged core/dist-health.js does not import — dist/ was left untouched",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  try {
    return await import("opencode-dev-framework/dist/core/dist-health.js");
  } catch (error) {
    await failClosed(
      "cannot load a dist-health module to verify this build — dist/ was left untouched",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * Recover from a crash between the swap renames: if `dist/` is gone but the
 * previous tree survives in `dist.old`, put it back before doing anything
 * that would clear it.
 */
async function recoverPreviousBuild() {
  if (!(await pathExists(dist)) && (await pathExists(previous))) {
    await rename(previous, dist);
    console.log("build: recovered the previous dist/ from an interrupted swap");
  }
}

if (phase === "begin") {
  await acquireLock();
  // Recover an interrupted swap before clearing anything: the previous tree
  // in dist.old may be the only good copy left.
  await recoverPreviousBuild();
  await rm(staging, { recursive: true, force: true });
  await rm(previous, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
} else if (phase === "commit") {
  const failClosed = async (message, detail) => {
    await releaseLock();
    fail(message, detail);
  };
  const health = await loadHealth(failClosed);
  if (typeof health.checkBuiltEntries !== "function") {
    await failClosed(
      "the dist-health module used for verification lacks checkBuiltEntries (partially refreshed build) — dist/ was left untouched",
    );
  }
  const { entries, failures } = await health.checkBuiltEntries(packageDir, { distDir: staging });
  if (entries.length === 0) {
    await failClosed("the staged build exports no JS entry to verify — dist/ was left untouched");
  }
  if (failures.length > 0) {
    await recoverPreviousBuild();
    console.error(
      `build: ${failures.length} staged entr(ies) cannot load — dist/ was left untouched:`,
    );
    for (const failure of failures) {
      console.error(`  - ${failure.key}: ${failure.error} (${failure.entry})`);
    }
    await releaseLock();
    process.exit(1);
  }
  const hadDist = await pathExists(dist);
  if (hadDist) await rename(dist, previous);
  try {
    await rename(staging, dist);
  } catch (error) {
    // Never leave the package without a build because a swap half-failed.
    if (hadDist) await rename(previous, dist);
    await releaseLock();
    throw error;
  }
  if (hadDist) await rm(previous, { recursive: true, force: true });
  await releaseLock();
  console.log(`build: swapped in a verified dist/ (${entries.length} entry/entries)`);
} else {
  fail(`unknown phase "${phase ?? ""}" (expected begin or commit)`);
}
