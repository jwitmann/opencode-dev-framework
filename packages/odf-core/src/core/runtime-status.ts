/**
 * Runtime status snapshot: the cross-process bridge between the server
 * plugin (which owns hook registration and gate dispatch state) and the
 * TUI plugin (which can only read the project directory).
 *
 * Written best-effort by the server after hook registration and on every
 * continuation dispatch; read by the TUI `/df-runtime` command. Never
 * throws: a missing, corrupt, or stale snapshot renders as
 * "not reported yet".
 */

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { FRAMEWORK_DIR, RUNTIME_STATUS_FILE, RUNTIME_STATUS_RELS } from "./paths.js";

export { RUNTIME_STATUS_FILE };

/** Snapshot location, relative to the project directory. */
export const RUNTIME_STATUS_DIR = FRAMEWORK_DIR;

/** Which session hook the core accepted, or neither (OpenCode uses `experimental.idle`/`idle`, DSH uses `agent/turn-stopping`, Pi uses `agent_before_settle`). */
export type IdleHookVia = "experimental.idle" | "idle" | "none" | "turn-stopping" | "settlement";

/** Dispatch history this session: hook-fired, net-fired, or neither yet. */
export type ContinuationState = "idle" | "fallback" | "armed";

/** Template drift state for the TUI `/df-runtime` command: up to date,
 * drifted (run `/df-update`), or nothing installed (run `/df-init`). */
export interface TemplateState {
  state: "current" | "drifted" | "empty";
  /** Shipped files matching the deployed set. */
  current: number;
  /** Total shipped files. */
  total: number;
  /** Deployed files differing from shipped (refresh candidates). */
  refresh: number;
  /** Shipped files absent (add candidates). */
  add: number;
}

export interface RuntimeStatus {
  frameworkVersion: string;
  idleHookVia: IdleHookVia;
  continuation: ContinuationState;
  /** Absent on snapshots written before template reporting existed. */
  templates?: TemplateState;
  updatedAt: string;
}

export function snapshotPath(directory: string): string {
  return join(directory, RUNTIME_STATUS_DIR, RUNTIME_STATUS_FILE);
}

/**
 * Per-directory snapshot write state (plan 33 WP-09.3). `tail` serializes
 * the file writes so concurrent stamps land in request order; `generation`
 * is a monotonically increasing request counter claimed synchronously at
 * stamp time, so an older scan that finishes late can recognize itself
 * as stale and skip its write instead of overwriting newer state.
 * The entry retains the generation high-water mark only while an older
 * claimed scan or a writer remains outstanding. Once every claim has
 * reached the writer and every write has drained, no stale caller remains
 * and the entry is reclaimed. Per-directory chains never block each other.
 */
interface DirectoryWriteState {
  generation: number;
  tail: Promise<void>;
  /** Claim IDs whose scans have not reached `writeRuntimeStatus` yet. */
  claims: Set<number>;
  activeWrites: number;
}

const directoryWrites = new Map<string, DirectoryWriteState>();

function writeStateFor(directory: string): DirectoryWriteState {
  const existing = directoryWrites.get(directory);
  if (existing !== undefined) return existing;
  const created: DirectoryWriteState = {
    generation: 0,
    tail: Promise.resolve(),
    claims: new Set<number>(),
    activeWrites: 0,
  };
  directoryWrites.set(directory, created);
  return created;
}

/**
 * Claim the next snapshot request generation for a directory. Runs
 * synchronously at stamp time so the order reflects request order even
 * when the scans themselves complete out of order. Pair every claim
 * with a `writeRuntimeStatus` carrying the same generation; an
 * unclaimed (legacy) write chains without the staleness guard.
 */
export function claimSnapshotGeneration(directory: string): number {
  const entry = writeStateFor(directory);
  const generation = entry.generation + 1;
  entry.generation = generation;
  entry.claims.add(generation);
  return generation;
}

/**
 * Package-owned framework version (plan 33 WP-09.2): the installed
 * package.json is immutable for a loaded package, so it reads once per
 * process instead of on every snapshot write. A writable development
 * checkout that edits its own version mid-process stays stale until
 * `invalidateFrameworkVersionCache()` runs — same contract as the
 * template caches in `installer.ts` (`invalidatePackageCaches`).
 */
