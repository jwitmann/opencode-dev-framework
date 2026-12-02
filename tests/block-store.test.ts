import { describe, expect, it } from "vitest";
import {
  BLOCK_COUNT_KEY_PREFIX,
  createBlockStore,
  createStuckSnapshotStore,
  STUCK_SNAPSHOT_KEY_PREFIX,
  type StorageLike,
} from "../src/core/block-store";

/** In-memory ctx.storage stub that records every key it sees. */
function stubStorage() {
  const data = new Map<string, unknown>();
  const seen: string[] = [];
  const storage = {
    data,
    seen,
    get: async (key: string) => {
      seen.push(`get:${key}`);
      return data.get(key) as never;
    },
    set: async (key: string, value: never) => {
      seen.push(`set:${key}`);
      data.set(key, value);
    },
    remove: async (key: string) => {
      seen.push(`remove:${key}`);
      data.delete(key);
    },
  };
  return { storage: storage as unknown as StorageLike, data, seen };
}

function throwingStorage(): StorageLike {
  return {
    get: async () => {
      throw new Error("storage down");
    },
    set: async () => {
      throw new Error("storage down");
    },
    remove: async () => {
      throw new Error("storage down");
    },
  };
}

describe("block store (Phase 23)", () => {
  it("counts 1-2-3 then clears back to zero (memory mode)", async () => {
    const store = createBlockStore(undefined);
    expect(await store.increment("s")).toBe(1);
    expect(await store.increment("s")).toBe(2);
    expect(await store.increment("s")).toBe(3);
    expect(await store.get("s")).toBe(3);
    await store.clear("s");
    expect(await store.get("s")).toBe(0);
    expect(store.size).toBe(0);
  });

  it("tracks sessions independently", async () => {
    const store = createBlockStore(undefined);
    await store.increment("a");
    await store.increment("a");
    await store.increment("b");
    expect(await store.get("a")).toBe(2);
    expect(await store.get("b")).toBe(1);
    expect(store.size).toBe(2);
  });

  it("namespaces count keys by session", async () => {
    const { storage, seen } = stubStorage();
    const store = createBlockStore(storage);
    await store.increment("sess-1");
    expect(seen).toContain(`set:${BLOCK_COUNT_KEY_PREFIX}sess-1`);
  });

  it("persists across two store instances over shared storage (reload)", async () => {
    const { storage } = stubStorage();
    const first = createBlockStore(storage);
    await first.increment("sess");
    await first.increment("sess");

    // Fresh setup after reload: a new store over the same storage continues 2 -> 3.
    const second = createBlockStore(storage);
    expect(await second.get("sess")).toBe(2);
    expect(await second.increment("sess")).toBe(3);
  });

  it("falls back to memory when storage throws (and reports degraded)", async () => {
    const store = createBlockStore(throwingStorage());
    expect(store.isDegraded()).toBe(false);
    expect(await store.increment("s")).toBe(1);
    expect(await store.increment("s")).toBe(2);
    expect(await store.get("s")).toBe(2);
    await store.clear("s");
    expect(await store.get("s")).toBe(0);
    expect(store.isDegraded()).toBe(true);
  });

  it("ignores corrupt stored values instead of propagating them", async () => {
    const { storage, data } = stubStorage();
    data.set(`${BLOCK_COUNT_KEY_PREFIX}s`, "garbage");
    const store = createBlockStore(storage);
    expect(await store.get("s")).toBe(0);
    // Next increment starts from zero and overwrites the corrupt value.
    expect(await store.increment("s")).toBe(1);
  });

  it("set restores an observed count through storage and the live map", async () => {
    const { storage, data } = stubStorage();
    const shared = new Map<string, number>();
    const store = createBlockStore(storage, shared);
    await store.increment("s");
    await store.increment("s");
    await store.set("s", 1);
    expect(await store.get("s")).toBe(1);
    expect(shared.get("s")).toBe(1);
    expect(data.get(`${BLOCK_COUNT_KEY_PREFIX}s`)).toBe(1);
  });

  it("write-through cache keeps the shared map live for status rendering", async () => {
    const { storage } = stubStorage();
    const shared = new Map<string, number>();
    const store = createBlockStore(storage, shared);
    await store.increment("s");
    expect(shared.get("s")).toBe(1);
    await store.clear("s");
    expect(shared.has("s")).toBe(false);
  });
});

describe("stuck snapshot store (Phase 30)", () => {
  const SNAP = { signature: "gate:test", files: ["b.ts", "a.ts"], repeats: 0 };

  it("records and reads back a snapshot with sorted files (memory mode)", async () => {
    const store = createStuckSnapshotStore(undefined);
    expect(await store.get("s")).toBeUndefined();
    await store.record("s", SNAP);
    expect(await store.get("s")).toEqual({
      signature: "gate:test",
      files: ["a.ts", "b.ts"],
      repeats: 0,
    });
    await store.clear("s");
    expect(await store.get("s")).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it("persists across two store instances over shared storage (reload)", async () => {
    const { storage } = stubStorage();
    await createStuckSnapshotStore(storage).record("s", { ...SNAP, repeats: 1 });
    const reloaded = createStuckSnapshotStore(storage);
    expect(await reloaded.get("s")).toEqual({
      signature: "gate:test",
      files: ["a.ts", "b.ts"],
      repeats: 1,
    });
  });

  it("namespaces snapshot keys by session", async () => {
    const { storage, seen } = stubStorage();
    const store = createStuckSnapshotStore(storage);
    await store.record("s", SNAP);
    expect(seen).toContain(`set:${STUCK_SNAPSHOT_KEY_PREFIX}s`);
  });

  it("ignores corrupt stored values instead of propagating them", async () => {
    const { storage, data } = stubStorage();
    data.set(`${STUCK_SNAPSHOT_KEY_PREFIX}s`, { signature: 42, files: "nope" });
    const store = createStuckSnapshotStore(storage);
    expect(await store.get("s")).toBeUndefined();
    await store.record("s", SNAP);
    expect(await store.get("s")).toEqual({
      signature: "gate:test",
      files: ["a.ts", "b.ts"],
      repeats: 0,
    });
  });

  it("falls back to memory when storage throws (and reports degraded)", async () => {
    const store = createStuckSnapshotStore(throwingStorage());
    await store.record("s", SNAP);
    expect(await store.get("s")).toEqual({
      signature: "gate:test",
      files: ["a.ts", "b.ts"],
      repeats: 0,
    });
    expect(store.isDegraded()).toBe(true);
  });
});
