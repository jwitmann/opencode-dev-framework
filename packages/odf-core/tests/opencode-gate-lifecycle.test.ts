import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../src/adapters/opencode/index";
import type { StorageLike } from "../src/core/block-store";
import { clearConfigCache } from "../src/core/config";
import { drainRuntimeStatusWrites } from "../src/core/runtime-status";

const hostControl = vi.hoisted(() => ({
  runs: [] as Array<{ command: string[]; cwd?: string; hadSignal: boolean }>,
  slowMode: "ignore" as "ignore" | "honor",
  slowMs: 150,
  signalAborts: 0,
}));

const completionCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock("../src/core/run-hooks", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/run-hooks")>();
  return {
    ...original,
    runCompletion: async (...args: Parameters<typeof original.runCompletion>) => {
      completionCalls.count += 1;
      return original.runCompletion(...args);
    },
  };
});

vi.mock("../src/core/host", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/host")>();
  return {
    ...original,
    runCommand: async (
      command: Parameters<typeof original.runCommand>[0],
      options?: Parameters<typeof original.runCommand>[1],
    ) => {
      hostControl.runs.push({
        command: [...command],
        cwd: options?.cwd,
        hadSignal: options?.signal !== undefined,
      });
      if (command[0] === "git") {
        return { stdout: "", stderr: "not a git repo", exitCode: 128, timedOut: false };
      }
      if (command[0] === "slow-fail") {
        if (hostControl.slowMode === "ignore") {
          await new Promise((resolve) => setTimeout(resolve, hostControl.slowMs));
          return { stdout: "slow failed", stderr: "", exitCode: 1, timedOut: false };
        }
        return await new Promise((resolve) => {
          const timer = setTimeout(() => {
            resolve({ stdout: "slow failed", stderr: "", exitCode: 1, timedOut: false });
          }, hostControl.slowMs);
          options?.signal?.addEventListener(
            "abort",
            () => {
              hostControl.signalAborts += 1;
              clearTimeout(timer);
              resolve({ stdout: "", stderr: "", exitCode: 1, timedOut: false, cancelled: true });
            },
            { once: true },
          );
        });
      }
      if (command[0] === "false") {
        return { stdout: "", stderr: "", exitCode: 1, timedOut: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    },
  };
});

type Hook = (event: unknown) => Promise<unknown>;
type Cleanup = () => Promise<unknown> | unknown;

interface StubSession {
  ctx: Record<string, unknown>;
  sessionHooks: Map<string, Hook>;
  synthetic: ReturnType<typeof vi.fn>;
  prompt: ReturnType<typeof vi.fn>;
  pushEvent: (event: unknown) => void;
  subscribeOptions: Array<{ signal?: AbortSignal; types?: string[] }>;
  sessionLocation: string;
}

const FAIL_CMD_YML = `profile: standard
commands:
  typecheck: "false"
gate:
  run_typecheck: true
  run_tests: false
  skip_unchanged: false
  require_review: false
  block_on_failure: true
`;

const SLOW_TEST_YML = `profile: standard
commands:
  test: "slow-fail"
gate:
  run_typecheck: false
  run_tests: true
  skip_unchanged: false
  require_review: false
  block_on_failure: true
`;

const PASS_YML = `profile: standard
commands:
  typecheck: "true"
gate:
  run_typecheck: true
  run_tests: false
  skip_unchanged: false
  require_review: false
  block_on_failure: true
`;

function createStubSession(directory: string, sessionLocation?: string): StubSession {
  const sessionHooks = new Map<string, Hook>();
  const synthetic = vi.fn(async (_input: { sessionID: string; text?: string }) => ({}));
  const prompt = vi.fn(async (_input: { sessionID: string; text?: string }) => ({}));
  const sessionLocationDir = sessionLocation ?? directory;
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  const subscribeOptions: Array<{ signal?: AbortSignal; types?: string[] }> = [];
  const storage: StorageLike = {
    get: async () => undefined,
    set: async () => {},
    remove: async () => {},
  };

  const pushEvent = (event: unknown) => {
    queue.push(event);
    const w = wake;
    wake = undefined;
    w?.();
  };

  const ctx = {
    location: { directory: sessionLocationDir, project: { directory } },
    storage,
    session: {
      hook: vi.fn(async (name: string, callback: Hook) => {
        sessionHooks.set(name, callback);
        return { dispose: async () => {} };
      }),
      get: vi.fn(async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        location: { directory: sessionLocationDir },
      })),
      prompt,
      synthetic,
    },
    permission: { hook: vi.fn(async () => ({ dispose: async () => {} })) },
    tool: {
      hook: vi.fn(async () => ({ dispose: async () => {} })),
      transform: vi.fn(async () => ({ dispose: async () => {} })),
    },
    command: {
      transform: vi.fn(async () => ({ dispose: async () => {} })),
      list: vi.fn(async () => []),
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
    synthetic,
    prompt,
    pushEvent,
    subscribeOptions,
    sessionLocation: sessionLocationDir,
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("OpenCode gate lifecycle (background, interrupt, execution-event net)", () => {
  let directory: string;
  let cleanups: Cleanup[];

  beforeEach(() => {
    clearConfigCache();
    hostControl.runs = [];
    completionCalls.count = 0;
    hostControl.slowMode = "ignore";
    hostControl.slowMs = 150;
    hostControl.signalAborts = 0;
    directory = mkdtempSync(join(tmpdir(), "df-oc-gate-lc-"));
    cleanups = [];
  });

  afterEach(async () => {
    for (const cleanup of cleanups) {
      try {
        await cleanup();
      } catch {
        // best-effort cleanup
      }
    }
    await drainRuntimeStatusWrites();
    clearConfigCache();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
    vi.restoreAllMocks();
  });

  async function mount(yml: string, stub: StubSession = createStubSession(directory)) {
    writeFileSync(join(directory, ".dev-framework.yml"), yml, "utf8");
    clearConfigCache();
    const mod = plugin as unknown as { setup: (c: unknown) => Promise<Cleanup> };
    const cleanup = await mod.setup(stub.ctx);
    cleanups.push(cleanup);
    return { stub, hook: stub.sessionHooks.get("experimental.idle") as Hook };
  }

  it("passes types allowlist to event.subscribe", async () => {
    const stub = createStubSession(directory);
    await mount(FAIL_CMD_YML, stub);
    expect(stub.subscribeOptions.length).toBeGreaterThan(0);
    const types = stub.subscribeOptions[0]?.types;
    expect(types).toBeDefined();
    expect(types).toContain("session.execution.succeeded");
    expect(types).toContain("session.execution.interrupted");
    expect(types).not.toContain("file.edited");
    expect(types).not.toContain("file.changed");
  });

  it("defers gate while own subagent jobs run and skips the succeeded net until work finishes", async () => {
    const { hook, stub } = await mount(FAIL_CMD_YML);
    await hook({
      sessionID: "parent-busy",
      background: [
        {
          kind: "subagent",
          sessionID: "parent-busy",
          childSessionID: "child-1",
          agent: "general",
          description: "editing code",
        },
      ],
    });

    // Hook deferred: gate commands never ran, no synthetic admitted.
    expect(hostControl.runs.some((r) => r.command[0] === "false")).toBe(false);
    expect(stub.synthetic).not.toHaveBeenCalled();

    // Core settles the boundary without input -> publishes session.execution.succeeded.
    // Net must NOT run the gate while deferred background work is still outstanding.
    stub.pushEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "parent-busy" },
      location: { directory },
    });
    await delay(150);
    expect(hostControl.runs.some((r) => r.command[0] === "false")).toBe(false);
    expect(stub.synthetic).not.toHaveBeenCalled();

    // Subagent finished and woke the session; next idle with empty background gates normally.
    await hook({ sessionID: "parent-busy", background: [] });
    expect(stub.synthetic).toHaveBeenCalledTimes(1);
    expect(hostControl.runs.some((r) => r.command[0] === "false")).toBe(true);
  });

  it("does not defer on background shells or work owned by descendants", async () => {
    const { hook, stub } = await mount(FAIL_CMD_YML);
    await hook({
      sessionID: "parent-shells",
      background: [
        { kind: "shell", sessionID: "parent-shells", shellID: "sh-1", command: "npm run dev" },
        {
          kind: "subagent",
          sessionID: "child-owner",
          childSessionID: "grandchild",
          agent: "general",
          description: "grandchild job",
        },
      ],
    });
    expect(stub.synthetic).toHaveBeenCalledTimes(1);
  });

  it("does not admit a synthetic turn after user Esc during gate even if runner ignores abort", async () => {
    hostControl.slowMode = "ignore";
    hostControl.slowMs = 150;
    const { hook, stub } = await mount(SLOW_TEST_YML);

    const gateRun = hook({ sessionID: "s-esc", background: [] });
    await waitFor(() => hostControl.runs.some((r) => r.command[0] === "slow-fail"));

    stub.pushEvent({
      type: "session.execution.interrupted",
      data: { sessionID: "s-esc", reason: "user" },
      location: { directory },
    });

    await gateRun;
    await delay(250);
    expect(stub.synthetic).not.toHaveBeenCalled();
    expect(stub.prompt).not.toHaveBeenCalled();
  });

  it("aborts in-flight gate signal on user interrupt", async () => {
    hostControl.slowMode = "honor";
    hostControl.slowMs = 500;
    const { hook, stub } = await mount(SLOW_TEST_YML);

    const gateRun = hook({ sessionID: "s-sig", background: [] });
    await waitFor(() => hostControl.runs.some((r) => r.command[0] === "slow-fail" && r.hadSignal));

    stub.pushEvent({
      type: "session.execution.interrupted",
      data: { sessionID: "s-sig", reason: "user" },
      location: { directory },
    });

    await gateRun;
    // The in-flight command must observe the abort on its signal — the epoch
    // check alone would also suppress synthetic and mask a missing abort.
    expect(hostControl.signalAborts).toBeGreaterThan(0);
    expect(stub.synthetic).not.toHaveBeenCalled();
    expect(stub.prompt).not.toHaveBeenCalled();
  });

  it("does not start or admit a gate when user Esc lands before the idle boundary evaluation begins", async () => {
    const stub = createStubSession(directory);
    let releaseGet: (() => void) | undefined;
    let getStartedResolve: (() => void) | undefined;
    let interruptProcessedResolve: (() => void) | undefined;
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    const getStarted = new Promise<void>((resolve) => {
      getStartedResolve = resolve;
    });
    const interruptProcessed = new Promise<void>((resolve) => {
      interruptProcessedResolve = resolve;
    });
    const eventCtx = stub.ctx.event as {
      subscribe: (input?: { signal?: AbortSignal; types?: string[] }) => AsyncIterable<unknown>;
    };
    const originalSubscribe = eventCtx.subscribe.bind(eventCtx);
    eventCtx.subscribe = (input) => {
      const inner = originalSubscribe(input);
      return {
        [Symbol.asyncIterator]: async function* () {
          for await (const event of inner) {
            yield event;
            if ((event as { type?: string } | null)?.type === "session.execution.interrupted") {
              interruptProcessedResolve?.();
            }
          }
        },
      };
    };
    (stub.ctx as { session: { get: ReturnType<typeof vi.fn> } }).session.get = vi.fn(
      async ({ sessionID }: { sessionID: string }) => {
        getStartedResolve?.();
        await getGate;
        return { id: sessionID, location: { directory } };
      },
    );
    const { hook } = await mount(FAIL_CMD_YML, stub);

    const gateRun = hook({ sessionID: "s-esc-pre", background: [] });
    await getStarted;
    stub.pushEvent({
      type: "session.execution.interrupted",
      data: { sessionID: "s-esc-pre", reason: "user" },
      location: { directory },
    });
    await interruptProcessed;
    releaseGet?.();
    await gateRun;
    await delay(100);

    expect(completionCalls.count).toBe(0);
    expect(stub.synthetic).not.toHaveBeenCalled();
    expect(hostControl.runs.some((r) => r.command[0] === "false")).toBe(false);
  });

  it("execution.succeeded net runs gate for hook-skipped boundaries", async () => {
    const { stub } = await mount(FAIL_CMD_YML);
    // Hook never invoked (simulates a Parked / hook-skipped boundary where
    // core settles with session.execution.succeeded).
    stub.pushEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "net-real-1" },
      location: { directory },
    });
    await waitFor(() => stub.synthetic.mock.calls.length === 1);
    expect(stub.synthetic.mock.calls[0]?.[0]).toMatchObject({
      sessionID: "net-real-1",
    });
    expect(String(stub.synthetic.mock.calls[0]?.[0]?.text)).toContain("completion gate blocked");
  });

  it("execution.succeeded net does not re-run a boundary the hook just passed", async () => {
    const { hook, stub } = await mount(PASS_YML);
    await hook({ sessionID: "pass-1", background: [] });
    expect(completionCalls.count).toBe(1);
    const runsAfterHook = hostControl.runs.filter((r) => r.command[0] === "true").length;
    expect(runsAfterHook).toBeGreaterThan(0);

    stub.pushEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "pass-1" },
      location: { directory },
    });
    await delay(200);
    // Assert runCompletion itself was not re-invoked: `passCache` alone would
    // mask a duplicate gate evaluation by returning a cached pass with 0 spawns.
    expect(completionCalls.count).toBe(1);
    expect(hostControl.runs.filter((r) => r.command[0] === "true").length).toBe(runsAfterHook);
    expect(stub.synthetic).not.toHaveBeenCalled();
  });

  it("execution.succeeded net never gates another location's session", async () => {
    const otherDir = join(directory, "other-project");
    mkdirSync(otherDir, { recursive: true });
    // Event has NO location stamp: ownership must be verified via session.get.
    const stub = createStubSession(directory);
    const sessionGet = (stub.ctx as { session: { get: ReturnType<typeof vi.fn> } }).session;
    sessionGet.get = vi.fn(async ({ sessionID }: { sessionID: string }) => ({
      id: sessionID,
      location: { directory: otherDir },
    }));
    await mount(FAIL_CMD_YML, stub);

    stub.pushEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "foreign-session" },
    });
    await delay(200);
    expect(stub.synthetic).not.toHaveBeenCalled();
    expect(hostControl.runs.some((r) => r.command[0] === "false")).toBe(false);
  });

  it("execution.interrupted never triggers a gate continuation by itself", async () => {
    const { stub } = await mount(FAIL_CMD_YML);
    stub.pushEvent({
      type: "session.execution.interrupted",
      data: { sessionID: "s-interrupted-only", reason: "user" },
      location: { directory },
    });
    await delay(150);
    expect(stub.synthetic).not.toHaveBeenCalled();
    expect(stub.prompt).not.toHaveBeenCalled();
    expect(hostControl.runs.some((r) => r.command[0] === "false")).toBe(false);
  });

  it("experimental.idle ignores events stamped for another Location", async () => {
    const { hook, stub } = await mount(FAIL_CMD_YML);
    await hook({
      sessionID: "s-foreign-idle",
      background: [],
      location: { directory: join(directory, "sibling-location") },
    });
    await delay(100);
    expect(completionCalls.count).toBe(0);
    expect(stub.synthetic).not.toHaveBeenCalled();
    expect(hostControl.runs.some((r) => r.command[0] === "false")).toBe(false);
  });
});
