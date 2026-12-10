/**
 * Persistent per-session completion-gate block counts (+ stuck snapshots).
 *
 * Counts live in `ctx.storage` (survives plugin reload / `session_move` /
 * server restart) with a caller-provided `Map` as the write-through L1
 * cache (keeps `/df-status` rendering and the synchronous status paths
 * working off live data). Every storage call is best-effort: on failure the
 * store falls back to memory, records `isDegraded()`, and never throws — so
 * a broken storage backend degrades to pre-Phase-23 behavior instead of
 * breaking the gate.
 *
 * Stored values are only block counts (`number`) and stuck-detection
 * snapshots (`{ signature, files, repeats }`, plus optional `stoodDownKey`
 * `/reuses` standdown-memory fields — step names and relative paths, no
 * file contents). Never store secrets, prompts, or file contents here.
 *
 * Key namespacing: counts are keyed `df:blocks:<sessionID>`, snapshots
 * `df:stuck:<sessionID>` (OpenCode session IDs are globally unique, so
 * this is safe even if storage is shared across projects).
 *
 * Historical note: pre-cutover builds persisted a `df:stopSupported` flag
 * recording which stopping probe fired. The idle-first cutover removed
 * that API; a stale key left by an older install is simply never read.
 */

/**
 * Minimal storage surface we need. Structurally matches the host plugin's
 * storage domain (`get`/`set`/`remove` over string keys); deliberately
 * declared locally so core imports nothing host-specific (not even types).
 */
export interface StorageLike {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export const BLOCK_COUNT_KEY_PREFIX = "df:blocks:";
export const STUCK_SNAPSHOT_KEY_PREFIX = "df:stuck:";

function blockKey(sessionID: string): string {
  return `${BLOCK_COUNT_KEY_PREFIX}${sessionID}`;
}

function stuckKey(sessionID: string): string {
  return `${STUCK_SNAPSHOT_KEY_PREFIX}${sessionID}`;
}

/** Accept only sane counts; anything else (foreign/corrupt value) is treated as missing. */
function asCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

export interface BlockStore {
  get(sessionID: string): Promise<number>;
  /** Read, add one, persist, and return the new count. */
  increment(sessionID: string): Promise<number>;
  /** Restore an observed count when cancellation races an async policy mutation. */
  set(sessionID: string, count: number): Promise<void>;
  clear(sessionID: string): Promise<void>;
  /** Live entries (mirrors the L1 map; used by tests). */
  readonly size: number;
  /** True once any storage call has failed (in-memory fallback in use). */
  isDegraded(): boolean;
}

export function createBlockStore(
  storage: StorageLike | undefined | null,
  memory?: Map<string, number>,
): BlockStore {
  const counts = memory ?? new Map<string, number>();
  let degraded = false;

  async function readCount(sessionID: string): Promise<number> {
    if (storage == null) return counts.get(sessionID) ?? 0;
    try {
      const stored = asCount(await storage.get(blockKey(sessionID)));
      if (stored !== undefined) {
        counts.set(sessionID, stored);
        return stored;
      }
      return counts.get(sessionID) ?? 0;
    } catch {
      degraded = true;
      return counts.get(sessionID) ?? 0;
    }
  }

  async function writeCount(sessionID: string, count: number): Promise<void> {
    counts.set(sessionID, count);
    if (storage == null) return;
    try {
      await storage.set(blockKey(sessionID), count);
    } catch {
      degraded = true;
    }
  }

  return {
    get(sessionID: string): Promise<number> {
      return readCount(sessionID);
    },
    async increment(sessionID: string): Promise<number> {
      const next = (await readCount(sessionID)) + 1;
      await writeCount(sessionID, next);
      return next;
    },
    async set(sessionID: string, count: number): Promise<void> {
      await writeCount(sessionID, Math.max(0, Math.floor(count)));
    },
    async clear(sessionID: string): Promise<void> {
      counts.delete(sessionID);
      if (storage == null) return;
      try {
        await storage.remove(blockKey(sessionID));
      } catch {
        degraded = true;
      }
    },
    get size(): number {
      return counts.size;
    },
    isDegraded(): boolean {
      return degraded;
    },
  };
}

/**
 * Last blocked evaluation per session, for no-progress early stand-down
 * (docs/plans/14-stuck-detection.md). `signature` identifies the failure (`gate:<sorted step
 * names>` or `review`); `files` is the sorted changed-file list at that
 * evaluation; `repeats` counts consecutive no-progress repeats so far.
 */
export interface StuckSnapshot {
  signature: string;
  files: string[];
  repeats: number;
  /**
   * Standdown memory (plan 35): content fingerprint of the tree at the last
   * standdown, as 64 lowercase hex. While set, an evaluation finding the
   * identical fingerprint stays silent instead of re-blocking. Absent on old
   * persisted entries, which behave exactly as before (no memory).
   *
   * `files` doubles as the memory's file list: the key is always computed
   * over it, and the check reunites it with the rediscovery (tracker-only
   * files are undiscoverable after the standdown clears the tracker). No
   * second persisted list — the two can never diverge.
   */
  stoodDownKey?: string;
  /** Consecutive silent reuses served from `stoodDownKey` so far. */
  reuses?: number;
}

/** Accept only sane snapshots; anything else is treated as missing. */
function asSnapshot(value: unknown): StuckSnapshot | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.signature !== "string" || v.signature.length === 0 || v.signature.length > 4096)
    return undefined;
  if (!Array.isArray(v.files) || !v.files.every((f) => typeof f === "string")) return undefined;
  if (typeof v.repeats !== "number" || !Number.isFinite(v.repeats) || v.repeats < 0)
    return undefined;
  const snapshot: StuckSnapshot = {
    signature: v.signature,
    files: [...(v.files as string[])].sort(),
    repeats: Math.floor(v.repeats),
  };
  if (v.stoodDownKey !== undefined) {
    if (typeof v.stoodDownKey !== "string" || !/^[0-9a-f]{64}$/.test(v.stoodDownKey)) {
      return undefined;
    }
    snapshot.stoodDownKey = v.stoodDownKey;
  }
  if (v.reuses !== undefined) {
    if (typeof v.reuses !== "number" || !Number.isFinite(v.reuses) || v.reuses < 0) {
      return undefined;
    }
    snapshot.reuses = Math.floor(v.reuses);
  }
  return snapshot;
}

