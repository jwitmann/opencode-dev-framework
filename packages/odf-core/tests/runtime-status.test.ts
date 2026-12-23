import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderRuntimeStatus, renderRuntimeStatusLine } from "../src/core/format-status";
import { stampRuntimeStatus } from "../src/core/run-hooks";
import {
  claimSnapshotGeneration,
  drainRuntimeStatusWrites,
  invalidateFrameworkVersionCache,
  type RuntimeStatus,
  readRuntimeStatus,
  snapshotPath,
  writeRuntimeStatus,
} from "../src/core/runtime-status";

const packageJsonReads = vi.hoisted(() => ({ count: 0 }));

const fileWrites = vi.hoisted(() => ({
  count: 0,
  gate: null as null | ((path: unknown) => Promise<void>),
}));

// Counting call-through wrapper (plan 33 WP-09.2): every other fs
// operation behaves identically; only package.json reads are counted,
// proving the framework version resolves once per process.
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    readFile: (async (path: unknown, ...rest: unknown[]) => {
      if (typeof path === "string" && path.endsWith("package.json")) {
        packageJsonReads.count += 1;
      }
      return (original.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as typeof original.readFile,
    writeFile: (async (...args: unknown[]) => {
      fileWrites.count += 1;
      const gate = fileWrites.gate;
      if (gate !== null) {
        await gate(args[0]);
      }
      return (original.writeFile as (...args: unknown[]) => Promise<unknown>)(...args);
    }) as typeof original.writeFile,
  };
});

