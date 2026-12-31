import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../src/adapters/opencode/index";
import { createBlockStore } from "../src/core/block-store";
import { clearConfigCache } from "../src/core/config";
import { clearSessionDirectory, resetRegistry, resolveChildSession } from "../src/core/registry";
import { drainRuntimeStatusWrites } from "../src/core/runtime-status";

// Hermetic stub (same idiom as tests/idle-continuation.test.ts): no child
// process ever spawns. `false` fails a gate command; `git` reads as not-a-repo.
vi.mock("../src/core/host", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/host")>();
  const runCalls: string[][] = [];
  const runCommand: typeof original.runCommand = async (command) => {
    runCalls.push(command);
    if (command[0] === "false") {
      return { stdout: "", stderr: "", exitCode: 1, timedOut: false };
    }
    if (command[0] === "git") {
      return { stdout: "", stderr: "not a git repo", exitCode: 128, timedOut: false };
    }
    return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
  };
  return { ...original, runCommand, runCalls };
});

type Cleanup = () => Promise<void> | void;
type SessionRow = { parentID?: string | null; fork?: { sessionID: string } | null };

const REVIEW = ".dev-framework/review.md";

const FAILING_YML = `profile: standard
commands:
  typecheck: "false"
gate:
  run_typecheck: true
  run_tests: false
  skip_unchanged: false
  block_on_failure: true
`;

function stubStorage() {
  const data = new Map<string, unknown>();
  return {
    get: async (key: string) => data.get(key) as never,
    set: async (key: string, value: never) => {
      data.set(key, value);
    },
    remove: async (key: string) => {
      data.delete(key);
    },
  } as never;
}

/** Stored side-thread notice text a manual fork of a side thread inherits via projectFork. */
function sideNoticeMessage(): Record<string, unknown> {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: "<side-thread>\nThe user opened /btw: a side thread beside the conversation above.\ncall the handoff tool when you want the main agent to act.\n</side-thread>",
      },
    ],
    metadata: { notice: "side-thread" },
  };
}

/** Synthesized `Message.tools` marker core injects only when `store.sideParent` is non-null. */
function sideHandoffToolsMessage(): Record<string, unknown> {
  return {
    role: "system",
    content: [],
    tools: {
      add: [
        {
          name: "handoff",
          description: "Hand work back to the main session",
          input: { type: "object", properties: { message: { type: "string" } } },
        },
      ],
      remove: [],
    },
  };
}

function sideContextMessages(): Array<Record<string, unknown>> {
  return [
    { role: "user", content: [{ type: "text", text: "earlier main session message" }] },
    sideHandoffToolsMessage(),
    sideNoticeMessage(),
    { role: "user", content: [{ type: "text", text: "side question" }] },
  ];
}

function forkOfSideContextMessages(): Array<Record<string, unknown>> {
  // A manual `/fork` of a side thread copies DB message rows (incl. notice text)
  // but is side=false in SQLite, so core never emits the handoff tools marker.
  return [
    { role: "user", content: [{ type: "text", text: "earlier main session message" }] },
    sideNoticeMessage(),
    { role: "user", content: [{ type: "text", text: "forked follow-up from user" }] },
  ];
}

