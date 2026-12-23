import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBlockStore, createStuckSnapshotStore } from "../src/core/block-store";
import { clearConfigCache, loadConfig } from "../src/core/config";
import { createChangedFileTracker } from "../src/core/gate";
import { createPassCache } from "../src/core/harness";
import type { RunCommand } from "../src/core/host";
import { createLintLimiter } from "../src/core/lint";
import {
  ensurePrecommitProbed,
  type HookState,
  runPerEditLint,
  stampRuntimeStatus,
} from "../src/core/run-hooks";
import { drainRuntimeStatusWrites, readRuntimeStatus } from "../src/core/runtime-status";
import { snapshotEnforceable } from "../src/core/weakening";

/**
 * Plan 33 WP-07: the pre-commit capability probe is single-flighted on the
 * per-project generation state. Concurrent callers share one
 * `pre-commit --version` operation and retain the same boolean result,
 * then run their own lint; a rejection clears so a later call retries.
 */
describe("ensurePrecommitProbed", () => {
  let directory: string;

  function writeProfile(body: string): void {
    writeFileSync(join(directory, ".dev-framework.yml"), body, "utf8");
  }

  function stubState(overrides: { run: RunCommand }): HookState {
    writeProfile("profile: standard\nprecommit: auto\n");
    const config = loadConfig(directory);
    return {
      directory,
      config,
      log: (async () => {}) as HookState["log"],
      run: overrides.run,
      tracker: createChangedFileTracker(),
      constitution: null,
      initialEnforceable: snapshotEnforceable(config),
      blockCounts: new Map(),
      blocks: createBlockStore(undefined),
      stuckSnapshots: createStuckSnapshotStore(undefined),
      lintLimiter: createLintLimiter(),
      passCache: createPassCache(),
      sessionIgnores: [],
      lastConfigCheck: 0,
      lastIdleHandled: new Map(),
      inFlightGate: new Set(),
    } as HookState;
  }

  /** A probe runner that blocks until released, counting invocations. */
  function deferredProbe() {
    let spawns = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = (async (command: string[]) => {
      if (command[0] === "pre-commit") {
        spawns += 1;
        await gate;
        return { stdout: "3.7.0", stderr: "", exitCode: 0, timedOut: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    }) as RunCommand;
    return { run, release, spawns: () => spawns };
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "odf-probe-"));
  });

  afterEach(async () => {
    await drainRuntimeStatusWrites();
    rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("shares one probe across concurrent callers with the same result", async () => {
    const probe = deferredProbe();
    const state = stubState({ run: probe.run });
    const first = ensurePrecommitProbed(state, state.run, state.directory);
    const second = ensurePrecommitProbed(state, state.run, state.directory);
    // Both are parked on the gate: release once, both settle.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(probe.spawns()).toBe(1);
    probe.release();
    await first;
    await second;
    expect(probe.spawns()).toBe(1);
    expect(state.precommitAvailable).toBe(true);
  });

  it("reuses true and false resolutions without re-spawning", async () => {
    const probe = deferredProbe();
    const state = stubState({ run: probe.run });
    probe.release();
    await ensurePrecommitProbed(state, state.run, state.directory);
    expect(state.precommitAvailable).toBe(true);
    expect(probe.spawns()).toBe(1);
    await ensurePrecommitProbed(state, state.run, state.directory);
    expect(probe.spawns()).toBe(1);
  });

  it("caches a nonzero availability result as false", async () => {
    let spawns = 0;
    const run = (async () => {
      spawns += 1;
      return { stdout: "", stderr: "no pre-commit", exitCode: 1, timedOut: false };
    }) as RunCommand;
    const state = stubState({ run });
    await ensurePrecommitProbed(state, state.run, state.directory);
    expect(state.precommitAvailable).toBe(false);
    await ensurePrecommitProbed(state, state.run, state.directory);
    expect(spawns).toBe(1);
  });

  it("clears a rejected probe so a later call retries", async () => {
    let calls = 0;
    const run = (async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("spawn ENOENT");
      }
      return { stdout: "3.7.0", stderr: "", exitCode: 0, timedOut: false };
    }) as RunCommand;
    const state = stubState({ run });
    await expect(ensurePrecommitProbed(state, state.run, state.directory)).rejects.toThrow(
      "spawn ENOENT",
    );
    expect(state.precommitAvailable).toBeUndefined();
    expect(state.precommitProbe).toBeUndefined();
    await ensurePrecommitProbed(state, state.run, state.directory);
    expect(state.precommitAvailable).toBe(true);
    expect(calls).toBe(2);
  });

  it("spawns nothing when linting is off or precommit is not auto", async () => {
    let spawns = 0;
    const run = (async () => {
      spawns += 1;
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    }) as RunCommand;
    // Lint disabled: no probe even with precommit auto.
    const noLint = stubState({ run });
    writeProfile("profile: standard\nprecommit: auto\non_edit:\n  lint: false\n");
    clearConfigCache();
    noLint.config = loadConfig(directory);
    await ensurePrecommitProbed(noLint, noLint.run, noLint.directory);
    expect(spawns).toBe(0);
    expect(noLint.precommitAvailable).toBeUndefined();
    // Precommit off: no probe even with linting on.
    const off = stubState({ run });
    writeProfile("profile: standard\nprecommit: off\n");
    clearConfigCache();
    off.config = loadConfig(directory);
    await ensurePrecommitProbed(off, off.run, off.directory);
    expect(spawns).toBe(0);
  });

  it("runPerEditLint shares one probe across concurrent edits", async () => {
    const probe = deferredProbe();
    const logged: string[] = [];
    const state = {
      ...stubState({ run: probe.run }),
      log: (async (_level: unknown, message: unknown) => {
        logged.push(String(message));
      }) as HookState["log"],
    } as HookState;
    const first = runPerEditLint(state, "a.txt");
    const second = runPerEditLint(state, "b.txt");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(probe.spawns()).toBe(1);
    probe.release();
    await first;
    await second;
    // One probe, but each edit still runs its own (skipped) lint.
    expect(probe.spawns()).toBe(1);
    expect(state.precommitAvailable).toBe(true);
  });
});

describe("stampRuntimeStatus ordering (plan 33 WP-09.3)", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "odf-stamp-"));
  });

  afterEach(async () => {
    await drainRuntimeStatusWrites();
    rmSync(directory, { recursive: true, force: true });
  });

  /** Poll a fire-and-forget stamp until its snapshot lands (or time out). */
  async function awaitSnapshot(): Promise<void> {
    const started = Date.now();
    for (;;) {
      if ((await readRuntimeStatus(directory)) !== null) {
        return;
      }
      if (Date.now() - started > 5000) {
        throw new Error("runtime snapshot never landed");
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it("lands concurrent stamps newest-last", async () => {
    stampRuntimeStatus(directory, "experimental.idle", "armed");
    stampRuntimeStatus(directory, "experimental.idle", "idle");
    await awaitSnapshot();
    // Let a trailing write (if any) settle, then read the final state.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await readRuntimeStatus(directory))?.continuation).toBe("idle");
  });

  it("lands concurrent stamps newest-last in reverse order", async () => {
    stampRuntimeStatus(directory, "experimental.idle", "idle");
    stampRuntimeStatus(directory, "experimental.idle", "armed");
    await awaitSnapshot();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await readRuntimeStatus(directory))?.continuation).toBe("armed");
  });
});
