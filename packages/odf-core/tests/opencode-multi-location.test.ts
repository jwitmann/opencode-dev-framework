import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../src/adapters/opencode/index";
import type { StorageLike } from "../src/core/block-store";
import { clearConfigCache } from "../src/core/config";
import { drainRuntimeStatusWrites } from "../src/core/runtime-status";

const runLog = vi.hoisted(() => ({ calls: [] as Array<{ command: string[]; cwd?: string }> }));

vi.mock("../src/core/host", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/host")>();
  return {
    ...original,
    runCommand: async (
      command: Parameters<typeof original.runCommand>[0],
      options?: Parameters<typeof original.runCommand>[1],
    ) => {
      runLog.calls.push({ command: [...command], cwd: options?.cwd });
      if (command[0] === "git") {
        return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    },
  };
});

type HookCallback = (event: never) => Promise<void> | void;
type ToolDef = {
  name: string;
  execute: (input: unknown, context?: unknown) => Promise<{ content: string }>;
};
type Cleanup = () => Promise<void> | void;

interface StubLocation {
  ctx: Record<string, unknown>;
  sessionHooks: Map<string, HookCallback>;
  toolHooks: Map<string, HookCallback>;
  addedTools: Map<string, ToolDef>;
  synthetic: ReturnType<typeof vi.fn>;
  prompt: ReturnType<typeof vi.fn>;
  storageRemove: ReturnType<typeof vi.fn>;
  pushEvent: (event: unknown) => void;
  subscribeOptions: Array<{ signal?: AbortSignal; types?: string[] }>;
}

function makeConfigYml(profile = "standard"): string {
  return [
    `profile: ${profile}`,
    "protect:",
    '  - ".env*"',
    "commands:",
    '  typecheck: "true"',
    "gate:",
    "  require_review: false",
    "  run_typecheck: true",
    "  run_tests: false",
    "  skip_unchanged: false",
    "",
  ].join("\n");
}