let cachedFrameworkVersion: string | undefined;

/** Drop the memoized framework version so the next write re-reads. */
export function invalidateFrameworkVersionCache(): void {
  cachedFrameworkVersion = undefined;
}

async function resolveFrameworkVersion(): Promise<string> {
  if (cachedFrameworkVersion === undefined) {
    cachedFrameworkVersion = await resolveFrameworkVersionUncached();
  }
  return cachedFrameworkVersion;
}

/** Uncached package.json version read (see above for the memo contract). */
async function resolveFrameworkVersionUncached(): Promise<string> {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "..", "package.json"), join(here, "..", "..", "package.json")];
  for (const candidate of candidates) {
    try {
      const pkg = JSON.parse(await readFile(candidate, "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (pkg.name === "opencode-dev-framework" && typeof pkg.version === "string") {
        return pkg.version;
      }
    } catch {
      // try the next candidate
    }
  }
  return "unknown";
}

/**
 * In-flight snapshot tasks per directory. `stampRuntimeStatus` is
 * fire-and-forget by design, so teardown paths that remove the project
 * directory await `drainRuntimeStatusWrites` instead of racing a landing
 * `mkdir`/`writeFile`: a file created mid-removal surfaces as ENOTEMPTY
 * on recursive remove (observed as a CI flake in child-sessions.test.ts).
 */
const pendingSnapshots = new Map<string, Set<Promise<void>>>();

/**
 * Join an in-flight snapshot task to the per-directory pending set drained
 * by `drainRuntimeStatusWrites`. `writeRuntimeStatus` tracks itself; call
 * this for wider spans (notably the `stampRuntimeStatus` scan-to-write
 * body) so a drain overlapping the pre-write phase still blocks until the
 * resulting write lands. Never throws; a rejecting task still drops out of
 * the set.
 */
export function trackSnapshotTask(directory: string, task: Promise<void>): void {
  let set = pendingSnapshots.get(directory);
  if (set === undefined) {
    set = new Set();
    pendingSnapshots.set(directory, set);
  }
  set.add(task);
  const drop = (): void => {
    const live = pendingSnapshots.get(directory);
    live?.delete(task);
    if (live !== undefined && live.size === 0) {
      pendingSnapshots.delete(directory);
    }
  };
  void task.then(drop, drop);
}

/**
 * Write the runtime snapshot, serialized per directory with
 * latest-requested-state-wins semantics (plan 33 WP-09.3). Every
 * in-product caller goes through `stampRuntimeStatus`, which claims a
 * generation via `claimSnapshotGeneration` — always pair a generation
 * the same way: an unclaimed (legacy) write chains without the
 * staleness guard and can land older state over a newer claimed
 * snapshot. Only the file write serializes; scans stay concurrent
 * upstream. Never throws.
 *
 * The returned promise also joins the per-directory pending set (see
 * `drainRuntimeStatusWrites`): fire-and-forget callers stay
 * fire-and-forget, while teardown can wait out landing writes.
 */
export function writeRuntimeStatus(
  directory: string,
  partial: { idleHookVia: IdleHookVia; continuation: ContinuationState; templates?: TemplateState },
  generation?: number,
): Promise<void> {
  const task = writeRuntimeStatusInner(directory, partial, generation);
  trackSnapshotTask(directory, task);
  return task;
}

/**
 * Await every in-flight snapshot scan and write — for one directory, or
 * all of them when no directory is given. Resolves immediately when
 * nothing is outstanding. Never throws. Teardown-only: hook paths stay
 * fire-and-forget; only disposal waits, so a project directory is never
 * removed (or a session never reported torn down) while a snapshot write
 * is still landing.
 */
export async function drainRuntimeStatusWrites(directory?: string): Promise<void> {
  for (;;) {
    const pending =
      directory === undefined
        ? [...pendingSnapshots.values()].flatMap((set) => [...set])
        : [...(pendingSnapshots.get(directory) ?? [])];
    if (pending.length === 0) {
      return;
    }
    await Promise.allSettled(pending);
  }
}

