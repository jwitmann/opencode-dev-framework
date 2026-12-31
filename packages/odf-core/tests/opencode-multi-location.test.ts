import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../src/adapters/opencode/index";
import { getLocationState, openCodeLocationKey } from "../src/adapters/opencode/location-state";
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
      if (command[0] === "false") {
        return { stdout: "", stderr: "", exitCode: 1, timedOut: false };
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

function makeConfigYml(
  profile = "standard",
  typecheckCommand = "true",
  skipUnchanged = false,
): string {
  return [
    `profile: ${profile}`,
    "protect:",
    '  - ".env*"',
    "commands:",
    `  typecheck: "${typecheckCommand}"`,
    "gate:",
    "  require_review: false",
    "  run_typecheck: true",
    "  run_tests: false",
    `  skip_unchanged: ${skipUnchanged}`,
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

  it("tools prefer this Location's own state over a sibling sharing the project root", async () => {
    const rootDir = join(baseDir, "repo-tools");
    const subDir = join(rootDir, "packages", "pkg");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(rootDir, ".dev-framework.yml"),
      makeConfigYml("standard", "true", true),
      "utf8",
    );

    const root = createLocationCtx(rootDir, rootDir);
    const sub = createLocationCtx(subDir, rootDir);
    await setupLocation(root);
    await setupLocation(sub);

    const rootState = getLocationState(openCodeLocationKey({ directory: rootDir }));
    const subState = getLocationState(openCodeLocationKey({ directory: subDir }));
    expect(rootState).toBeDefined();
    expect(subState).toBeDefined();
    expect(subState?.directory).toBe(rootDir);

    const ignoreTool = sub.addedTools.get("dev_framework_ignore");
    expect(ignoreTool).toBeDefined();
    await ignoreTool?.execute({ patterns: ["scratch/**"] });
    expect(subState?.sessionIgnores).toEqual(["scratch/**"]);
    expect(rootState?.sessionIgnores).toEqual([]);

    const afterHook = sub.toolHooks.get("execute.after") as (e: unknown) => Promise<unknown>;
    await afterHook({
      tool: "edit",
      sessionID: "ses_sub_tools",
      input: { filePath: "src/a.ts" },
      status: "completed",
      result: {},
    });
    expect(subState?.tracker.getChangedFiles()).toContain("packages/pkg/src/a.ts");
    expect(rootState?.tracker.getChangedFiles()).toEqual([]);
    const statusTool = sub.addedTools.get("dev_framework_status");
    const status = await statusTool?.execute({});
    expect(status?.content).toContain("packages/pkg/src/a.ts");
    const statusSlash = await statusTool?.execute({ directory: `${rootDir}/` });
    expect(statusSlash?.content).toContain("packages/pkg/src/a.ts");

    if (rootState === undefined || subState === undefined) {
      throw new Error("expected both Location states");
    }
    // verify consults this Location's tracker: subState has changed files,
    // rootState is empty, so skip_unchanged runs only if own state is used.
    runLog.calls = [];
    const verifyTool = sub.addedTools.get("dev_framework_verify");
    await verifyTool?.execute({ directory: `${rootDir}/` });
    expect(runLog.calls.some((c) => c.command[0] === "true")).toBe(true);

    // update records applied templates in this Location's tracker, not root's.
    const rootFilesBefore = rootState.tracker.getChangedFiles().length;
    const subFilesBefore = subState.tracker.getChangedFiles().length;
    const updateTool = sub.addedTools.get("dev_framework_update");
    const updated = await updateTool?.execute({ directory: `${rootDir}/` });
    expect(updated?.content).toContain("Applied");
    expect(rootState.tracker.getChangedFiles().length).toBe(rootFilesBefore);
    expect(subState.tracker.getChangedFiles().length).toBeGreaterThan(subFilesBefore);

    const initTool = sub.addedTools.get("dev_framework_init");
    const initialized = await initTool?.execute({ directory: `${rootDir}/` });
    expect(initialized?.content).toContain(`templates into ${rootDir}.`);
    const setProfileTool = sub.addedTools.get("dev_framework_set_profile");
    await setProfileTool?.execute({ profile: "advisory", directory: `${rootDir}/` });
    expect(subState.config.profile).toBe("advisory");
    const runtimeTool = sub.addedTools.get("dev_framework_runtime");
    const runtime = await runtimeTool?.execute({ directory: `${rootDir}/` });
    expect(runtime?.content.length).toBeGreaterThan(0);
  });

  it("net gate verifies session ownership against the exact Location under a shared root", async () => {
    const rootDir = join(baseDir, "repo-owner");
    const subDir = join(rootDir, "packages", "pkg");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(rootDir, ".dev-framework.yml"), makeConfigYml("standard", "false"), "utf8");

    const sub = createLocationCtx(subDir, rootDir);
    (sub.ctx.session as { get: ReturnType<typeof vi.fn> }).get = vi.fn(
      async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        location: { directory: rootDir },
      }),
    );
    await setupLocation(sub);

    // No location stamp: event filter passes, so session ownership must reject
    // the root-owned session because this Location's directory is the subdir.
    sub.pushEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "ses_root_owned_net" },
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(sub.synthetic).not.toHaveBeenCalled();
    expect(runLog.calls.some((c) => c.command[0] === "false")).toBe(false);
  });

  it("filesystem.changed relative paths resolve against the Location directory", async () => {
    const rootDir = join(baseDir, "repo-fs-rel");
    const subDir = join(rootDir, "packages", "pkg");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(rootDir, ".dev-framework.yml"), makeConfigYml("standard"), "utf8");

    const sub = createLocationCtx(subDir, rootDir);
    await setupLocation(sub);
    sub.pushEvent({
      type: "filesystem.changed",
      data: { file: "note.md" },
      location: { directory: subDir },
    });
    const subState = getLocationState(openCodeLocationKey({ directory: subDir }));
    await waitFor(() => subState?.tracker.has("packages/pkg/note.md", rootDir) === true);
    expect(subState?.tracker.has("note.md", rootDir)).toBe(false);
  });

  it("dev_framework_ignore refuses session-scoped ignores without a live state", async () => {
    const rootDir = join(baseDir, "repo-ignore-nostate");
    const otherDir = join(baseDir, "other-ignore");
    mkdirSync(rootDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(rootDir, ".dev-framework.yml"), makeConfigYml("standard"), "utf8");
    writeFileSync(join(otherDir, ".dev-framework.yml"), makeConfigYml("standard"), "utf8");

    const root = createLocationCtx(rootDir, rootDir);
    await setupLocation(root);
    const ignoreTool = root.addedTools.get("dev_framework_ignore");
    const refused = await ignoreTool?.execute({
      directory: `${otherDir}/`,
      patterns: ["scratch/**"],
    });
    expect(refused?.content.startsWith(`No live session for ${otherDir}:`)).toBe(true);
    expect(refused?.content).not.toContain("Ignored for this session");
    const stored = await ignoreTool?.execute({
      directory: `${otherDir}/`,
      patterns: ["scratch/**"],
      store: true,
    });
    expect(stored?.content).toContain("kept in config only");
  });

  it("gates a root-Location session event only in the root Location, not a subdirectory sibling", async () => {
    const rootDir = join(baseDir, "repo-events");
    const subDir = join(rootDir, "packages", "pkg");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(rootDir, ".dev-framework.yml"), makeConfigYml("standard", "false"), "utf8");

    const root = createLocationCtx(rootDir, rootDir);
    const sub = createLocationCtx(subDir, rootDir);
    await setupLocation(root);
    await setupLocation(sub);

    // `ctx.event.subscribe` is global across Locations: every Location's
    // subscriber receives the same bus event.
    const succeeded = {
      type: "session.execution.succeeded",
      data: { sessionID: "ses_root_event" },
      location: { directory: rootDir },
    };
    root.pushEvent(succeeded);
    sub.pushEvent(succeeded);
    await waitFor(() => root.synthetic.mock.calls.length > 0);
    // Give the sibling Location's loop time to (wrongly) claim the same event.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(root.synthetic).toHaveBeenCalledTimes(1);
    expect(sub.synthetic).not.toHaveBeenCalled();

    // `filesystem.changed` skips session-ownership checks, so it isolates the
    // Location filter itself: only the root Location may track the file.
    const fsEvent = {
      type: "filesystem.changed",
      data: { file: join(rootDir, "root-note.md") },
      location: { directory: rootDir },
    };
    root.pushEvent(fsEvent);
    sub.pushEvent(fsEvent);
    const rootState = getLocationState(openCodeLocationKey({ directory: rootDir }));
    const subState = getLocationState(openCodeLocationKey({ directory: subDir }));
    await waitFor(() => rootState?.tracker.has("root-note.md", rootDir) === true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(subState?.tracker.has("root-note.md", rootDir)).toBe(false);
  });

  it("ignores events stamped for another Location directory", async () => {
    const dirA = join(baseDir, "projA-foreign");
    mkdirSync(dirA, { recursive: true });
    writeFileSync(join(dirA, ".dev-framework.yml"), makeConfigYml("standard"), "utf8");
    const a = createLocationCtx(dirA, dirA);
    await setupLocation(a);

    a.pushEvent({
      type: "session.deleted",
      data: { sessionID: "ses_foreign" },
      location: { directory: join(baseDir, "somewhere-else") },
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(a.storageRemove).not.toHaveBeenCalled();

    a.pushEvent({
      type: "session.deleted",
      data: { sessionID: "ses_own" },
      location: { directory: dirA },
    });
    await waitFor(() => a.storageRemove.mock.calls.length > 0);
    expect(a.storageRemove).toHaveBeenCalledWith("df:blocks:ses_own");
  });
});
