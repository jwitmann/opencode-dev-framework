import { toAbsolutePath } from "./command-utils.js";

/**
 * Final-content lint drain (plan 33 WP-02). DSH and Pi post-edit handlers
 * used to guard the whole format/lint operation with a raw-path `inflight`
 * set: a second same-file result was skipped even when the first linter was
 * still checking old bytes, so the final content could go unlinted. Raw
 * keys also aliased (`a.ts` vs `./a.ts` vs absolute) and collided across
 * project generations.
 *
 * This drain replaces that whole-operation skip with per-file quiescence:
 * the first arrival runs format/lint cycles until a full cycle completes
 * with no new arrival; arrivals during work coalesce into one trailing
 * cycle (which itself re-arms if more edits land). Every quiescent
 * same-file edit sequence therefore ends with lint evidence for the final
 * observed bytes.
 *
 * Keying: project generation identity plus the lexically normalized
 * absolute path (`toAbsolutePath`, never `realpath`: no extra I/O and no
 * symlink-semantics change). Different generations never suppress each
 * other; aliases of one file share one drain.
 *
 * Formatter attribution: the host cannot reliably distinguish a
 * formatter-generated notification from an unrelated edit, so the drain
 * conservatively treats every arrival as a genuine edit and lints the
 * final bytes. Convergence relies on formatter idempotence (a formatter
 * that rewrites an already-formatted file would also defeat the gate
 * pass-cache, so it cannot be a supported configuration). Formatter
 * execution stays serial per file inside the drain.
 *
 * Concurrency model: arrivals check-and-set synchronously (no await
 * between lookup and registration), so a same-key arrival always observes
 * the active slot. The quiescence check and slot teardown are likewise
 * synchronous after the last await, so no wakeup is lost: any arrival
 * during work is observed by the post-cycle version comparison.
 */
export type EditDrainKeyKind = "exact" | "alias" | "generation";

export type EditDrainOutcome = "ok" | "error" | "coalesced";

/**
 * Content-free drain observation (plan 33 §16 `edit-drain` row): whether
 * the cycle exists only because an edit arrived mid-work, how the arrival
 * related to the active key, and the cycle outcome category. No paths,
 * contents, or review text — safe to aggregate.
 */
export interface EditDrainEvent {
  /** True when this observation belongs to a trailing (re-armed) cycle. */
  trailing: boolean;
  /**
   * `exact`: same raw spelling as the active arrival. `alias`: different
   * spelling, same normalized key. `generation`: same normalized path
   * active under another project generation (runs independently, never
   * suppresses or merges).
   */
  keyKind: EditDrainKeyKind;
  /** `ok`/`error` for executed cycles, `coalesced` for parked arrivals. */
  outcome: EditDrainOutcome;
}

export interface EditDrainRun<T> {
  filePath: string;
  /**
   * Project generation identity (adapter-owned: bumped whenever the
   * adapter replaces its project scope). Same path under different
   * generations drains independently.
   */
  generation: string | number;
  directory?: string;
  /** One format-then-lint cycle over the live file bytes. */
  work: () => Promise<T>;
  /**
   * Optional owner liveness. When sessions share a drain, an aborted newest
   * arrival must not turn the final cycle into empty success: the drain
   * falls back to the newest still-live arrival instead.
   */
  isLive?: () => boolean;
}

interface DrainWork<T> {
  work: () => Promise<T>;
  isLive?: () => boolean;
}

interface DrainSlot<T> {
  version: number;
  raw: string;
  /** Arrival order selects the newest live bound context for each cycle. */
  arrivals: Array<DrainWork<T>>;
  waiters: Array<{ resolve: (value: T) => void; reject: (reason: unknown) => void }>;
}

export class FileEditDrain<T> {
  private readonly active = new Map<string, DrainSlot<T>>();
  private readonly absoluteRefs = new Map<string, number>();
  private readonly onEvent?: (event: EditDrainEvent) => void;

  constructor(options?: { onEvent?: (event: EditDrainEvent) => void }) {
    this.onEvent = options?.onEvent;
  }

  /** Lexically normalized absolute path: the per-generation file identity. */
  normalize(filePath: string, directory?: string): string {
    return toAbsolutePath(filePath, directory);
  }