/** Bounded wait so a cross-directory blocking regression fails fast and still runs `finally`. */
async function bounded<T>(work: Promise<T>, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

describe("runtime status snapshot", () => {
  let dir: string;

  beforeEach(() => {
    fileWrites.gate = null;
    dir = mkdtempSync(join(tmpdir(), "df-runtime-"));
  });

  afterEach(async () => {
    fileWrites.gate = null;
    await drainRuntimeStatusWrites();
    rmSync(dir, { recursive: true, force: true });
  });

  it("round-trips a snapshot through the project directory", async () => {
    await writeRuntimeStatus(dir, { idleHookVia: "experimental.idle", continuation: "armed" });
    const snapshot = await readRuntimeStatus(dir);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.idleHookVia).toBe("experimental.idle");
    expect(snapshot?.continuation).toBe("armed");
    expect(typeof snapshot?.frameworkVersion).toBe("string");
    expect(snapshot?.frameworkVersion.length).toBeGreaterThan(0);
    expect(typeof snapshot?.updatedAt).toBe("string");
    expect(snapshotPath(dir)).toBe(join(dir, ".dev-framework/runtime-status.json"));
  });

  it("round-trips the Pi settlement hook value", async () => {
    await writeRuntimeStatus(dir, { idleHookVia: "settlement", continuation: "idle" });
    const snapshot = await readRuntimeStatus(dir);
    expect(snapshot?.idleHookVia).toBe("settlement");
    expect(snapshot?.continuation).toBe("idle");
  });

  it("resolves the real plugin version from the repo package.json", async () => {
    await writeRuntimeStatus(dir, { idleHookVia: "none", continuation: "fallback" });
    const snapshot = await readRuntimeStatus(dir);
    expect(snapshot?.frameworkVersion).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("returns null when no snapshot was written", async () => {
    await expect(readRuntimeStatus(dir)).resolves.toBeNull();
  });

  it("returns null for corrupt snapshots instead of throwing", async () => {
    mkdirSync(join(dir, ".dev-framework"), { recursive: true });
    writeFileSync(snapshotPath(dir), "{ not json", "utf8");
    await expect(readRuntimeStatus(dir)).resolves.toBeNull();
  });

  it("defaults unknown enum values instead of rejecting the snapshot", async () => {
    mkdirSync(join(dir, ".dev-framework"), { recursive: true });
    writeFileSync(
      snapshotPath(dir),
      JSON.stringify({
        frameworkVersion: "0.5.0",
        idleHookVia: "future-hook",
        continuation: "whatever",
        updatedAt: new Date().toISOString(),
      }),
      "utf8",
    );
    const snapshot = await readRuntimeStatus(dir);
    expect(snapshot?.idleHookVia).toBe("none");
    expect(snapshot?.continuation).toBe("armed");
  });

  it("round-trips template state", async () => {
    await writeRuntimeStatus(dir, {
      idleHookVia: "experimental.idle",
      continuation: "armed",
      templates: { state: "drifted", current: 7, total: 10, refresh: 1, add: 2 },
    });
    expect(await readRuntimeStatus(dir)).toMatchObject({
      templates: { state: "drifted", current: 7, total: 10, refresh: 1, add: 2 },
    });
  });

  it("tolerates snapshots without template state (older servers)", async () => {
    mkdirSync(join(dir, ".dev-framework"), { recursive: true });
    writeFileSync(
      snapshotPath(dir),
      JSON.stringify({
        frameworkVersion: "1.9.0",
        idleHookVia: "idle",
        continuation: "armed",
        updatedAt: new Date().toISOString(),
      }),
      "utf8",
    );
    const snapshot = await readRuntimeStatus(dir);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.templates).toBeUndefined();
  });

  it("drops invalid template state instead of rejecting the snapshot", async () => {
    mkdirSync(join(dir, ".dev-framework"), { recursive: true });
    writeFileSync(
      snapshotPath(dir),
      JSON.stringify({
        frameworkVersion: "1.9.0",
        idleHookVia: "idle",
        continuation: "armed",
        templates: { state: "whatever", current: "7" },
        updatedAt: new Date().toISOString(),
      }),
      "utf8",
    );
    const snapshot = await readRuntimeStatus(dir);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.templates).toBeUndefined();
  });

  it("reads a legacy-home snapshot when no new snapshot exists", async () => {
    mkdirSync(join(dir, ".opencode/opencode-dev-framework"), { recursive: true });
    writeFileSync(
      join(dir, ".opencode/opencode-dev-framework/runtime-status.json"),
      JSON.stringify({
        frameworkVersion: "1.9.0",
        idleHookVia: "idle",
        continuation: "armed",
        updatedAt: new Date().toISOString(),
      }),
      "utf8",
    );
    const snapshot = await readRuntimeStatus(dir);
    expect(snapshot?.frameworkVersion).toBe("1.9.0");
  });

  it("prefers the new home when both snapshots exist", async () => {
    const legacy = {
      frameworkVersion: "1.8.0",
      idleHookVia: "idle",
      continuation: "armed",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    mkdirSync(join(dir, ".opencode/opencode-dev-framework"), { recursive: true });
    writeFileSync(
      join(dir, ".opencode/opencode-dev-framework/runtime-status.json"),
      JSON.stringify(legacy),
      "utf8",
    );
    await writeRuntimeStatus(dir, { idleHookVia: "experimental.idle", continuation: "armed" });
    expect((await readRuntimeStatus(dir))?.idleHookVia).toBe("experimental.idle");
  });

  it("resolves the framework version once per process, not per write", async () => {
    invalidateFrameworkVersionCache();
    packageJsonReads.count = 0;
    const partial = { idleHookVia: "experimental.idle", continuation: "armed" } as const;
    await writeRuntimeStatus(dir, partial);
    const cold = packageJsonReads.count;
    expect(cold).toBeGreaterThan(0);
    await writeRuntimeStatus(dir, partial);
    await writeRuntimeStatus(dir, partial);
    expect(packageJsonReads.count).toBe(cold);
  });

  it("re-reads the framework version after invalidation", async () => {
    invalidateFrameworkVersionCache();
    packageJsonReads.count = 0;
    const partial = { idleHookVia: "none", continuation: "armed" } as const;
    await writeRuntimeStatus(dir, partial);
    const cold = packageJsonReads.count;
    invalidateFrameworkVersionCache();
    await writeRuntimeStatus(dir, partial);
    expect(packageJsonReads.count).toBe(cold * 2);
  });

  it("drops a superseded write so the newest request wins", async () => {
    const armed = { idleHookVia: "experimental.idle", continuation: "armed" } as const;
    const idle = { idleHookVia: "experimental.idle", continuation: "idle" } as const;
    fileWrites.count = 0;
    // Claim order is request order (both synchronous): the older armed
    // request must skip its file write once the newer idle request
    // exists, so only one snapshot lands and it reads idle.
    const older = writeRuntimeStatus(dir, armed, claimSnapshotGeneration(dir));
    const newer = writeRuntimeStatus(dir, idle, claimSnapshotGeneration(dir));
    await Promise.all([older, newer]);
    expect((await readRuntimeStatus(dir))?.continuation).toBe("idle");
    expect(fileWrites.count).toBe(1);
  });

  it("keeps newest-wins when the older request is armed-last", async () => {
    const armed = { idleHookVia: "experimental.idle", continuation: "armed" } as const;
    const idle = { idleHookVia: "experimental.idle", continuation: "idle" } as const;
    fileWrites.count = 0;
    const older = writeRuntimeStatus(dir, idle, claimSnapshotGeneration(dir));
    const newer = writeRuntimeStatus(dir, armed, claimSnapshotGeneration(dir));
    await Promise.all([older, newer]);
    expect((await readRuntimeStatus(dir))?.continuation).toBe("armed");
    expect(fileWrites.count).toBe(1);
  });

  it("rejects an older claimed write that starts after the newer write finished", async () => {
    const olderGeneration = claimSnapshotGeneration(dir);
    const newerGeneration = claimSnapshotGeneration(dir);
    fileWrites.count = 0;
    await writeRuntimeStatus(
      dir,
      { idleHookVia: "settlement", continuation: "idle" },
      newerGeneration,
    );
    await writeRuntimeStatus(
      dir,
      { idleHookVia: "settlement", continuation: "armed" },
      olderGeneration,
    );
    expect((await readRuntimeStatus(dir))?.continuation).toBe("idle");
    expect(fileWrites.count).toBe(1);
    // Both claims have now reached the writer and every write has drained,
    // so no older scan remains that needs the high-water mark. The entry is
    // reclaimed instead of retained for the process lifetime.
    const nextGeneration = claimSnapshotGeneration(dir);
    expect(nextGeneration).toBe(1);
    await writeRuntimeStatus(
      dir,
      { idleHookVia: "settlement", continuation: "idle" },
      nextGeneration,
    );
  });

  it("still chains unclaimed writes in call order", async () => {
    const first = { idleHookVia: "experimental.idle", continuation: "armed" } as const;
    const second = { idleHookVia: "experimental.idle", continuation: "idle" } as const;
    fileWrites.count = 0;
    await Promise.all([writeRuntimeStatus(dir, first), writeRuntimeStatus(dir, second)]);
    expect((await readRuntimeStatus(dir))?.continuation).toBe("idle");
    expect(fileWrites.count).toBe(2);
  });

  it("serializes per directory without blocking other directories", async () => {
    fileWrites.count = 0;
    const other = mkdtempSync(join(tmpdir(), "df-runtime-other-"));
    let release: () => void = () => {};
    let gated: Promise<void> = Promise.resolve();
    try {
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Hold only this directory's snapshot file: every other
      // directory's write must flow through while it is held.
      fileWrites.gate = async (path) => {
        if (typeof path === "string" && path.startsWith(dir)) {
          await held;
        }
      };
      const partial = { idleHookVia: "experimental.idle", continuation: "armed" } as const;
      gated = writeRuntimeStatus(dir, partial, claimSnapshotGeneration(dir));
      // The gated write has started once its file write is attempted.
      const started = Date.now();
      while (fileWrites.count === 0) {
        if (Date.now() - started > 5000) {
          throw new Error("gated write never started");
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await bounded(writeRuntimeStatus(other, partial, claimSnapshotGeneration(other)));
      expect((await readRuntimeStatus(other))?.continuation).toBe("armed");
      release();
      await gated;
      expect((await readRuntimeStatus(dir))?.continuation).toBe("armed");
    } finally {
      // Always release parked writes BEFORE drain or rmSync: an unreleased
      // promise stays in pendingSnapshots and would hang afterEach drain.
      release();
      fileWrites.gate = null;
      await Promise.allSettled([gated]);
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("drainRuntimeStatusWrites waits for in-flight writes, scoped per directory", async () => {
    const other = mkdtempSync(join(tmpdir(), "df-runtime-drain-"));
    let release: () => void = () => {};
    let pending: Promise<void> = Promise.resolve();
    let draining: Promise<void> = Promise.resolve();
    try {
      fileWrites.count = 0;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Hold only this directory's snapshot file: the drain below must
      // stay pending until the release, deterministically (the write holds
      // the gate — not a timing assumption).
      fileWrites.gate = async (path) => {
        if (typeof path === "string" && path.startsWith(dir)) {
          await held;
        }
      };
      const partial = { idleHookVia: "experimental.idle", continuation: "armed" } as const;
      pending = writeRuntimeStatus(dir, partial, claimSnapshotGeneration(dir));
      // The write has started once its file write is attempted.
      const started = Date.now();
      while (fileWrites.count === 0) {
        if (Date.now() - started > 5000) {
          throw new Error("gated write never started");
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      let drained = false;
      draining = drainRuntimeStatusWrites(dir).then(() => {
        drained = true;
      });
      for (let i = 0; i < 10 && !drained; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(drained).toBe(false);
      // Other directories drain independently while this one is held.
      await bounded(writeRuntimeStatus(other, partial, claimSnapshotGeneration(other)));
      expect((await readRuntimeStatus(other))?.continuation).toBe("armed");
      await bounded(drainRuntimeStatusWrites(other));
      release();
      await draining;
      expect(drained).toBe(true);
      await pending;
      expect((await readRuntimeStatus(dir))?.continuation).toBe("armed");
    } finally {
      release();
      fileWrites.gate = null;
      await Promise.allSettled([pending, draining]);
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("drainRuntimeStatusWrites resolves immediately when nothing is outstanding", async () => {
    await drainRuntimeStatusWrites(dir);
    await drainRuntimeStatusWrites();
  });

  it("writeRuntimeStatus never recreates a deleted project directory", async () => {
    const gone = mkdtempSync(join(tmpdir(), "df-runtime-gone-"));
    rmSync(gone, { recursive: true, force: true });
    const writesBefore = fileWrites.count;
    await writeRuntimeStatus(gone, { idleHookVia: "experimental.idle", continuation: "armed" });
    expect(fileWrites.count).toBe(writesBefore);
    expect(existsSync(gone)).toBe(false);
  });

  it("stampRuntimeStatus removed before its write lands never resurrects the directory", async () => {
    const gone = mkdtempSync(join(tmpdir(), "df-runtime-removed-"));
    stampRuntimeStatus(gone, "experimental.idle", "armed");
    rmSync(gone, { recursive: true, force: true });
    await drainRuntimeStatusWrites(gone);
    expect(existsSync(gone)).toBe(false);
  });
});

describe("renderRuntimeStatus", () => {
  const base: RuntimeStatus = {
    frameworkVersion: "0.5.0",
    idleHookVia: "experimental.idle",
    continuation: "armed",
    updatedAt: "2026-10-29T15:00:00.000Z",
  };

  it("renders null as not-reported, never as a negative hook claim", () => {
    const text = renderRuntimeStatus(null);
    expect(text).toContain("No runtime snapshot reported yet");
    expect(text).not.toContain("not registered");
  });

  it("renders version, hook method, and armed state", () => {
    const text = renderRuntimeStatus(base);
    expect(text).toContain("v0.5.0");
    expect(text).toContain("registered via experimental.idle");
    expect(text).toContain("armed — registered, not yet dispatched");
  });

  it("renders active continuation and unregistered hook distinctly", () => {
    expect(renderRuntimeStatus({ ...base, continuation: "idle" })).toContain("active");
    expect(
      renderRuntimeStatus({ ...base, idleHookVia: "none", continuation: "fallback" }),
    ).toContain("not registered — event-subscribe fallback only");
  });

  it("renders the Pi settlement hook without idle-boundary wording", () => {
    const text = renderRuntimeStatus({ ...base, idleHookVia: "settlement" });
    expect(text).toContain("Settlement hook: agent_before_settle");
    expect(text).not.toContain("experimental.idle");
    expect(text).not.toContain("turn-stopping");
  });

  it("renders template state unknown when the snapshot predates it", () => {
    const text = renderRuntimeStatus(base);
    expect(text).toContain("Templates: state unknown");
    expect(text).not.toContain("/df-update");
  });

  it("renders the three template states with the right command", () => {
    expect(
      renderRuntimeStatus({
        ...base,
        templates: { state: "current", current: 10, total: 10, refresh: 0, add: 0 },
      }),
    ).toContain("Templates: up to date (10/10 match)");
    const drifted = renderRuntimeStatus({
      ...base,
      templates: { state: "drifted", current: 7, total: 10, refresh: 1, add: 2 },
    });
    expect(drifted).toContain("Templates: drifted (1 to refresh, 2 to add)");
    expect(drifted).toContain("/df-update");
    expect(
      renderRuntimeStatus({
        ...base,
        templates: { state: "empty", current: 0, total: 10, refresh: 0, add: 10 },
      }),
    ).toContain("Templates: not installed — run /df-init");
  });
});

describe("renderRuntimeStatusLine", () => {
  const base: RuntimeStatus = {
    frameworkVersion: "1.23.0",
    idleHookVia: "experimental.idle",
    continuation: "armed",
    updatedAt: "2026-12-13T10:32:32.000Z",
  };

  it("renders version, snapshot time, and hook on one line", () => {
    expect(renderRuntimeStatusLine(base)).toEqual([
      "Runtime: framework v1.23.0 (snapshot as of 2026-12-13T10:32:32.000Z; idle hook: experimental.idle)",
    ]);
  });

  it("renders the no-hook case as fallback-only", () => {
    expect(renderRuntimeStatusLine({ ...base, idleHookVia: "none" })[0]).toContain(
      "idle hook: none (event-subscribe fallback only)",
    );
  });

  it("renders absent as not-loaded with the shared-backend hint, never a verdict", () => {
    const lines = renderRuntimeStatusLine(null);
    const text = lines.join("\n");
    expect(lines[0]).toContain("no snapshot recorded for this directory");
    expect(text).toContain("shared opencode");
    expect(text).toContain("backend started from another project");
    expect(text).toContain("--standalone");
  });
});