export interface StuckSnapshotStore {
  get(sessionID: string): Promise<StuckSnapshot | undefined>;
  record(sessionID: string, snapshot: StuckSnapshot): Promise<void>;
  clear(sessionID: string): Promise<void>;
  readonly size: number;
  isDegraded(): boolean;
}

export function createStuckSnapshotStore(
  storage: StorageLike | undefined | null,
  memory?: Map<string, StuckSnapshot>,
): StuckSnapshotStore {
  const snapshots = memory ?? new Map<string, StuckSnapshot>();
  let degraded = false;

  async function readSnapshot(sessionID: string): Promise<StuckSnapshot | undefined> {
    if (storage == null) return snapshots.get(sessionID);
    try {
      const stored = asSnapshot(await storage.get(stuckKey(sessionID)));
      if (stored !== undefined) {
        snapshots.set(sessionID, stored);
        return stored;
      }
      return snapshots.get(sessionID);
    } catch {
      degraded = true;
      return snapshots.get(sessionID);
    }
  }

  async function writeSnapshot(sessionID: string, snapshot: StuckSnapshot): Promise<void> {
    snapshots.set(sessionID, snapshot);
    if (storage == null) return;
    try {
      // Plain literal (not the interface): satisfies the Json param type.
      const stored: Record<string, unknown> = {
        signature: snapshot.signature,
        files: [...snapshot.files],
        repeats: snapshot.repeats,
      };
      if (snapshot.stoodDownKey !== undefined) stored.stoodDownKey = snapshot.stoodDownKey;
      if (snapshot.reuses !== undefined) stored.reuses = snapshot.reuses;
      await storage.set(stuckKey(sessionID), stored);
    } catch {
      degraded = true;
    }
  }

  return {
    get(sessionID: string): Promise<StuckSnapshot | undefined> {
      return readSnapshot(sessionID);
    },
    async record(sessionID: string, snapshot: StuckSnapshot): Promise<void> {
      await writeSnapshot(sessionID, {
        signature: snapshot.signature,
        files: [...snapshot.files].sort(),
        repeats: Math.max(0, Math.floor(snapshot.repeats)),
        ...(snapshot.stoodDownKey !== undefined ? { stoodDownKey: snapshot.stoodDownKey } : {}),
        ...(snapshot.reuses !== undefined
          ? { reuses: Math.max(0, Math.floor(snapshot.reuses)) }
          : {}),
      });
    },
    async clear(sessionID: string): Promise<void> {
      snapshots.delete(sessionID);
      if (storage == null) return;
      try {
        await storage.remove(stuckKey(sessionID));
      } catch {
        degraded = true;
      }
    },
    get size(): number {
      return snapshots.size;
    },
    isDegraded(): boolean {
      return degraded;
    },
  };
}