  private emit(event: EditDrainEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // Observation must never break enforcement.
    }
  }

  /**
   * Run one file through the drain. The first arrival executes `work`
   * until quiescence and every participant (runner and coalesced
   * waiters) receives the FINAL cycle's result, so each same-turn
   * feedback surface reports the final bytes — never a superseded
   * intermediate. Intermediate results are discarded by the drain (the
   * callback's own logging still records that they ran).
   */
  async run(input: EditDrainRun<T>): Promise<T> {
    const absolute = this.normalize(input.filePath, input.directory);
    // NUL separates the generation: it cannot appear in a generation
    // token or a normalized path, so distinct pairs never collide.
    const key = `${input.generation}\0${absolute}`;
    const slot = this.active.get(key);
    if (slot !== undefined) {
      slot.version += 1;
      // The closure binds the arrival's session, bytes, and abort context.
      // Retain arrival order so the trailing cycle uses the newest live
      // edit instead of the first arrival's superseded state or an aborted
      // newer owner's empty cancellation result.
      slot.arrivals.push({ work: input.work, isLive: input.isLive });
      this.emit({
        trailing: true,
        keyKind: slot.raw === input.filePath ? "exact" : "alias",
        outcome: "coalesced",
      });
      return new Promise<T>((resolve, reject) => {
        slot.waiters.push({ resolve, reject });
      });
    }
    const crossGeneration = (this.absoluteRefs.get(absolute) ?? 0) > 0;
    const next: DrainSlot<T> = {
      version: 1,
      raw: input.filePath,
      arrivals: [{ work: input.work, isLive: input.isLive }],
      waiters: [],
    };
    this.active.set(key, next);
    this.absoluteRefs.set(absolute, (this.absoluteRefs.get(absolute) ?? 0) + 1);
    const isLive = (entry: DrainWork<T>): boolean => entry.isLive?.() ?? true;
    const selectWork = (): DrainWork<T> => {
      for (let index = next.arrivals.length - 1; index >= 0; index -= 1) {
        const candidate = next.arrivals[index] as DrainWork<T>;
        if (isLive(candidate)) return candidate;
      }
      // Every owner is gone: run the newest cancellation path once so all
      // parked handlers settle rather than wedging on an abandoned drain.
      return next.arrivals[next.arrivals.length - 1] as DrainWork<T>;
    };
    const hasLiveReplacement = (selected: DrainWork<T>): boolean =>
      !isLive(selected) && next.arrivals.some((entry) => entry !== selected && isLive(entry));
    let latest: T | undefined;
    let cycles = 0;
    try {
      while (true) {
        const seen = next.version;
        const selected = selectWork();
        cycles += 1;
        const trailing = cycles > 1;
        try {
          latest = await selected.work();
        } catch (error) {
          if (hasLiveReplacement(selected)) continue;
          this.emit({
            trailing,
            keyKind: crossGeneration ? "generation" : "exact",
            outcome: "error",
          });
          if (next.version === seen) {
            const waiters = next.waiters;
            next.waiters = [];
            for (const waiter of waiters) {
              waiter.reject(error);
            }
            throw error;
          }
          // Arrivals landed while the failing cycle ran: it never saw
          // their bytes, so rejecting them with this cycle's error would
          // both misattribute the failure and skip the only lint of the
          // final bytes. Swallow and run a trailing cycle instead; parked
          // waiters stay parked for the trailing result, and a trailing
          // failure with no newer arrival still rejects as above.
          continue;
        }
        // A cancelled owner may return an empty result without throwing.
        // Never accept that as quiescent success while an older live owner
        // can still lint the final bytes.
        if (hasLiveReplacement(selected)) continue;
        this.emit({
          trailing,
          keyKind: crossGeneration ? "generation" : "exact",
          outcome: "ok",
        });
        if (next.version === seen) {
          break;
        }
      }
      const waiters = next.waiters;
      next.waiters = [];
      for (const waiter of waiters) {
        waiter.resolve(latest as T);
      }
      return latest as T;
    } finally {
      this.active.delete(key);
      const refs = (this.absoluteRefs.get(absolute) ?? 1) - 1;
      if (refs <= 0) {
        this.absoluteRefs.delete(absolute);
      } else {
        this.absoluteRefs.set(absolute, refs);
      }
    }
  }

  /** Test/observability hook: number of files with an active drain. */
  get activeCount(): number {
    return this.active.size;
  }
}