async function writeRuntimeStatusInner(
  directory: string,
  partial: { idleHookVia: IdleHookVia; continuation: ContinuationState; templates?: TemplateState },
  generation?: number,
): Promise<void> {
  const entry = writeStateFor(directory);
  if (generation !== undefined) entry.claims.delete(generation);
  const previous = entry.tail;
  let release!: () => void;
  const tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Never lower the high-water mark when a stale claim arrives late. The
  // generation check below compares against this value after the preceding
  // write, including while an older claimed scan is still outstanding.
  entry.generation = Math.max(entry.generation, generation ?? 0);
  entry.activeWrites += 1;
  entry.tail = tail;
  try {
    // Only the file write serializes: scans stay concurrent upstream
    // (sharing one operation via the WP-09.1 single-flight) while the
    // writes land in turn order.
    await previous;
    // Latest-requested-state-wins: a newer stamp claimed a higher
    // generation while this request was queued, so it will write fresher
    // state on a later turn — landing this older write now would briefly
    // (or, under a failed successor, durably) regress the snapshot.
    // NOTE: this orders sibling top-level stamps. A specialist-child
    // mount claims a newer generation like any other stamp, so keeping
    // child snapshots out of the parent's file is a stamping decision
    // (WP-09.4 suppression), not something the generation can see.
    const latest = directoryWrites.get(directory);
    if (generation !== undefined && latest !== undefined && latest.generation !== generation) {
      return;
    }
    try {
      const status: RuntimeStatus = {
        frameworkVersion: await resolveFrameworkVersion(),
        ...partial,
        updatedAt: new Date().toISOString(),
      };
      // Never resurrect a deleted project directory (a removed temp fixture
      // while a fire-and-forget stamp was mid-scan, or a deleted project):
      // `mkdir(recursive)` on a removed root would recreate it and strand a
      // fresh runtime-status.json with nothing left to clean it. ENOENT lands
      // in the best-effort catch below.
      if (!(await stat(directory)).isDirectory()) {
        return;
      }
      await mkdir(join(directory, RUNTIME_STATUS_DIR), { recursive: true });
      await writeFile(snapshotPath(directory), `${JSON.stringify(status, null, 2)}\n`, "utf8");
    } catch {
      // Best-effort only: runtime reporting must never break the gate.
    }
  } finally {
    entry.activeWrites = Math.max(0, entry.activeWrites - 1);
    release();
    // Reclaim only when no writer and no claimed scan remains. An older
    // outstanding claim still needs the high-water mark even if this was
    // the newest write and it has already completed.
    if (entry.activeWrites === 0 && entry.claims.size === 0 && entry.tail === tail) {
      directoryWrites.delete(directory);
    }
  }
}

function isIdleHookVia(value: unknown): value is IdleHookVia {
  return (
    value === "experimental.idle" ||
    value === "idle" ||
    value === "none" ||
    value === "turn-stopping" ||
    value === "settlement"
  );
}

function isContinuationState(value: unknown): value is ContinuationState {
  return value === "idle" || value === "fallback" || value === "armed";
}

function isTemplateState(value: unknown): value is TemplateState {
  if (typeof value !== "object" || value === null) return false;
  const t = value as Record<string, unknown>;
  return (
    (t.state === "current" || t.state === "drifted" || t.state === "empty") &&
    typeof t.current === "number" &&
    typeof t.total === "number" &&
    typeof t.refresh === "number" &&
    typeof t.add === "number"
  );
}

export async function readRuntimeStatus(directory: string): Promise<RuntimeStatus | null> {
  // New home first, previous home as fallback; writers use the new home
  // only, so old snapshots fade with the next stamp.
  const candidates = RUNTIME_STATUS_RELS.map((rel) => join(directory, rel));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(await readFile(candidate, "utf8")) as Partial<RuntimeStatus>;
      if (typeof parsed.frameworkVersion !== "string" || typeof parsed.updatedAt !== "string") {
        // Valid JSON, wrong shape: fall through to the legacy home
        // rather than letting an invalid new snapshot shadow valid data.
        continue;
      }
      return {
        frameworkVersion: parsed.frameworkVersion,
        idleHookVia: isIdleHookVia(parsed.idleHookVia) ? parsed.idleHookVia : "none",
        continuation: isContinuationState(parsed.continuation) ? parsed.continuation : "armed",
        ...(isTemplateState(parsed.templates) ? { templates: parsed.templates } : {}),
        updatedAt: parsed.updatedAt,
      };
    } catch {
      // try the next (legacy) location
    }
  }
  return null;
}