describe("OpenCode /btw persistent side-thread duty boundary (plan 57, in-process)", () => {
  let directory: string;
  let logDir: string;
  let logFile: string;
  let cleanups: Cleanup[];
  let activeFetchMocks: Array<ReturnType<typeof vi.fn>>;
  let priorLogFile: string | undefined;

  beforeEach(() => {
    clearConfigCache();
    resetRegistry();
    directory = mkdtempSync(join(tmpdir(), "df-btw-proj-"));
    logDir = mkdtempSync(join(tmpdir(), "df-btw-log-"));
    logFile = join(logDir, "test.log");
    cleanups = [];
    activeFetchMocks = [];

    priorLogFile = process.env.OPENCODE_DEV_FRAMEWORK_LOG_FILE;
    process.env.OPENCODE_DEV_FRAMEWORK_LOG_FILE = logFile;

    writeFileSync(join(directory, ".opencode-dev-framework.yml"), FAILING_YML);
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
    await drainRuntimeStatusWrites();
    // Zero-HTTP invariant enforced uniformly on every test in this file.
    for (const fetchMock of activeFetchMocks) {
      expect(fetchMock).not.toHaveBeenCalled();
    }
    clearConfigCache();
    resetRegistry();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();

    if (priorLogFile === undefined) delete process.env.OPENCODE_DEV_FRAMEWORK_LOG_FILE;
    else process.env.OPENCODE_DEV_FRAMEWORK_LOG_FILE = priorLogFile;

    rmSync(directory, { recursive: true, force: true });
    rmSync(logDir, { recursive: true, force: true });
  });

  function logText(): string {
    try {
      return readFileSync(logFile, "utf8");
    } catch {
      return "";
    }
  }

  async function hostRunCalls(): Promise<string[][]> {
    const { runCalls } = (await import("../src/core/host")) as unknown as {
      runCalls: string[][];
    };
    return runCalls;
  }

  async function waitFor(check: () => boolean, label: string, polls = 200): Promise<void> {
    for (let i = 0; i < polls && !check(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!check()) throw new Error(`timed out waiting for ${label}`);
  }

  async function setup(opts: {
    sessions: Record<string, SessionRow>;
    configYml?: string;
    idleNetSessionID?: string;
    netEvents?: Array<Record<string, unknown>>;
  }) {
    if (opts.configYml !== undefined) {
      writeFileSync(join(directory, ".opencode-dev-framework.yml"), opts.configYml);
    }
    clearConfigCache();
    const runCalls = await hostRunCalls();
    runCalls.length = 0;

    const fetchMock = vi.fn(async () => {
      throw new Error("unexpected HTTP fetch in in-process side detection");
    });
    vi.stubGlobal("fetch", fetchMock);
    activeFetchMocks.push(fetchMock);

    const sessionHooks = new Map<string, (event: never) => Promise<void> | void>();
    const toolHooks = new Map<string, (event: never) => Promise<void> | void>();
    const permissionHooks = new Map<string, (event: never) => Promise<void> | void>();
    const makeRegistration = () => ({ dispose: vi.fn(async () => {}) });

    let releaseNet: () => void = () => {};
    const netGate = new Promise<void>((resolve) => {
      releaseNet = resolve;
    });

    const ctx = {
      location: { directory },
      storage: stubStorage(),
      session: {
        hook: vi.fn(async (name: string, callback: (event: never) => Promise<void> | void) => {
          sessionHooks.set(name, callback);
          return makeRegistration();
        }),
        prompt: vi.fn(async (_input: unknown) => ({})),
        synthetic: vi.fn(async (_input: unknown) => ({})),
        get: vi.fn(async (input: { sessionID: string }) =>
          Object.hasOwn(opts.sessions, input.sessionID)
            ? opts.sessions[input.sessionID]
            : { parentID: null },
        ),
      },
      permission: {
        hook: vi.fn(async (name: string, callback: (event: never) => Promise<void> | void) => {
          permissionHooks.set(name, callback);
          return makeRegistration();
        }),
      },
      tool: {
        hook: vi.fn(async (name: string, callback: (event: never) => Promise<void> | void) => {
          toolHooks.set(name, callback);
          return makeRegistration();
        }),
        transform: vi.fn(async (callback: (editor: { add: (t: unknown) => void }) => void) => {
          callback({ add: () => {} });
          return makeRegistration();
        }),
      },
      command: {
        transform: vi.fn(async (callback: (editor: { add: (t: unknown) => void }) => void) => {
          callback({ add: () => {} });
          return makeRegistration();
        }),
        list: vi.fn(async () => []),
      },
      event: {
        subscribe: () => ({
          [Symbol.asyncIterator]: async function* () {
            if (opts.idleNetSessionID !== undefined || opts.netEvents !== undefined) {
              await netGate;
              if (opts.idleNetSessionID !== undefined) {
                yield { type: "session.idle", data: { sessionID: opts.idleNetSessionID } };
              }
              for (const event of opts.netEvents ?? []) {
                yield event;
              }
            }
          },
        }),
      },
      app: { version: "2.7.0" },
    };

    const mod = plugin as unknown as { setup: (c: unknown) => Promise<unknown> };
    const cleanup = (await mod.setup(ctx)) as Cleanup;
    if (typeof cleanup === "function") cleanups.push(cleanup);

    const fireContext = async (sessionID: string, messages: Array<Record<string, unknown>>) => {
      const event = {
        sessionID,
        system: [{ type: "text", text: "base system prompt" }],
        messages,
        tools: {},
        agent: "build",
        model: { providerID: "test", id: "test-model" },
        options: {},
      };
      await sessionHooks.get("context")?.(event as never);
      return event;
    };

    return {
      ctx,
      sessionHooks,
      toolHooks,
      permissionHooks,
      fireContext,
      sessionGet: ctx.session.get,
      synthetic: ctx.session.synthetic,
      prompt: ctx.session.prompt,
      releaseNet: () => releaseNet(),
      runCalls,
      storage: ctx.storage,
    };
  }

  const sideRow: SessionRow = {
    parentID: null,
    fork: { sessionID: "ses_main" },
  };

  it("skips the completion gate on a primed side thread (no gate commands, no continuation, zero session.get or HTTP)", async () => {
    const h = await setup({ sessions: { ses_side: sideRow } });
    await h.fireContext("ses_side", sideContextMessages());
    const idle = h.sessionHooks.get("experimental.idle");
    expect(idle).toBeDefined();

    await idle?.({ sessionID: "ses_side" } as never);
    await idle?.({ sessionID: "ses_side" } as never);

    expect(h.runCalls.some((c) => c[0] === "false")).toBe(false);
    expect(h.synthetic).not.toHaveBeenCalled();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(logText()).toContain("child session owes no review duty");
    expect(logText()).toContain("ses_side");
    // Cache primed from the context marker: duty sites never hit session.get or HTTP.
    expect(h.sessionGet).not.toHaveBeenCalled();
  });

  it("skips the idle event net for a primed side thread", async () => {
    const h = await setup({
      sessions: { ses_side: sideRow },
      idleNetSessionID: "ses_side",
    });
    await h.fireContext("ses_side", sideContextMessages());
    h.releaseNet();
    await waitFor(
      () => logText().includes("child session owes no review duty"),
      "idle net child-duty skip log",
    );
    expect(h.runCalls.some((c) => c[0] === "false")).toBe(false);
    expect(h.synthetic).not.toHaveBeenCalled();
    expect(h.prompt).not.toHaveBeenCalled();
  });

  it("keeps manual forks duty-bound: gate runs and review writes allowed", async () => {
    const h = await setup({ sessions: { ses_fork: sideRow } });
    await h.fireContext("ses_fork", [
      { role: "user", content: [{ type: "text", text: "forked conversation" }] },
    ]);
    const idle = h.sessionHooks.get("experimental.idle");

    await idle?.({ sessionID: "ses_fork" } as never);
    await waitFor(() => h.synthetic.mock.calls.length >= 1, "manual fork gate continuation");
    expect(h.runCalls.some((c) => c[0] === "false")).toBe(true);
    expect(h.synthetic).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionID: "ses_fork",
        text: expect.stringContaining("completion gate blocked"),
      }),
    );

    // A non-marker `context` and repeated duty boundaries never pin/unpin or re-walk:
    // manual forks resolve via one cached session.get per session lifetime.
    await h.fireContext("ses_fork", [
      { role: "user", content: [{ type: "text", text: "second fork turn" }] },
    ]);
    await idle?.({ sessionID: "ses_fork" } as never);
    await idle?.({ sessionID: "ses_fork" } as never);

    const executeBefore = h.toolHooks.get("execute.before");
    await expect(
      executeBefore?.({
        tool: "edit",
        sessionID: "ses_fork",
        input: { filePath: REVIEW },
      } as never),
    ).resolves.toBeUndefined();
    const editPerm = {
      action: "edit",
      resources: [REVIEW],
      effect: "allow",
      sessionID: "ses_fork",
    };
    await h.permissionHooks.get("evaluate")?.(editPerm as never);
    expect(editPerm.effect).toBe("allow");
    expect(h.sessionGet).toHaveBeenCalledTimes(1);
  });

  it("never exempts a manual fork of a side thread that inherited the stored side notice text", async () => {
    const h = await setup({ sessions: { ses_fork_of_side: sideRow } });
    await h.fireContext("ses_fork_of_side", forkOfSideContextMessages());
    const idle = h.sessionHooks.get("experimental.idle");

    await idle?.({ sessionID: "ses_fork_of_side" } as never);
    await waitFor(() => h.synthetic.mock.calls.length >= 1, "fork-of-side gate continuation");
    expect(h.runCalls.some((c) => c[0] === "false")).toBe(true);

    await expect(
      h.toolHooks.get("execute.before")?.({
        tool: "edit",
        sessionID: "ses_fork_of_side",
        input: { filePath: REVIEW },
      } as never),
    ).resolves.toBeUndefined();
  });

  it("denies side-thread review.md writes via edit and shell redirect at tool.execute.before and permission.evaluate", async () => {
    const h = await setup({ sessions: { ses_side: sideRow } });
    await h.fireContext("ses_side", sideContextMessages());
    const executeBefore = h.toolHooks.get("execute.before");
    const permissionEvaluate = h.permissionHooks.get("evaluate");

    await expect(
      executeBefore?.({
        tool: "edit",
        sessionID: "ses_side",
        input: { filePath: REVIEW },
      } as never),
    ).rejects.toThrow(/child sessions never write/i);
    await expect(
      executeBefore?.({
        tool: "bash",
        sessionID: "ses_side",
        input: { command: `echo hi > ${REVIEW}` },
      } as never),
    ).rejects.toThrow(/child sessions never write/i);

    const editPerm = {
      action: "edit",
      resources: [REVIEW],
      effect: "allow",
      sessionID: "ses_side",
    };
    await permissionEvaluate?.(editPerm as never);
    expect(editPerm.effect).toBe("deny");

    const shellPerm = {
      action: "shell",
      resources: [`printf x > ${REVIEW}`],
      effect: "allow",
      sessionID: "ses_side",
    };
    await permissionEvaluate?.(shellPerm as never);
    expect(shellPerm.effect).toBe("deny");

    expect(h.sessionGet).not.toHaveBeenCalled();
  });

  it("logs rather than denies side-thread review.md writes in advisory profile", async () => {
    const h = await setup({
      sessions: { ses_side: sideRow },
      configYml: FAILING_YML.replace("profile: standard", "profile: advisory"),
    });
    await h.fireContext("ses_side", sideContextMessages());
    const executeBefore = h.toolHooks.get("execute.before");
    const permissionEvaluate = h.permissionHooks.get("evaluate");

    await expect(
      executeBefore?.({
        tool: "edit",
        sessionID: "ses_side",
        input: { filePath: REVIEW },
      } as never),
    ).resolves.toBeUndefined();
    await expect(
      executeBefore?.({
        tool: "bash",
        sessionID: "ses_side",
        input: { command: `echo hi > ${REVIEW}` },
      } as never),
    ).resolves.toBeUndefined();
    const editPerm = {
      action: "edit",
      resources: [REVIEW],
      effect: "allow",
      sessionID: "ses_side",
    };
    await permissionEvaluate?.(editPerm as never);
    expect(editPerm.effect).toBe("allow");
    expect(logText()).toContain("child sessions never write");
  });

  it("treats a fork root as duty-bound before its first context marker, then priming overwrites the cached negative", async () => {
    const h = await setup({ sessions: { ses_side: sideRow } });
    const executeBefore = h.toolHooks.get("execute.before");

    // Pre-priming boundaries cache like any normal session (one session.get walk, not per call).
    await expect(
      executeBefore?.({
        tool: "edit",
        sessionID: "ses_side",
        input: { filePath: REVIEW },
      } as never),
    ).resolves.toBeUndefined();
    await expect(
      executeBefore?.({
        tool: "edit",
        sessionID: "ses_side",
        input: { filePath: REVIEW },
      } as never),
    ).resolves.toBeUndefined();
    expect(h.sessionGet).toHaveBeenCalledTimes(1);

    // First model step's context hook carries the marker → synchronously overwrites cached negative.
    await h.fireContext("ses_side", sideContextMessages());
    await expect(
      executeBefore?.({
        tool: "edit",
        sessionID: "ses_side",
        input: { filePath: REVIEW },
      } as never),
    ).rejects.toThrow(/child sessions never write/i);
    await expect(
      executeBefore?.({
        tool: "edit",
        sessionID: "ses_side",
        input: { filePath: REVIEW },
      } as never),
    ).rejects.toThrow(/child sessions never write/i);
    expect(h.sessionGet).toHaveBeenCalledTimes(1);
  });

  it("runs gate before priming and skips it after context priming (no pinned pre-step negative at idle)", async () => {
    const h = await setup({ sessions: { ses_side: sideRow } });
    const idle = h.sessionHooks.get("experimental.idle");

    await idle?.({ sessionID: "ses_side" } as never);
    await waitFor(() => h.synthetic.mock.calls.length >= 1, "pre-priming gate continuation");
    expect(h.runCalls.filter((c) => c[0] === "false")).toHaveLength(1);

    await h.fireContext("ses_side", sideContextMessages());
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 1500);
    try {
      await idle?.({ sessionID: "ses_side" } as never);
    } finally {
      vi.useRealTimers();
    }
    expect(h.runCalls.filter((c) => c[0] === "false")).toHaveLength(1);
    expect(h.synthetic).toHaveBeenCalledTimes(1);
    expect(logText()).toContain("child session owes no review duty");
    // Pre-priming idle cached the top-level negative once; priming replaced it in place.
    expect(h.sessionGet).toHaveBeenCalledTimes(1);
  });

  it("keeps explore subagents under a side thread child-scoped via parentID", async () => {
    const h = await setup({
      sessions: {
        ses_explore: { parentID: "ses_side" },
        ses_side: sideRow,
      },
    });
    await h.fireContext("ses_side", sideContextMessages());
    await h.fireContext("ses_explore", [
      { role: "user", content: [{ type: "text", text: "explore prompt" }] },
    ]);
    const event = {
      action: "edit",
      resources: [REVIEW],
      effect: "allow",
      sessionID: "ses_explore",
    };
    await h.permissionHooks.get("evaluate")?.(event as never);
    expect(event.effect).toBe("deny");
    expect(logText()).toContain('"depth":1');
  });

  it("clears cached side verdicts on clearSessionDirectory eviction", async () => {
    const h = await setup({ sessions: { ses_side: sideRow } });
    await h.fireContext("ses_side", sideContextMessages());
    const permissionEvaluate = h.permissionHooks.get("evaluate");

    const denied = {
      action: "edit",
      resources: [REVIEW],
      effect: "allow",
      sessionID: "ses_side",
    };
    await permissionEvaluate?.(denied as never);
    expect(denied.effect).toBe("deny");

    clearSessionDirectory("ses_side");
    const afterEvict = {
      action: "edit",
      resources: [REVIEW],
      effect: "allow",
      sessionID: "ses_side",
    };
    await permissionEvaluate?.(afterEvict as never);
    expect(afterEvict.effect).toBe("allow");
  });

  it("evicts cached side verdicts when the session.deleted event is delivered", async () => {
    const h = await setup({
      sessions: { ses_side: sideRow },
      netEvents: [
        { type: "session.deleted", data: { sessionID: "ses_side" } },
        { type: "session.idle", data: { sessionID: "ses_side" } },
      ],
    });
    await h.fireContext("ses_side", sideContextMessages());
    const before = {
      action: "edit",
      resources: [REVIEW],
      effect: "allow",
      sessionID: "ses_side",
    };
    await h.permissionHooks.get("evaluate")?.(before as never);
    expect(before.effect).toBe("deny");

    h.releaseNet();
    // If session.deleted failed to clear the cached side verdict, the trailing
    // session.idle on ses_side would skip the gate and "false" would never run.
    await waitFor(
      () => h.runCalls.some((c) => c[0] === "false"),
      "gate run after session.deleted eviction",
    );
  });

  it("denies side-thread review writes and skips the gate in strict profile", async () => {
    const h = await setup({
      sessions: { ses_side: sideRow },
      configYml: FAILING_YML.replace("profile: standard", "profile: strict"),
    });
    await h.fireContext("ses_side", sideContextMessages());
    await expect(
      h.toolHooks.get("execute.before")?.({
        tool: "edit",
        sessionID: "ses_side",
        input: { filePath: REVIEW },
      } as never),
    ).rejects.toThrow(/child sessions never write/i);
    const editPerm = {
      action: "edit",
      resources: [REVIEW],
      effect: "allow",
      sessionID: "ses_side",
    };
    await h.permissionHooks.get("evaluate")?.(editPerm as never);
    expect(editPerm.effect).toBe("deny");

    await h.sessionHooks.get("experimental.idle")?.({ sessionID: "ses_side" } as never);
    expect(h.runCalls.some((c) => c[0] === "false")).toBe(false);
    expect(h.synthetic).not.toHaveBeenCalled();
  });

  it("stays inert on side threads in off profile (no context priming, no review denial, no gate continuation)", async () => {
    const h = await setup({
      sessions: { ses_side: sideRow },
      configYml: FAILING_YML.replace("profile: standard", "profile: off"),
    });
    await h.fireContext("ses_side", sideContextMessages());

    await expect(
      h.toolHooks.get("execute.before")?.({
        tool: "edit",
        sessionID: "ses_side",
        input: { filePath: REVIEW },
      } as never),
    ).resolves.toBeUndefined();
    const editPerm = {
      action: "edit",
      resources: [REVIEW],
      effect: "allow",
      sessionID: "ses_side",
    };
    await h.permissionHooks.get("evaluate")?.(editPerm as never);
    expect(editPerm.effect).toBe("allow");

    // Cache purity: `off` context must NOT write a duty-exempt entry into childSessionCache.
    // (Checked before `experimental.idle`, whose normal walk caches `{ isChild: false }`.)
    const getSessionSpy = vi.fn(async () => ({ parentID: null }));
    await expect(resolveChildSession("ses_side", getSessionSpy)).resolves.toEqual({
      isChild: false,
      depth: 0,
    });
    expect(getSessionSpy).toHaveBeenCalledTimes(1);

    await h.sessionHooks.get("experimental.idle")?.({ sessionID: "ses_side" } as never);
    expect(h.runCalls.some((c) => c[0] === "false")).toBe(false);
    expect(h.synthetic).not.toHaveBeenCalled();
  });

  it("never treats ordinary non-fork sessions as duty-exempt", async () => {
    const h = await setup({ sessions: { ses_top: { parentID: null } } });
    await h.fireContext("ses_top", [
      { role: "user", content: [{ type: "text", text: "normal prompt" }] },
    ]);
    await h.sessionHooks.get("experimental.idle")?.({ sessionID: "ses_top" } as never);
    await waitFor(() => h.synthetic.mock.calls.length >= 1, "top-level gate continuation");
    expect(h.runCalls.some((c) => c[0] === "false")).toBe(true);
  });

  it("keeps constitution context injection and guardrails active on side threads (non-exclusion)", async () => {
    const h = await setup({
      sessions: { ses_side: sideRow },
      configYml: `${FAILING_YML}protect:\n  - ".env*"\n`,
    });

    // 1. Constitution `context` injection runs on the same hook that primes the side thread.
    const contextEvent = await h.fireContext("ses_side", sideContextMessages());
    expect(
      contextEvent.system.some(
        (part) => typeof part.text === "string" && part.text.includes("opencode-dev-framework"),
      ),
    ).toBe(true);

    // 2. Protected-path and dangerous-command guardrails still deny on the confirmed side thread.
    const executeBefore = h.toolHooks.get("execute.before");
    const permissionEvaluate = h.permissionHooks.get("evaluate");
    await expect(
      executeBefore?.({
        tool: "edit",
        sessionID: "ses_side",
        input: { filePath: join(directory, ".env") },
      } as never),
    ).rejects.toThrow(/is blocked/);
    const protectedPerm = {
      action: "edit",
      resources: [join(directory, ".env")],
      effect: "allow",
      sessionID: "ses_side",
    };
    await permissionEvaluate?.(protectedPerm as never);
    expect(protectedPerm.effect).toBe("deny");

    await expect(
      executeBefore?.({
        tool: "bash",
        sessionID: "ses_side",
        input: { command: "rm -rf build" },
      } as never),
    ).rejects.toThrow(/recursive force delete/);
    const dangerousPerm = {
      action: "shell",
      resources: ["rm -rf build"],
      effect: "allow",
      sessionID: "ses_side",
    };
    await permissionEvaluate?.(dangerousPerm as never);
    expect(dangerousPerm.effect).toBe("deny");
    // Confirmed cached side classification so far — zero session.get lookups, zero HTTP.
    expect(h.sessionGet).not.toHaveBeenCalled();

    // 3. Idle on the confirmed side thread skips gate evaluation and leaves block count at 0.
    const store = createBlockStore(h.storage);
    const idle = h.sessionHooks.get("experimental.idle");
    await idle?.({ sessionID: "ses_side" } as never);
    expect(logText()).toContain("child session owes no review duty");
    expect(h.runCalls.some((c) => c[0] === "false")).toBe(false);
    expect(h.synthetic).not.toHaveBeenCalled();
    expect(await store.get("ses_side")).toBe(0);

    // 4. Non-vacuity control: after eviction the unprimed session walks as top-level,
    //    and the same gate would run and record a block on this session.
    clearSessionDirectory("ses_side");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 1500);
    try {
      await idle?.({ sessionID: "ses_side" } as never);
    } finally {
      vi.useRealTimers();
    }
    expect(h.runCalls.some((c) => c[0] === "false")).toBe(true);
    expect(h.synthetic).toHaveBeenCalledTimes(1);
    expect(await store.get("ses_side")).toBeGreaterThanOrEqual(1);
  });

  it("context priming leaves event.messages, tools, and options references and content unchanged", async () => {
    const h = await setup({ sessions: { ses_side: sideRow } });
    const messages = sideContextMessages();
    const snapshot = structuredClone(messages);
    const tools = { read: { description: "read tool" } };
    const options = { parallelToolCalls: true };
    const event = {
      sessionID: "ses_side",
      system: [{ type: "text", text: "base system prompt" }],
      messages,
      tools,
      options,
      agent: "build",
      model: { providerID: "test", id: "test-model" },
    };

    await h.sessionHooks.get("context")?.(event as never);

    expect(event.messages).toBe(messages);
    expect(event.messages).toEqual(snapshot);
    expect(event.tools).toBe(tools);
    expect(event.options).toBe(options);
    // Non-vacuity: this same hook still primed the side thread.
    const perm = { action: "edit", resources: [REVIEW], effect: "allow", sessionID: "ses_side" };
    await h.permissionHooks.get("evaluate")?.(perm as never);
    expect(perm.effect).toBe("deny");
  });

  it("primes only the marked session — never its fork source or a session sharing its ID prefix", async () => {
    const h = await setup({
      sessions: {
        ses_side_a: sideRow, // fork.sessionID = "ses_main"
        ses_side_b: sideRow, // shares first 8 characters ("ses_side") with ses_side_a
        ses_main: { parentID: null },
      },
    });
    await h.fireContext("ses_side_a", sideContextMessages());

    const marked = {
      action: "edit",
      resources: [REVIEW],
      effect: "allow",
      sessionID: "ses_side_a",
    };
    await h.permissionHooks.get("evaluate")?.(marked as never);
    expect(marked.effect).toBe("deny");

    for (const sessionID of ["ses_main", "ses_side_b"]) {
      const perm = { action: "edit", resources: [REVIEW], effect: "allow", sessionID };
      await h.permissionHooks.get("evaluate")?.(perm as never);
      expect(perm.effect).toBe("allow");
    }
    expect(h.sessionGet).toHaveBeenCalledWith({ sessionID: "ses_main" });
    expect(h.sessionGet).toHaveBeenCalledWith({ sessionID: "ses_side_b" });
  });

  it("primes while a pre-priming session.get walk is parked in flight and overrides its stale result", async () => {
    const h = await setup({ sessions: { ses_side: sideRow } });
    let releaseLookup!: (row: SessionRow) => void;
    const lookupGate = new Promise<SessionRow>((resolve) => {
      releaseLookup = resolve;
    });
    h.sessionGet.mockImplementationOnce(async () => lookupGate);

    const earlyPerm = {
      action: "edit",
      resources: [REVIEW],
      effect: "allow",
      sessionID: "ses_side",
    };
    const earlyBoundary = h.permissionHooks.get("evaluate")?.(earlyPerm as never);
    let contextP: Promise<void> = Promise.resolve();

    try {
      await waitFor(
        () => h.sessionGet.mock.calls.length >= 1,
        "pre-priming walk to call session.get",
      );
      expect(h.sessionGet).toHaveBeenCalledTimes(1);

      // Context priming completes without waiting on the parked session.get.
      let contextDone = false;
      contextP = h.fireContext("ses_side", sideContextMessages()).then(() => {
        contextDone = true;
      });
      await waitFor(() => contextDone, "context priming while session.get is parked");
      expect(h.sessionGet).toHaveBeenCalledTimes(1);

      // Boundaries after priming resolve from cache rather than joining the parked walk.
      const duringPerm = {
        action: "edit",
        resources: [REVIEW],
        effect: "allow",
        sessionID: "ses_side",
      };
      const outcome = await Promise.race([
        h.permissionHooks
          .get("evaluate")?.(duringPerm as never)
          .then(() => "settled"),
        new Promise<string>((resolve) => setTimeout(() => resolve("joined-unprimed-walk"), 2_000)),
      ]);
      expect(outcome).toBe("settled");
      expect(duringPerm.effect).toBe("deny");
      await contextP;
    } finally {
      releaseLookup(sideRow);
      await earlyBoundary;
      await contextP;
    }

    // The pre-priming walk's late settle did not clobber the primed cache verdict.
    expect(earlyPerm.effect).toBe("allow");
    const afterPerm = {
      action: "edit",
      resources: [REVIEW],
      effect: "allow",
      sessionID: "ses_side",
    };
    await h.permissionHooks.get("evaluate")?.(afterPerm as never);
    expect(afterPerm.effect).toBe("deny");
    expect(h.sessionGet).toHaveBeenCalledTimes(1);
  });

  it("keeps a side thread duty-bound for its lifetime when permission policy suppresses handoff", async () => {
    // Current OpenCode v2.7.0 omits `handoff` from `snapshot.definitions` when policy
    // denies it (`permission.handoff: deny`, `tools.handoff: false`, wildcard-deny rules)
    // or `tool.transform` removes it. Public Session.Info strips the side flag, so such a
    // side thread is indistinguishable from a manual fork and must fail closed to duty.
    const h = await setup({ sessions: { ses_side: sideRow } });
    const noMarkerMessages = forkOfSideContextMessages(); // notice text present, handoff absent

    await h.fireContext("ses_side", noMarkerMessages);
    await h.sessionHooks.get("experimental.idle")?.({ sessionID: "ses_side" } as never);
    await waitFor(() => h.synthetic.mock.calls.length >= 1, "turn-1 gate continuation");

    await h.fireContext("ses_side", noMarkerMessages);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 1500);
    try {
      await h.sessionHooks.get("experimental.idle")?.({ sessionID: "ses_side" } as never);
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => h.synthetic.mock.calls.length >= 2, "turn-2 gate continuation");

    expect(h.runCalls.some((c) => c[0] === "false")).toBe(true);
    expect(h.synthetic).toHaveBeenCalledTimes(2);
    await expect(
      h.toolHooks.get("execute.before")?.({
        tool: "edit",
        sessionID: "ses_side",
        input: { filePath: REVIEW },
      } as never),
    ).resolves.toBeUndefined();
    expect(h.sessionGet).toHaveBeenCalledTimes(1);
  });
});
