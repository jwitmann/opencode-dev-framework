import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearSessionDirectory,
  resetRegistry,
  resolveChildSession,
} from "../src/core/registry";

describe("resolveChildSession in-flight sharing (plan 33 WP-16)", () => {
  beforeEach(() => {
    resetRegistry();
  });

  afterEach(() => {
    resetRegistry();
    vi.restoreAllMocks();
  });

  function gatedParenthood(parents: Record<string, string | null>) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    const getSession = async (id: string) => {
      calls.push(id);
      await gate;
      if (!(id in parents)) return null;
      return { parentID: parents[id] };
    };
    return { calls, getSession, release };
  }

  it("shares one host walk across concurrent first-walks", async () => {
    const { calls, getSession, release } = gatedParenthood({
      ses_child: "ses_parent",
      ses_parent: null,
    });
    const pending = [
      resolveChildSession("ses_child", getSession),
      resolveChildSession("ses_child", getSession),
      resolveChildSession("ses_child", getSession),
    ];
    // All three join before the first hop resolves: let the walk finish.
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    const results = await Promise.all(pending);
    for (const result of results) {
      expect(result).toEqual({ isChild: true, depth: 1 });
    }
    // One walk: the child hop plus the parent hop, not three walks.
    expect(calls).toEqual(["ses_child", "ses_parent"]);
  });

  it("a deletion mid-walk commits nothing, and the next call re-walks", async () => {
    const { calls, getSession, release } = gatedParenthood({
      ses_child: "ses_parent",
      ses_parent: null,
    });
    const pending = resolveChildSession("ses_child", getSession);
    await new Promise((resolve) => setTimeout(resolve, 10));
    clearSessionDirectory("ses_child");
    release();
    // The orphaned walk still resolves for its own caller.
    await expect(pending).resolves.toEqual({ isChild: true, depth: 1 });
    // But it committed nothing: the next call walks again.
    calls.length = 0;
    await expect(resolveChildSession("ses_child", getSession)).resolves.toEqual({
      isChild: true,
      depth: 1,
    });
    expect(calls).toEqual(["ses_child", "ses_parent"]);
  });

  it("a failed walk never poisons later calls", async () => {
    let failures = 1;
    const calls: string[] = [];
    const getSession = async (id: string) => {
      calls.push(id);
      if (failures > 0) {
        failures -= 1;
        throw new Error("host gone");
      }
      return { parentID: id === "ses_child" ? "ses_parent" : null };
    };
    await expect(resolveChildSession("ses_child", getSession)).resolves.toEqual({
      isChild: false,
      depth: null,
    });
    await expect(resolveChildSession("ses_child", getSession)).resolves.toEqual({
      isChild: true,
      depth: 1,
    });
    expect(calls).toEqual(["ses_child", "ses_child", "ses_parent"]);
  });
});