function createLocationCtx(locationDir: string, projectDir?: string): StubLocation {
  const sessionHooks = new Map<string, HookCallback>();
  const toolHooks = new Map<string, HookCallback>();
  const addedTools = new Map<string, ToolDef>();
  const synthetic = vi.fn(async (_input: { sessionID: string; text?: string }) => ({}));
  const prompt = vi.fn(async (_input: { sessionID: string; text?: string }) => ({}));
  const storageRemove = vi.fn(async (_key: string) => {});
  const storage: StorageLike = {
    get: async () => undefined,
    set: async () => {},
    remove: storageRemove,
  };
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  const subscribeOptions: Array<{ signal?: AbortSignal; types?: string[] }> = [];

  const pushEvent = (event: unknown) => {
    queue.push(event);
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };

  const ctx = {
    location: {
      directory: locationDir,
      ...(projectDir !== undefined
        ? { project: { id: "proj-1", directory: projectDir, canonical: projectDir } }
        : {}),
    },
    storage,
    session: {
      hook: vi.fn(async (name: string, callback: HookCallback) => {
        sessionHooks.set(name, callback);
        return { dispose: async () => {} };
      }),
      get: vi.fn(async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        location: { directory: locationDir },
      })),
      prompt,
      synthetic,
    },
    permission: {
      hook: vi.fn(async (name: string, callback: HookCallback) => {
        sessionHooks.set(`permission:${name}`, callback);
        return { dispose: async () => {} };
      }),
    },
    tool: {
      hook: vi.fn(async (name: string, callback: HookCallback) => {
        toolHooks.set(name, callback);
        return { dispose: async () => {} };
      }),
      transform: vi.fn(async (callback: (editor: { add: (t: ToolDef) => void }) => void) => {
        callback({
          add: (t) => addedTools.set(t.name, t),
        });
        return { dispose: async () => {} };
      }),
    },
    command: {
      transform: vi.fn(async () => ({ dispose: async () => {} })),
      list: vi.fn(async () => ({ location: { directory: locationDir }, data: [] })),
    },
    event: {
      subscribe: (input?: { signal?: AbortSignal; types?: string[] }) => {
        subscribeOptions.push(input ?? {});
        return {
          [Symbol.asyncIterator]: () =>
            (async function* () {
              while (!input?.signal?.aborted) {
                if (queue.length === 0) {
                  await new Promise<void>((resolve) => {
                    const done = () => {
                      input?.signal?.removeEventListener("abort", done);
                      resolve();
                    };
                    wake = done;
                    input?.signal?.addEventListener("abort", done, { once: true });
                  });
                  continue;
                }
                yield queue.shift();
              }
            })(),
        };
      },
    },
    app: { version: "2.7.0" },
  };
  return {
    ctx,
    sessionHooks,
    toolHooks,
    addedTools,
    synthetic,
    prompt,
    storageRemove,
    pushEvent,
    subscribeOptions,
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("OpenCode multi-location state isolation", () => {
  let baseDir: string;
  let cleanups: Cleanup[];

  beforeEach(() => {
    clearConfigCache();
    runLog.calls = [];
    baseDir = mkdtempSync(join(tmpdir(), "df-oc-loc-"));
    cleanups = [];
  });

  afterEach(async () => {
    for (const cleanup of cleanups) {
      try {
        await cleanup();
      } catch {
        // best-effort teardown
      }
    }
    await drainRuntimeStatusWrites();
    clearConfigCache();
    rmSync(baseDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
    vi.restoreAllMocks();
  });

  async function setupLocation(stub: StubLocation): Promise<void> {
    const mod = plugin as unknown as { setup: (c: unknown) => Promise<Cleanup | undefined> };
    const cleanup = await mod.setup(stub.ctx);
    if (cleanup) cleanups.push(cleanup);
  }

  it("keeps two simultaneous locations' guardrails and constitution live", async () => {
    const dirA = join(baseDir, "projA");
    const dirB = join(baseDir, "projB");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    writeFileSync(join(dirA, ".dev-framework.yml"), makeConfigYml("strict"), "utf8");
    writeFileSync(join(dirB, ".dev-framework.yml"), makeConfigYml("strict"), "utf8");

    const a = createLocationCtx(dirA, dirA);
    const b = createLocationCtx(dirB, dirB);
    await setupLocation(a);
    await setupLocation(b);

    const guardA = a.toolHooks.get("execute.before") as (e: unknown) => Promise<unknown>;
    await expect(
      guardA({ tool: "edit", sessionID: "ses_a", input: { path: join(dirA, ".env") } }),
    ).rejects.toThrow(/protected path/);
    await expect(
      guardA({ tool: "edit", sessionID: "ses_a", input: { path: join(dirA, ".env") } }),
    ).rejects.toThrow(/protected path/);

    const ctxHookA = a.sessionHooks.get("context") as (e: unknown) => Promise<void>;
    const sysA: Array<{ type: string; text: string }> = [];
    await ctxHookA({ sessionID: "ses_a", system: sysA, messages: [] });
    expect(sysA.length).toBeGreaterThan(0);

    const guardB = b.toolHooks.get("execute.before") as (e: unknown) => Promise<unknown>;
    await expect(
      guardB({ tool: "edit", sessionID: "ses_b", input: { path: join(dirB, ".env") } }),
    ).rejects.toThrow(/protected path/);
  });

  it("subdirectory location resolves root config/state root and cannot silence root", async () => {
    const rootDir = join(baseDir, "repo");
    const subDir = join(rootDir, "packages", "pkg");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(rootDir, ".dev-framework.yml"), makeConfigYml("standard"), "utf8");

    const root = createLocationCtx(rootDir, rootDir);
    const sub = createLocationCtx(subDir, rootDir);
    await setupLocation(root);
    await setupLocation(sub);

    const subGuard = sub.toolHooks.get("execute.before") as (e: unknown) => Promise<unknown>;
    await expect(
      subGuard({ tool: "edit", sessionID: "ses_sub", input: { path: ".env" } }),
    ).rejects.toThrow(/protected path/);

    // Root's hooks must still be live after subdirectory setup.
    const rootGuard = root.toolHooks.get("execute.before") as (e: unknown) => Promise<unknown>;
    await expect(
      rootGuard({ tool: "edit", sessionID: "ses_root", input: { path: ".env" } }),
    ).rejects.toThrow(/protected path/);

    // Subdirectory's custom tools run against project root, not subdirectory.
    const verifyTool = sub.addedTools.get("dev_framework_verify");
    expect(verifyTool).toBeDefined();
    await verifyTool?.execute({}, undefined);
    const cwdRuns = runLog.calls.filter((c) => c.command[0] !== "git");
    expect(cwdRuns.length).toBeGreaterThan(0);
    for (const call of cwdRuns) {
      expect(call.cwd).toBe(rootDir);
    }
  });

  it("one location's event loop is not killed by another location's setup", async () => {
    const dirA = join(baseDir, "projA");
    const dirB = join(baseDir, "projB");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    writeFileSync(join(dirA, ".dev-framework.yml"), makeConfigYml("standard"), "utf8");
    writeFileSync(join(dirB, ".dev-framework.yml"), makeConfigYml("standard"), "utf8");

    const a = createLocationCtx(dirA, dirA);
    const b = createLocationCtx(dirB, dirB);
    await setupLocation(a);
    await setupLocation(b);

    a.pushEvent({
      type: "session.deleted",
      data: { sessionID: "ses_a_delete" },
      location: { directory: dirA },
    });
    await waitFor(() => a.storageRemove.mock.calls.length > 0);
    expect(a.storageRemove).toHaveBeenCalledWith("df:blocks:ses_a_delete");
  });
});
