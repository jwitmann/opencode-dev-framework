import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildPiSections,
  extractPiAssistantText,
  extractPiCommand,
  extractPiPaths,
  extractPiShellTargets,
  extractPowerShellTargets,
  hasParentToolCall,
  isPiChildProcess,
  isPiChildSession,
  PI_CHILD_MARKER_FILE,
  PI_CHILD_SESSION_PREFIX,
  PI_CONSTITUTION_SECTION,
  PI_DRIFT_SECTION,
  PI_ROSTER_SECTION,
  sessionIdOf,
} from "../src/adapters/pi/extract";
import piFactory, {
  goalSupervisorWarning,
  loadSpecialistBrief,
  PI_COMPLETION_GATE_TYPE,
  type PiAgentBeforeSettleEvent,
  type PiAgentBeforeSettleResult,
  type PiApi,
  type PiBeforeAgentStartEvent,
  type PiBoundaryEntry,
  type PiExtensionContext,
  type PiResultBlock,
  type PiSessionShutdownEvent,
  type PiSessionStartEvent,
  type PiToolCallEvent,
  type PiToolCallResult,
  type PiToolResultEvent,
  type PiToolResultPatch,
} from "../src/adapters/pi/index";
import { registerInitFlow } from "../src/core/attribution.js";
import { splitCommand } from "../src/core/command-utils.js";
import { parseInitArgs } from "../src/core/commands.js";
import { clearConfigCache } from "../src/core/config";
import { type LintOutcome, lintBlockLines } from "../src/core/lint";
import { loadConstitution } from "../src/core/rules";
import { getActiveState, reloadConfigIfChanged, setActiveState } from "../src/core/run-hooks";
import { readRuntimeStatus } from "../src/core/runtime-status";

const coreFallbackCalls = vi.hoisted(() => [] as string[][]);

// Hermetic core fallback, matching the established host-mock idiom in
// idle-continuation/teardown: no test in this file spawns a real process.
vi.mock("../src/core/host", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/host")>();
  const runCommand: typeof original.runCommand = async (command) => {
    coreFallbackCalls.push([...command]);
    if (command[0] === "git") {
      return { stdout: "", stderr: "not a git repo", exitCode: 128, timedOut: false };
    }
    if (command[0] === "fallback-stub") {
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    }
    return { stdout: "", stderr: "command not found (test stub)", exitCode: 127, timedOut: false };
  };
  return { ...original, runCommand };
});

vi.mock("../src/core/run-hooks", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/run-hooks")>();
  return { ...original, reloadConfigIfChanged: vi.fn(original.reloadConfigIfChanged) };
});

vi.mock("../src/core/rules", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/rules")>();
  return { ...original, loadConstitution: vi.fn(original.loadConstitution) };
});

const artifactReadCounts = vi.hoisted(() => ({ count: 0 }));
const shellTargetParseCounts = vi.hoisted(() => ({ count: 0 }));

// Counts pre-flight artifact-state reads (plan 33 WP-06.1): the wrapper
// calls through to the real implementation, so behavior is unchanged and
// the count proves eligible calls read once while ineligible calls skip.
vi.mock("../src/core/harness", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/harness")>();
  return {
    ...original,
    artifactStateFirst: async (...args: Parameters<typeof original.artifactStateFirst>) => {
      artifactReadCounts.count += 1;
      return original.artifactStateFirst(...args);
    },
  };
});

// Counts shell-target parses per hook (plan 33 WP-15): passthrough, so
// verdicts are unchanged; the parse-once test proves one tokenization per
// tool_call instead of one per guard tier.
vi.mock("../src/adapters/pi/extract", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/adapters/pi/extract")>();
  return {
    ...original,
    extractPiShellTargets: (...args: Parameters<typeof original.extractPiShellTargets>) => {
      shellTargetParseCounts.count += 1;
      return original.extractPiShellTargets(...args);
    },
  };
});

function writeConfig(directory: string, body: string): void {
  writeFileSync(join(directory, ".dev-framework.yml"), body);
}

type SessionStartHandler = (
  event: PiSessionStartEvent,
  ctx: PiExtensionContext,
) => Promise<void> | void;
type SessionShutdownHandler = (
  event: PiSessionShutdownEvent,
  ctx: PiExtensionContext,
) => Promise<void> | void;
type BeforeAgentStartHandler = (
  event: PiBeforeAgentStartEvent,
  ctx: PiExtensionContext,
) => Promise<undefined> | undefined;

type ToolCallHandler = (
  event: PiToolCallEvent,
  ctx: PiExtensionContext,
) => Promise<PiToolCallResult> | PiToolCallResult;

type ToolResultHandler = (
  event: PiToolResultEvent,
  ctx: PiExtensionContext,
) => Promise<PiToolResultPatch | undefined> | PiToolResultPatch | undefined;

type BeforeSettleHandler = (
  event: PiAgentBeforeSettleEvent,
  ctx: PiExtensionContext,
) => Promise<PiAgentBeforeSettleResult | undefined> | PiAgentBeforeSettleResult | undefined;

interface PiRecordedCommand {
  name: string;
  description: string;
  handler: (args: string, ctx: PiExtensionContext) => unknown;
}

interface PiRecordedTool {
  name: string;
  description: string;
  parameters: unknown;
  executionMode?: string;
  execute: (...args: never[]) => unknown;
}

interface PiSentMessage {
  message: { customType?: unknown; content?: unknown; display?: unknown };
  options?: { deliverAs?: unknown; triggerTurn?: unknown };
}

interface PiHandlers {
  session_start?: SessionStartHandler;
  session_shutdown?: SessionShutdownHandler;
  before_agent_start?: BeforeAgentStartHandler;
  tool_call?: ToolCallHandler;
  tool_result?: ToolResultHandler;
  agent_before_settle?: BeforeSettleHandler;
}

interface Notified {
  message: string;
  type?: string;
}

function stubApi(
  opts: {
    piExec?: (
      command: string,
      args: string[],
    ) => Promise<{ stdout: string; stderr: string; code: number; killed: boolean }>;
    getCommands?: () => Array<{ name: string }>;
    sendUserMessage?: (content: string, options?: unknown) => void;
    throwOnRegisterCommands?: string[];
  } = {},
): {
  pi: PiApi;
  handlers: PiHandlers;
  notified: Notified[];
  commands: PiRecordedCommand[];
  tools: PiRecordedTool[];
  sent: PiSentMessage[];
  piCalls: Array<{ command: string; args: string[] }>;
} {
  const handlers: PiHandlers = {};
  const notified: Notified[] = [];
  const commands: PiRecordedCommand[] = [];
  const tools: PiRecordedTool[] = [];
  const sent: PiSentMessage[] = [];
  const piCalls: Array<{ command: string; args: string[] }> = [];
  const pi: PiApi = {
    on: (event, handler) => {
      if (event === "session_start") {
        handlers.session_start = handler as SessionStartHandler;
      } else if (event === "session_shutdown") {
        handlers.session_shutdown = handler as SessionShutdownHandler;
      } else if (event === "tool_call") {
        handlers.tool_call = handler as ToolCallHandler;
      } else if (event === "tool_result") {
        handlers.tool_result = handler as ToolResultHandler;
      } else if (event === "agent_before_settle") {
        handlers.agent_before_settle = handler as BeforeSettleHandler;
      } else if (event === "before_agent_start") {
        handlers.before_agent_start = handler as BeforeAgentStartHandler;
      } else {
        // Fail-fast: a silent fallthrough here once routed `tool_result`
        // into `before_agent_start`, blanking every injection test.
        throw new Error(`unexpected Pi event in test stub: ${event satisfies never}`);
      }
      return () => {
        if (event === "session_start") {
          delete handlers.session_start;
        } else if (event === "session_shutdown") {
          delete handlers.session_shutdown;
        } else if (event === "tool_call") {
          delete handlers.tool_call;
        } else if (event === "tool_result") {
          delete handlers.tool_result;
        } else if (event === "agent_before_settle") {
          delete handlers.agent_before_settle;
        } else {
          delete handlers.before_agent_start;
        }
      };
    },
    registerCommand: (name, options) => {
      if (opts.throwOnRegisterCommands?.includes(name)) {
        throw new Error(`host rejected command ${name}`);
      }
      commands.push({
        name,
        description: options.description,
        handler: options.handler as PiRecordedCommand["handler"],
      });
    },
    registerTool: (tool) => {
      tools.push({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        executionMode: tool.executionMode,
        execute: tool.execute as PiRecordedTool["execute"],
      });
    },
    sendMessage: (message, options) => {
      sent.push({ message, options });
    },
    ...(opts.piExec === undefined
      ? {}
      : {
          exec: (command: string, args: string[]) => {
            piCalls.push({ command, args });
            const run = opts.piExec;
            if (run === undefined) {
              throw new Error("unreachable: piExec guarded above");
            }
            return run(command, args);
          },
        }),
    ...(opts.getCommands === undefined ? {} : { getCommands: opts.getCommands }),
    ...(opts.sendUserMessage === undefined ? {} : { sendUserMessage: opts.sendUserMessage }),
  };
  return { pi, handlers, notified, commands, tools, sent, piCalls };
}

type ExecImpl = (
  command: string,
  args: string[],
  options?: { cwd?: string; timeout?: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string; code: number; killed: boolean }>;

function stubCtx(
  directory: string,
  sessionId: string,
  notified: Notified[],
  hasUI = false,
  execImpl: ExecImpl = async () => ({ stdout: "", stderr: "", code: 0, killed: false }),
): PiExtensionContext {
  return {
    cwd: directory,
    mode: "print",
    hasUI,
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      notify: (message, type) => {
        notified.push({ message, type });
      },
    },
    exec: execImpl,
  };
}

function startEvent(reason: PiSessionStartEvent["reason"] = "startup"): PiSessionStartEvent {
  return { type: "session_start", reason };
}

function agentEvent(sections: Record<string, string> = {}): PiBeforeAgentStartEvent {
  return {
    type: "before_agent_start",
    messageType: "user",
    systemPrompt: "base prompt",
    systemPromptOptions: { sections },
  };
}

describe("pi adapter slice 1: lifecycle, constitution, duties", () => {
  let directory: string;
  let extraDirs: string[];

  beforeEach(() => {
    clearConfigCache();
    directory = mkdtempSync(join(tmpdir(), "odf-pi-"));
    extraDirs = [];
  });

  afterEach(() => {
    for (const dir of [directory, ...extraDirs]) {
      rmSync(dir, { recursive: true, force: true });
    }
    extraDirs = [];
    clearConfigCache();
    // Keep the suite order-independent: no slice-2 test reads the module
    // global, but none may inherit a hook pointing at a deleted temp dir.
    setActiveState(null);
    vi.useRealTimers();
  });

  async function mount(
    dir: string,
    sessionId: string,
    reason: PiSessionStartEvent["reason"] = "startup",
  ): Promise<{ handlers: PiHandlers; notified: Notified[]; ctx: PiExtensionContext }> {
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctx = stubCtx(dir, sessionId, notified);
    await handlers.session_start?.(startEvent(reason), ctx);
    return { handlers, notified, ctx };
  }

  it("mounts on valid config and injects constitution plus roster sections", async () => {
    writeConfig(directory, "profile: standard\n");
    const { handlers, ctx } = await mount(directory, "s-1");
    const event = agentEvent();
    expect(await handlers.before_agent_start?.(event, ctx)).toBeUndefined();
    expect(typeof event.systemPromptOptions.sections[PI_CONSTITUTION_SECTION]).toBe("string");
    expect(event.systemPromptOptions.sections[PI_CONSTITUTION_SECTION] ?? "").not.toBe("");
    expect(typeof event.systemPromptOptions.sections[PI_ROSTER_SECTION]).toBe("string");
    // Empty tree stays silent: no drift section without templates.
    expect(PI_DRIFT_SECTION in event.systemPromptOptions.sections).toBe(false);
  });

  it("stamps a runtime snapshot for top-level mounts", async () => {
    writeConfig(directory, "profile: standard\n");
    await mount(directory, "s-1");
    let snapshot = await readRuntimeStatus(directory);
    for (let i = 0; i < 50 && snapshot === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      snapshot = await readRuntimeStatus(directory);
    }
    expect(snapshot?.idleHookVia).toBe("settlement");
    expect(snapshot?.continuation).toBe("armed");
  });

  it("reviewer child mounts do not stamp the shared snapshot (plan 33 WP-09.4)", async () => {
    writeConfig(directory, "profile: standard\n");
    await mount(directory, `${PI_CHILD_SESSION_PREFIX}pattern-abc123`);
    // A suppressed stamp never lands: poll the full window and require
    // silence, so a slow stamp reads as a failure, not a pass.
    let snapshot = await readRuntimeStatus(directory);
    for (let i = 0; i < 50 && snapshot === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      snapshot = await readRuntimeStatus(directory);
    }
    expect(snapshot).toBeNull();
  });

  it("stays dormant on config-load failure and never breaks run assembly", async () => {
    writeConfig(directory, "{ unbalanced: [\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctx = stubCtx(directory, "s-1", notified, true);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await handlers.session_start?.(startEvent(), ctx);
      const event = agentEvent();
      expect(await handlers.before_agent_start?.(event, ctx)).toBeUndefined();
      expect(event.systemPromptOptions.sections).toEqual({});
      // UI mode stays off the terminal: notify carries the failure, stderr silent.
      expect(errorSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(notified.some((n) => n.message.includes("ODF gates disabled"))).toBe(true);
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("writes each section once per session (content-keyed dedup)", async () => {
    writeConfig(directory, "profile: standard\n");
    const { handlers, ctx } = await mount(directory, "s-1");
    const first = agentEvent();
    await handlers.before_agent_start?.(first, ctx);
    const written = Object.keys(first.systemPromptOptions.sections).sort();
    expect(written).toContain(PI_CONSTITUTION_SECTION);
    expect(written).toContain(PI_ROSTER_SECTION);
    // Second run sees the same content: nothing rewritten, no duplicates.
    const second = agentEvent();
    await handlers.before_agent_start?.(second, ctx);
    expect(second.systemPromptOptions.sections).toEqual({});
  });

  it("refreshes sections when config content changes", async () => {
    writeConfig(directory, "profile: standard\n");
    const { handlers, ctx } = await mount(directory, "s-1");
    const first = agentEvent();
    await handlers.before_agent_start?.(first, ctx);
    const before = first.systemPromptOptions.sections[PI_ROSTER_SECTION];
    // Fake the clock past the 1s config-mtime throttle instead of
    // sleeping: the throttle reads Date.now, the mtime bump is real fs.
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(1500);
      const configPath = join(directory, ".dev-framework.yml");
      writeConfig(directory, "profile: strict\n");
      const later = new Date(Date.now() + 5000);
      utimesSync(configPath, later, later);
      const second = agentEvent();
      await handlers.before_agent_start?.(second, ctx);
      const after = second.systemPromptOptions.sections[PI_ROSTER_SECTION];
      expect(typeof after).toBe("string");
      expect(after).not.toBe(before);
      expect(after ?? "").toContain("strict");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps off fully dormant and advisory non-blocking", async () => {
    const offDir = mkdtempSync(join(tmpdir(), "odf-pi-off-"));
    try {
      writeConfig(offDir, "profile: off\n");
      const { handlers, ctx } = await mount(offDir, "s-off");
      const offEvent = agentEvent();
      await handlers.before_agent_start?.(offEvent, ctx);
      expect(offEvent.systemPromptOptions.sections).toEqual({});
    } finally {
      rmSync(offDir, { recursive: true, force: true });
    }

    const advDir = mkdtempSync(join(tmpdir(), "odf-pi-adv-"));
    try {
      writeConfig(advDir, "profile: advisory\n");
      const { handlers, ctx } = await mount(advDir, "s-adv");
      const advEvent = agentEvent();
      await handlers.before_agent_start?.(advEvent, ctx);
      expect(typeof advEvent.systemPromptOptions.sections[PI_CONSTITUTION_SECTION]).toBe("string");
    } finally {
      rmSync(advDir, { recursive: true, force: true });
    }
  });

  it("rebuilds scope on resume/fork and never reuses a cached PASS", async () => {
    writeConfig(directory, "profile: standard\n");
    const { handlers, ctx } = await mount(directory, "s-1", "startup");
    // Simulate an earned PASS, then resume: the cache must clear.
    const active = getActiveState();
    expect(active).not.toBeNull();
    if (active !== null) {
      active.passCache.key = "earned";
      active.passCache.summary = "PASS";
    }
    await handlers.session_start?.(startEvent("resume"), ctx);
    expect(getActiveState()?.passCache.key).toBeNull();
    // Fresh scope re-injects (the resumed session repeats the sections).
    const event = agentEvent();
    await handlers.before_agent_start?.(event, ctx);
    expect(PI_CONSTITUTION_SECTION in event.systemPromptOptions.sections).toBe(true);
  });

  it("tracks two session IDs independently", async () => {
    writeConfig(directory, "profile: standard\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctxA = stubCtx(directory, "s-A", notified);
    const ctxB = stubCtx(directory, "s-B", notified);
    await handlers.session_start?.(startEvent(), ctxA);
    await handlers.session_start?.(startEvent(), ctxB);
    const eventA = agentEvent();
    await handlers.before_agent_start?.(eventA, ctxA);
    expect(PI_CONSTITUTION_SECTION in eventA.systemPromptOptions.sections).toBe(true);
    // Session B has its own scope: full injection, unaffected by A.
    const eventB = agentEvent();
    await handlers.before_agent_start?.(eventB, ctxB);
    expect(PI_CONSTITUTION_SECTION in eventB.systemPromptOptions.sections).toBe(true);
    // Session A stays deduplicated.
    const eventA2 = agentEvent();
    await handlers.before_agent_start?.(eventA2, ctxA);
    expect(eventA2.systemPromptOptions.sections).toEqual({});
  });

  it("releases session scope on shutdown so the next run re-injects", async () => {
    writeConfig(directory, "profile: standard\n");
    const { handlers, ctx } = await mount(directory, "s-1");
    const first = agentEvent();
    await handlers.before_agent_start?.(first, ctx);
    expect(PI_CONSTITUTION_SECTION in first.systemPromptOptions.sections).toBe(true);
    const shutdown: PiSessionShutdownEvent = { type: "session_shutdown", reason: "quit" };
    await handlers.session_shutdown?.(shutdown, ctx);
    const second = agentEvent();
    await handlers.before_agent_start?.(second, ctx);
    expect(PI_CONSTITUTION_SECTION in second.systemPromptOptions.sections).toBe(true);
  });

  it("strips previously injected sections when the profile switches off", async () => {
    writeConfig(directory, "profile: standard\n");
    const { handlers, ctx } = await mount(directory, "s-1");
    const first = agentEvent();
    await handlers.before_agent_start?.(first, ctx);
    expect(PI_CONSTITUTION_SECTION in first.systemPromptOptions.sections).toBe(true);
    // The host persists sections across runs: carry them into the next
    // run, then switch the profile off mid-session.
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(1500);
      const configPath = join(directory, ".dev-framework.yml");
      writeConfig(directory, "profile: off\n");
      const later = new Date(Date.now() + 5000);
      utimesSync(configPath, later, later);
      const second = agentEvent({ ...first.systemPromptOptions.sections });
      await handlers.before_agent_start?.(second, ctx);
      expect(second.systemPromptOptions.sections).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays dormant when the session has no working directory", async () => {
    writeConfig(directory, "profile: standard\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctx: PiExtensionContext = { ...stubCtx(directory, "s-1", notified), cwd: "" };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await handlers.session_start?.(startEvent(), ctx);
      const event = agentEvent();
      expect(await handlers.before_agent_start?.(event, ctx)).toBeUndefined();
      expect(event.systemPromptOptions.sections).toEqual({});
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
    expect(getActiveState()).toBeNull();
  });

  it("leaves no stale hook behind when a rebuild fails", async () => {
    writeConfig(directory, "profile: standard\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctxA = stubCtx(directory, "s-A", notified);
    await handlers.session_start?.(startEvent(), ctxA);
    expect(getActiveState()).not.toBeNull();

    const dirB = mkdtempSync(join(tmpdir(), "odf-pi-broken-"));
    try {
      writeConfig(dirB, "{ unbalanced: [\n");
      const ctxB = stubCtx(dirB, "s-B", notified);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await handlers.session_start?.(startEvent(), ctxB);
      } finally {
        errorSpy.mockRestore();
      }
      // Honestly dormant: no hook for the broken directory, and the old
      // directory's hook is gone instead of serving the wrong project.
      expect(getActiveState()).toBeNull();
      const event = agentEvent();
      await handlers.before_agent_start?.(event, ctxB);
      expect(event.systemPromptOptions.sections).toEqual({});
      // Recovery: a later valid start remounts cleanly.
      await handlers.session_start?.(startEvent(), ctxA);
      const recovered = agentEvent();
      await handlers.before_agent_start?.(recovered, ctxA);
      expect(PI_CONSTITUTION_SECTION in recovered.systemPromptOptions.sections).toBe(true);
    } finally {
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("always writes for degraded session identity instead of sharing a scope", async () => {
    writeConfig(directory, "profile: standard\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const degraded = (sessionId: string): PiExtensionContext => ({
      ...stubCtx(directory, sessionId, notified),
      sessionManager: { getSessionId: () => "" },
    });
    await handlers.session_start?.(startEvent(), degraded(""));
    const first = agentEvent();
    await handlers.before_agent_start?.(first, degraded(""));
    expect(PI_CONSTITUTION_SECTION in first.systemPromptOptions.sections).toBe(true);
    // A second degraded session must not inherit the first one's dedup.
    const second = agentEvent();
    await handlers.before_agent_start?.(second, degraded(""));
    expect(PI_CONSTITUTION_SECTION in second.systemPromptOptions.sections).toBe(true);
  });

  it("rebinds host-bound seams on every session_start in the same directory", async () => {
    writeConfig(directory, "profile: standard\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    await handlers.session_start?.(startEvent(), stubCtx(directory, "s-A", notified));
    const firstLog = getActiveState()?.log;
    await handlers.session_start?.(startEvent(), stubCtx(directory, "s-B", notified));
    expect(getActiveState()?.log).not.toBe(firstLog);
  });
});

describe("pi adapter slice 2: pre-flight and guardrails", () => {
  let extraDirs: string[];

  beforeEach(() => {
    clearConfigCache();
    extraDirs = [];
  });

  afterEach(() => {
    for (const dir of extraDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    extraDirs = [];
    clearConfigCache();
    setActiveState(null);
  });

  /** Isolated directory with its own config (avoids the per-dir config cache). */
  function isolatedDir(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), "odf-pi-"));
    extraDirs.push(dir);
    writeConfig(dir, body);
    return dir;
  }

  function toolCallEvent(
    toolName: string,
    input: unknown,
    parentToolCallId?: string,
  ): PiToolCallEvent {
    return {
      type: "tool_call",
      toolCallId: "tool_test1",
      ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
      toolName,
      input,
    };
  }

  async function guard(
    dir: string,
    sessionId: string,
    event: PiToolCallEvent,
  ): Promise<PiToolCallResult> {
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctx = stubCtx(dir, sessionId, notified);
    await handlers.session_start?.(startEvent(), ctx);
    return handlers.tool_call?.(event, ctx);
  }

  it("allows an edit to an unprotected file", async () => {
    const dir = isolatedDir("profile: standard\n");
    const result = await guard(
      dir,
      "s-1",
      toolCallEvent("write", { path: "src/app.ts", content: "x" }),
    );
    expect(result).toBeUndefined();
  });

  it("parses shell redirect targets once per tool_call (plan 33 WP-15)", async () => {
    const dir = isolatedDir("profile: standard\n");
    shellTargetParseCounts.count = 0;
    // Benign redirect: the artifact duty and the guard tiers share the
    // one parse. tool_call/tool_result sharing stays out by design —
    // separate invocations, and cross-call memoization is forbidden.
    const result = await guard(dir, "s-1", toolCallEvent("bash", { command: "echo hi > out.txt" }));
    expect(result).toBeUndefined();
    expect(shellTargetParseCounts.count).toBe(1);
  });

  it("denies protected relative and absolute paths", async () => {
    const dir = isolatedDir("profile: standard\n");
    const relative = await guard(dir, "s-1", toolCallEvent("edit", { path: ".env", edits: [] }));
    expect(relative?.block).toBe(true);
    expect(relative?.reason ?? "").toContain(".env");
    const absolute = await guard(
      dir,
      "s-1",
      toolCallEvent("write", { path: join(dir, ".env"), content: "x" }),
    );
    expect(absolute?.block).toBe(true);
  });

  it("denies dangerous shell commands on bash and powershell", async () => {
    const dir = isolatedDir("profile: standard\n");
    const bash = await guard(dir, "s-1", toolCallEvent("bash", { command: "rm -rf /tmp/x" }));
    expect(bash?.block).toBe(true);
    const powershell = await guard(
      dir,
      "s-1",
      toolCallEvent("powershell", { command: "git push origin main" }),
    );
    expect(powershell?.block).toBe(true);
    expect(powershell?.reason ?? "").toContain("git push");
  });

  it("warns and allows under advisory, abstains when off", async () => {
    const advDir = isolatedDir("profile: advisory\n");
    const warned = await guard(advDir, "s-1", toolCallEvent("edit", { path: ".env", edits: [] }));
    expect(warned).toBeUndefined();
    const offDir = isolatedDir("profile: off\n");
    const untouched = await guard(
      offDir,
      "s-1",
      toolCallEvent("edit", { path: ".env", edits: [] }),
    );
    expect(untouched).toBeUndefined();
  });

  it("stands down guardrails under protect_off but keeps pre-flight", async () => {
    const dir = isolatedDir(
      "profile: standard\nprotect_off: true\npreflight:\n  - Read the README first\n",
    );
    // Dangerous shell passes: guardrails are off.
    const shell = await guard(dir, "s-1", toolCallEvent("bash", { command: "rm -rf /tmp/x" }));
    expect(shell).toBeUndefined();
    // Pre-flight still gates file edits.
    const edit = await guard(
      dir,
      "s-1",
      toolCallEvent("write", { path: "src/a.ts", content: "x" }),
    );
    expect(edit?.block).toBe(true);
    expect(edit?.reason ?? "").toContain("pre-flight");
  });

  it("orders pre-flight before guardrails and exempts the artifact itself", async () => {
    const dir = isolatedDir("profile: standard\npreflight:\n  - Read the README first\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctx = stubCtx(dir, "s-1", notified);
    await handlers.session_start?.(startEvent(), ctx);
    // Pre-flight fires before the (unprotected) path is even evaluated.
    const blocked = await handlers.tool_call?.(
      toolCallEvent("write", { path: "src/a.ts", content: "x" }),
      ctx,
    );
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason ?? "").toContain("pre-flight");
    // The artifact itself stays writable so the agent can comply.
    const artifact = await handlers.tool_call?.(
      toolCallEvent("write", { path: ".dev-framework/preflight.md", content: "findings" }),
      ctx,
    );
    expect(artifact).toBeUndefined();
    // Absolute and legacy spellings are the same artifact, not a bypass.
    const absolute = await handlers.tool_call?.(
      toolCallEvent("write", {
        path: join(dir, ".dev-framework", "preflight.md"),
        content: "findings",
      }),
      ctx,
    );
    expect(absolute).toBeUndefined();
    const legacy = await handlers.tool_call?.(
      toolCallEvent("write", {
        path: ".opencode/opencode-dev-framework/preflight.md",
        content: "findings",
      }),
      ctx,
    );
    expect(legacy).toBeUndefined();
    // Once the artifact exists, the block lifts for unprotected paths.
    mkdirSync(join(dir, ".dev-framework"), { recursive: true });
    writeFileSync(join(dir, ".dev-framework", "preflight.md"), "findings\n", "utf8");
    const released = await handlers.tool_call?.(
      toolCallEvent("write", { path: "src/a.ts", content: "x" }),
      ctx,
    );
    expect(released).toBeUndefined();
  });

  it("preflight skips the artifact read for ineligible calls (plan 33 WP-06.1)", async () => {
    const dir = isolatedDir("profile: standard\npreflight:\n  - Read the README first\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctx = stubCtx(dir, "s-1", notified);
    await handlers.session_start?.(startEvent(), ctx);
    // Read-only tools never reach the pre-flight read.
    artifactReadCounts.count = 0;
    const read = await handlers.tool_call?.(toolCallEvent("read", { path: "src/a.ts" }), ctx);
    expect(read).toBeUndefined();
    expect(artifactReadCounts.count).toBe(0);
    // The artifact itself stays writable without reading the old artifact.
    artifactReadCounts.count = 0;
    const artifact = await handlers.tool_call?.(
      toolCallEvent("write", { path: ".dev-framework/preflight.md", content: "findings" }),
      ctx,
    );
    expect(artifact).toBeUndefined();
    expect(artifactReadCounts.count).toBe(0);
    // A real edit reads once and blocks while the artifact is missing.
    artifactReadCounts.count = 0;
    const blocked = await handlers.tool_call?.(
      toolCallEvent("write", { path: "src/a.ts", content: "x" }),
      ctx,
    );
    expect(blocked?.block).toBe(true);
    expect(artifactReadCounts.count).toBe(1);
  });

  it("tool_result with no mutation paths returns before reload and session setup (plan 33 WP-06.2)", async () => {
    const dir = isolatedDir("profile: standard\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctx = stubCtx(dir, "s-1", notified);
    await handlers.session_start?.(startEvent(), ctx);
    const activeBefore = getActiveState();
    expect(activeBefore).not.toBeNull();
    // A read result carries no mutation paths: no reload, and no session
    // state is created for an unknown session id.
    vi.mocked(reloadConfigIfChanged).mockClear();
    const unknownCtx = stubCtx(dir, "s-never-started", notified);
    const readResult = {
      type: "tool_result",
      toolCallId: "tool_test1",
      toolName: "read",
      input: { path: "src/a.ts" },
      content: [{ type: "text", text: "ok" }],
      isError: false,
    } as const;
    const read = await handlers.tool_result?.(readResult, unknownCtx);
    expect(read).toBeUndefined();
    expect(vi.mocked(reloadConfigIfChanged).mock.calls.length).toBe(0);
    expect(getActiveState()).toBe(activeBefore);
    // The next path-bearing result still reloads first: a config change
    // made while idle is observed with live semantics.
    writeConfig(dir, "profile: off\n");
    const writeResult = {
      type: "tool_result",
      toolCallId: "tool_test1",
      toolName: "write",
      input: { path: "src/a.ts", content: "x" },
      content: [{ type: "text", text: "ok" }],
      isError: false,
    } as const;
    const off = await handlers.tool_result?.(writeResult, ctx);
    expect(vi.mocked(reloadConfigIfChanged).mock.calls.length).toBeGreaterThan(0);
    expect(off).toBeUndefined();
  });

  it("concurrent sessions share one pre-commit probe (plan 33 WP-07)", async () => {
    const dir = isolatedDir("profile: standard\nprecommit: auto\n");
    writeFileSync(join(dir, "a.txt"), "a\n", "utf8");
    writeFileSync(join(dir, "b.txt"), "b\n", "utf8");
    let versionSpawns = 0;
    const linted: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execImpl: ExecImpl = async (command, args) => {
      if (command === "pre-commit" && args[0] === "--version") {
        versionSpawns += 1;
        await gate;
        return { stdout: "3.7.0", stderr: "", code: 0, killed: false };
      }
      if (command === "pre-commit") {
        linted.push(args[args.length - 1]);
      }
      return { stdout: "", stderr: "", code: 0, killed: false };
    };
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctxA = stubCtx(dir, "s-1", notified, false, execImpl);
    const ctxB = stubCtx(dir, "s-2", notified, false, execImpl);
    await handlers.session_start?.(startEvent(), ctxA);
    await handlers.session_start?.(startEvent(), ctxB);
    const writeA = {
      type: "tool_result",
      toolCallId: "tool_1",
      toolName: "write",
      input: { path: "a.txt", content: "a" },
      content: [{ type: "text", text: "ok" }],
      isError: false,
    } as const;
    const writeB = {
      type: "tool_result",
      toolCallId: "tool_2",
      toolName: "write",
      input: { path: "b.txt", content: "b" },
      content: [{ type: "text", text: "ok" }],
      isError: false,
    } as const;
    const first = handlers.tool_result?.(writeA, ctxA);
    const second = handlers.tool_result?.(writeB, ctxB);
    // Both sessions park on the single factory-base probe.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(versionSpawns).toBe(1);
    release();
    await first;
    await second;
    expect(versionSpawns).toBe(1);
    // No waiter lint is dropped: each file still runs its own lint.
    expect(linted).toContain("a.txt");
    expect(linted).toContain("b.txt");
  });

  it("ignores malformed and unknown envelopes without throwing", async () => {
    const dir = isolatedDir("profile: standard\n");
    for (const input of [null, "path-string", {}, { path: 42 }, { command: ["x"] }]) {
      expect(await guard(dir, "s-1", toolCallEvent("write", input))).toBeUndefined();
      expect(await guard(dir, "s-1", toolCallEvent("bash", input))).toBeUndefined();
    }
    expect(await guard(dir, "s-1", toolCallEvent("frobnicate", { path: ".env" }))).toBeUndefined();
    expect(await guard(dir, "s-1", toolCallEvent("read", { path: ".env" }))).toBeUndefined();
  });

  it("guards shell redirect targets", async () => {
    const dir = isolatedDir("profile: standard\n");
    const blocked = await guard(dir, "s-1", toolCallEvent("bash", { command: "echo hi > .env" }));
    expect(blocked?.block).toBe(true);
    const allowed = await guard(
      dir,
      "s-1",
      toolCallEvent("bash", { command: "echo hi > notes.txt" }),
    );
    expect(allowed).toBeUndefined();
  });

  it("guards PowerShell cmdlet writes, not just redirections", async () => {
    const dir = isolatedDir("profile: standard\n");
    // `>` redirection in PowerShell still goes through the shared parser.
    const redirected = await guard(
      dir,
      "s-1",
      toolCallEvent("powershell", { command: "echo hi > .env" }),
    );
    expect(redirected?.block).toBe(true);
    // Cmdlet writes carry no redirect operator: positional and named.
    for (const command of [
      "Set-Content .env 'x'",
      'Set-Content -Path .env -Value "x"',
      "Out-File -FilePath .env -InputObject x",
      '"x" | Out-File .env',
      "Copy-Item notes.txt .env",
    ]) {
      const blocked = await guard(dir, "s-1", toolCallEvent("powershell", { command }));
      expect(blocked?.block).toBe(true);
    }
    // Unprotected cmdlet targets pass, as does a copy whose destination
    // is unprotected (the source read is not a write).
    const allowed = await guard(
      dir,
      "s-1",
      toolCallEvent("powershell", { command: "Set-Content notes.txt 'x'" }),
    );
    expect(allowed).toBeUndefined();
    const copyOut = await guard(
      dir,
      "s-1",
      toolCallEvent("powershell", { command: "Copy-Item .env notes.txt" }),
    );
    expect(copyOut).toBeUndefined();
  });

  it("denies nested review-artifact writes with explicit parent evidence", async () => {
    const dir = isolatedDir("profile: standard\n");
    const nested = await guard(
      dir,
      "s-1",
      toolCallEvent("write", { path: ".dev-framework/review.md", content: "x" }, "tool_1/1"),
    );
    expect(nested?.block).toBe(true);
    expect(nested?.reason ?? "").toContain("review");
    // Absolute spellings deny the same way.
    const absolute = await guard(
      dir,
      "s-1",
      toolCallEvent(
        "write",
        { path: join(dir, ".dev-framework", "review.md"), content: "x" },
        "tool_1/2",
      ),
    );
    expect(absolute?.block).toBe(true);
    // Denials never terminate the run: exact result shape, no `terminate`.
    expect(nested).toEqual({ block: true, reason: expect.any(String) });
    // Top-level sessions keep the duty: no parent evidence, no block.
    const topLevel = await guard(
      dir,
      "s-1",
      toolCallEvent("write", { path: ".dev-framework/review.md", content: "x" }),
    );
    expect(topLevel).toBeUndefined();
  });

  it("warns nested artifact writes under advisory", async () => {
    const dir = isolatedDir("profile: advisory\n");
    const warned = await guard(
      dir,
      "s-1",
      toolCallEvent("write", { path: ".dev-framework/review.md", content: "x" }, "tool_1/1"),
    );
    expect(warned).toBeUndefined();
  });

  it("treats shell redirect writes to the review artifact the same way", async () => {
    const dir = isolatedDir("profile: standard\n");
    // Top-level redirect to the artifact: allowed (the duty is theirs).
    const topLevel = await guard(
      dir,
      "s-1",
      toolCallEvent("bash", { command: "echo findings > .dev-framework/review.md" }),
    );
    expect(topLevel).toBeUndefined();
    // Nested redirect to the artifact: denied like a nested file write.
    const nested = await guard(
      dir,
      "s-1",
      toolCallEvent("bash", { command: "echo findings > .dev-framework/review.md" }, "tool_1/1"),
    );
    expect(nested?.block).toBe(true);
  });

  it("allows when dormant before any session_start", async () => {
    const dir = isolatedDir("profile: standard\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const result = await handlers.tool_call?.(
      toolCallEvent("edit", { path: ".env", edits: [] }),
      stubCtx(dir, "s-1", notified),
    );
    expect(result).toBeUndefined();
  });

  it("fails closed on guard evaluation errors under standard/strict", async () => {
    const throwing = {
      get path(): string {
        throw new Error("probe boom");
      },
    };
    const dir = isolatedDir("profile: standard\n");
    const blocked = await guard(dir, "s-1", toolCallEvent("write", throwing));
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason ?? "").toContain("tool_call guard error");
    const advDir = isolatedDir("profile: advisory\n");
    const warned = await guard(advDir, "s-1", toolCallEvent("write", throwing));
    expect(warned).toBeUndefined();
  });
});

describe("pi extract helpers", () => {
  it("reads session identity best-effort, never throws", () => {
    expect(sessionIdOf({ sessionManager: { getSessionId: () => "abc" } })).toBe("abc");
    expect(sessionIdOf(undefined)).toBe("unknown");
    expect(sessionIdOf({})).toBe("unknown");
    expect(
      sessionIdOf({
        sessionManager: {
          getSessionId: () => {
            throw new Error("boom");
          },
        },
      }),
    ).toBe("unknown");
  });

  it("assembles only non-null sections", () => {
    expect(buildPiSections({ constitution: null, roster: null, driftLine: null })).toEqual({});
    expect(buildPiSections({ constitution: "c", roster: "r", driftLine: "d" })).toEqual({
      [PI_CONSTITUTION_SECTION]: "c",
      [PI_ROSTER_SECTION]: "r",
      [PI_DRIFT_SECTION]: "d",
    });
  });

  it("extracts Pi tool-call paths and commands, never crashing", () => {
    expect(extractPiPaths("write", { path: "a.ts" })).toEqual(["a.ts"]);
    expect(extractPiPaths("edit", { path: "a.ts" })).toEqual(["a.ts"]);
    expect(extractPiPaths("bash", { command: "ls" })).toEqual([]);
    expect(extractPiPaths("write", null)).toEqual([]);
    expect(extractPiPaths("write", { path: "" })).toEqual([]);
    expect(extractPiPaths("frobnicate", { path: ".env" })).toEqual([]);
    expect(extractPiCommand("bash", { command: "ls" })).toBe("ls");
    expect(extractPiCommand("powershell", { command: "ls" })).toBe("ls");
    expect(extractPiCommand("write", { path: "a.ts" })).toBeUndefined();
    expect(extractPiCommand("bash", null)).toBeUndefined();
    expect(extractPiCommand("bash", { command: "" })).toBeUndefined();
  });

  it("reads nested-call parentage best-effort", () => {
    expect(hasParentToolCall({ parentToolCallId: "tool_1/1" })).toBe(true);
    expect(hasParentToolCall({})).toBe(false);
    expect(hasParentToolCall({ parentToolCallId: null })).toBe(false);
    expect(hasParentToolCall({ parentToolCallId: "" })).toBe(false);
    expect(hasParentToolCall({ parentToolCallId: 42 })).toBe(false);
  });

  it("extracts PowerShell cmdlet targets and shell-target unions", () => {
    expect(extractPowerShellTargets("Set-Content .env 'x'")).toEqual([".env"]);
    expect(extractPowerShellTargets('Set-Content -Path .env -Value "x"')).toEqual([".env"]);
    expect(extractPowerShellTargets("Out-File -FilePath out.txt -InputObject x")).toEqual([
      "out.txt",
    ]);
    expect(extractPowerShellTargets('"x" | Out-File .env')).toEqual([".env"]);
    expect(extractPowerShellTargets("Copy-Item a.txt b.txt")).toEqual(["b.txt"]);
    expect(extractPowerShellTargets("Copy-Item -Destination b.txt -Path a.txt")).toEqual(["b.txt"]);
    // Quoted cmdlet names are prose, not commands; switches take values.
    expect(extractPowerShellTargets('echo "Set-Content .env"')).toEqual([]);
    expect(extractPowerShellTargets("Set-Content -Value x")).toEqual([]);
    // The union keeps POSIX redirection for both shells and adds cmdlet
    // operands for PowerShell only.
    expect(extractPiShellTargets("bash", "echo hi > .env")).toEqual([".env"]);
    expect(extractPiShellTargets("powershell", "echo hi > .env")).toEqual([".env"]);
    expect(extractPiShellTargets("powershell", "Set-Content .env 'x'")).toEqual([".env"]);
    expect(extractPiShellTargets("bash", "Set-Content .env 'x'")).toEqual([]);
  });

  it("imports no OpenCode or DSH adapter code", () => {
    for (const file of ["index.ts", "extract.ts"]) {
      const source = readFileSync(join("src", "adapters", "pi", file), "utf8");
      expect(source).not.toMatch(/adapters\/(opencode|dsh)/);
      expect(source).not.toMatch(/from ["']@opencode\//);
    }
  });
});

describe("pi adapter slice 3: tracking and post-edit format/lint", () => {
  let extraDirs: string[];

  beforeEach(() => {
    clearConfigCache();
    extraDirs = [];
  });

  afterEach(() => {
    for (const dir of extraDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    extraDirs = [];
    clearConfigCache();
    setActiveState(null);
  });

  /** Isolated directory with its own config (avoids the per-dir config cache). */
  function isolatedDir(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), "odf-pi-"));
    extraDirs.push(dir);
    writeConfig(dir, body);
    return dir;
  }

  function resultEvent(
    toolName: string,
    input: unknown,
    opts: {
      isError?: boolean;
      content?: PiResultBlock[];
      structuredContent?: unknown;
    } = {},
  ): PiToolResultEvent {
    return {
      type: "tool_result",
      toolCallId: "tool_test1",
      toolName,
      input,
      content: opts.content ?? [{ type: "text", text: "ok" }],
      ...(opts.structuredContent === undefined
        ? {}
        : { structuredContent: opts.structuredContent }),
      isError: opts.isError ?? false,
    };
  }

  async function mountWithExec(
    dir: string,
    sessionId: string,
    spawned: string[][],
    behavior: Record<
      string,
      { stdout?: string; stderr?: string; code?: number; killed?: boolean }
    > = {},
    onSpawn?: (command: string, args?: string[]) => Promise<void> | void,
  ): Promise<{ handlers: PiHandlers; ctx: PiExtensionContext; notified: Notified[] }> {
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctx = stubCtx(dir, sessionId, notified, false, async (command, args) => {
      spawned.push([command, ...args]);
      await onSpawn?.(command, args);
      const found = behavior[command];
      return {
        stdout: found?.stdout ?? "",
        stderr: found?.stderr ?? "",
        code: found?.code ?? 0,
        killed: found?.killed ?? false,
      };
    });
    await handlers.session_start?.(startEvent(), ctx);
    return { handlers, ctx, notified };
  }

  const FORMAT_LINT_CONFIG = [
    "profile: standard",
    "commands:",
    '  format: "format-stub {file}"',
    '  lint: "lint-stub {file}"',
  ].join("\n");

  function writeProjectFile(dir: string, name: string): void {
    writeFileSync(join(dir, name), "content\n", "utf8");
  }

  it("tracks edits and appends feedback while preserving result fields", async () => {
    const dir = isolatedDir(`${FORMAT_LINT_CONFIG}\n`);
    writeProjectFile(dir, "a.ts");
    const spawned: string[][] = [];
    const { handlers, ctx } = await mountWithExec(dir, "s-1", spawned);
    const structured = { findings: [] as string[] };
    const patch = await handlers.tool_result?.(
      resultEvent("write", { path: "a.ts", content: "x" }, { structuredContent: structured }),
      ctx,
    );
    expect(patch).toBeDefined();
    expect(patch?.content?.length).toBe(2);
    expect(patch?.content?.[0]).toEqual({ type: "text", text: "ok" });
    expect(patch?.content?.[1]?.text ?? "").toContain("[odf post-edit]");
    // Unrelated result fields ride along: structured content is preserved,
    // and details/usage/isError are never set by the feedback path.
    expect(patch?.structuredContent).toBe(structured);
    expect(patch === undefined || "details" in patch).toBe(false);
    expect(patch?.isError).toBeUndefined();
    // The edit is tracked for the gate.
    expect(getActiveState()?.tracker.getChangedFiles()).toContain("a.ts");
    // Format ran before lint through the configured commands.
    expect(spawned.map((argv) => argv[0])).toEqual(["format-stub", "lint-stub"]);
  });

  it("tool_result lints shell redirect targets concurrently in input order (plan 33 WP-10)", async () => {
    const dir = isolatedDir('profile: standard\ncommands:\n  lint: "lint-stub {file}"\n');
    for (const file of ["a.txt", "b.txt", "c.txt"]) {
      writeProjectFile(dir, file);
    }
    const spawned: string[][] = [];
    const releases = new Map<string, () => void>();
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;
    const { handlers, ctx } = await mountWithExec(
      dir,
      "s-1",
      spawned,
      {},
      async (command, args) => {
        if (command === "lint-stub") {
          const file = args?.[0] as string;
          started.push(file);
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise<void>((resolve) => {
            releases.set(file, () => {
              active -= 1;
              resolve();
            });
          });
        }
      },
    );
    const pending = handlers.tool_result?.(
      resultEvent("bash", { command: "echo a > a.txt && echo b > b.txt && echo c > c.txt" }),
      ctx,
    );
    // All three lints overlap: sequential code would start exactly one.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(maxActive).toBe(3);
    // Release last-first; the feedback must still read in input order.
    for (const file of ["c.txt", "b.txt", "a.txt"]) {
      releases.get(file)?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const patch = (await pending) as { content?: Array<{ text?: string }> };
    const feedback = JSON.stringify(patch?.content ?? []);
    const positions = ["a.txt", "b.txt", "c.txt"].map((file) =>
      feedback.indexOf(`lint passed for ${file}`),
    );
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((x, y) => x - y)).toEqual(positions);
    expect(maxActive).toBe(3);
  });

  it("tool_result keeps formatter-bearing files sequential (plan 33 WP-10)", async () => {
    const dir = isolatedDir(
      'profile: standard\ncommands:\n  format: "format-stub {file}"\n  lint: "lint-stub {file}"\n',
    );
    for (const file of ["a.ts", "b.ts"]) {
      writeProjectFile(dir, file);
    }
    const spawned: string[][] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { handlers, ctx } = await mountWithExec(dir, "s-1", spawned, {}, async (command) => {
      if (command === "format-stub") {
        await held;
      }
    });
    const pending = handlers.tool_result?.(
      resultEvent("bash", { command: "echo a > a.ts && echo b > b.ts" }),
      ctx,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Serial: the second file's format never starts while the first is held.
    expect(spawned.filter((argv) => argv[0] === "format-stub")).toHaveLength(1);
    release();
    const patch = (await pending) as { content?: Array<{ text?: string }> };
    expect(spawned.filter((argv) => argv[0] === "format-stub")).toHaveLength(2);
    expect(spawned.filter((argv) => argv[0] === "lint-stub")).toHaveLength(2);
    const feedback = JSON.stringify(patch?.content ?? []);
    expect(feedback.indexOf("a.ts") < feedback.indexOf("b.ts")).toBe(true);
  });

  it("tracks failed calls without formatting or linting", async () => {
    const dir = isolatedDir(`${FORMAT_LINT_CONFIG}\n`);
    writeProjectFile(dir, "a.ts");
    const spawned: string[][] = [];
    const { handlers, ctx } = await mountWithExec(dir, "s-1", spawned);
    const patch = await handlers.tool_result?.(
      resultEvent("write", { path: "a.ts", content: "x" }, { isError: true }),
      ctx,
    );
    expect(patch).toBeUndefined();
    expect(getActiveState()?.tracker.getChangedFiles()).toContain("a.ts");
    expect(spawned).toEqual([]);
  });

  it("ignores tools with no paths", async () => {
    const dir = isolatedDir(`${FORMAT_LINT_CONFIG}\n`);
    const spawned: string[][] = [];
    const { handlers, ctx } = await mountWithExec(dir, "s-1", spawned);
    expect(await handlers.tool_result?.(resultEvent("bash", {}), ctx)).toBeUndefined();
    expect(
      await handlers.tool_result?.(resultEvent("read", { path: "a.ts" }), ctx),
    ).toBeUndefined();
    expect(spawned).toEqual([]);
    expect(getActiveState()?.tracker.getChangedFiles()).toEqual([]);
  });

  it("dedupes duplicate paths within one result", async () => {
    const dir = isolatedDir(`${FORMAT_LINT_CONFIG}\n`);
    writeProjectFile(dir, "a.ts");
    const spawned: string[][] = [];
    const { handlers, ctx } = await mountWithExec(dir, "s-1", spawned);
    await handlers.tool_result?.(resultEvent("bash", { command: "echo x > a.ts >> a.ts" }), ctx);
    const formats = spawned.filter((argv) => argv[0] === "format-stub");
    const lints = spawned.filter((argv) => argv[0] === "lint-stub");
    expect(formats.length).toBe(1);
    expect(lints.length).toBe(1);
  });

  it("turns model-fault lint into a same-turn error", async () => {
    const dir = isolatedDir(`${FORMAT_LINT_CONFIG}\n`);
    writeProjectFile(dir, "a.ts");
    const spawned: string[][] = [];
    const { handlers, ctx } = await mountWithExec(dir, "s-1", spawned, {
      "lint-stub": { stdout: "finding: bad indent", code: 1 },
    });
    const patch = await handlers.tool_result?.(
      resultEvent("write", { path: "a.ts", content: "x" }, { structuredContent: { n: 1 } }),
      ctx,
    );
    expect(patch?.isError).toBe(true);
    expect(patch?.content?.at(-1)?.text ?? "").toContain("fix them and retry");
    expect(patch?.content?.at(-1)?.text ?? "").toContain("finding: bad indent");
    expect(patch?.structuredContent).toEqual({ n: 1 });
  });

  it("treats infra-looking lint as accept with gate tracking", async () => {
    const cases: Array<{
      name: string;
      behavior: { stdout?: string; stderr?: string; code?: number; killed?: boolean };
    }> = [
      { name: "timeout", behavior: { killed: true } },
      { name: "missing binary", behavior: { code: 127 } },
      { name: "silent nonzero", behavior: { code: 1 } },
    ];
    for (const { name, behavior } of cases) {
      const dir = isolatedDir(`${FORMAT_LINT_CONFIG}\n`);
      writeProjectFile(dir, "a.ts");
      const spawned: string[][] = [];
      const { handlers, ctx } = await mountWithExec(dir, "s-1", spawned, { "lint-stub": behavior });
      const patch = await handlers.tool_result?.(
        resultEvent("write", { path: "a.ts", content: "x" }),
        ctx,
      );
      expect(patch?.isError, name).toBeUndefined();
      expect(getActiveState()?.tracker.getChangedFiles(), name).toContain("a.ts");
    }
  });

  it("reports without blocking under advisory and skips when off", async () => {
    const advDir = isolatedDir(
      ["profile: advisory", "commands:", '  lint: "lint-stub {file}"'].join("\n"),
    );
    writeProjectFile(advDir, "a.ts");
    const advSpawned: string[][] = [];
    const adv = await mountWithExec(advDir, "s-1", advSpawned, {
      "lint-stub": { stdout: "finding: bad", code: 1 },
    });
    const warned = await adv.handlers.tool_result?.(
      resultEvent("write", { path: "a.ts", content: "x" }),
      adv.ctx,
    );
    expect(warned?.isError).toBeUndefined();

    const offDir = isolatedDir("profile: off\n");
    const offSpawned: string[][] = [];
    const off = await mountWithExec(offDir, "s-1", offSpawned);
    expect(
      await off.handlers.tool_result?.(
        resultEvent("write", { path: "a.ts", content: "x" }),
        off.ctx,
      ),
    ).toBeUndefined();
    expect(offSpawned).toEqual([]);
  });

  it("handles concurrent results without losing or duplicating work", async () => {
    const dir = isolatedDir(`${FORMAT_LINT_CONFIG}\n`);
    writeProjectFile(dir, "a.ts");
    writeProjectFile(dir, "b.ts");
    const spawned: string[][] = [];
    const { handlers, ctx } = await mountWithExec(dir, "s-1", spawned);
    const [first, second] = await Promise.all([
      handlers.tool_result?.(resultEvent("write", { path: "a.ts", content: "x" }), ctx),
      handlers.tool_result?.(resultEvent("edit", { path: "b.ts", edits: [] }), ctx),
    ]);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(getActiveState()?.tracker.getChangedFiles()?.sort()).toEqual(["a.ts", "b.ts"]);
    const lints = spawned.filter((argv) => argv[0] === "lint-stub").map((argv) => argv.at(-1));
    expect(lints.sort()).toEqual(["a.ts", "b.ts"]);
  });

  it("never blocks on formatter failures", async () => {
    const dir = isolatedDir(`${FORMAT_LINT_CONFIG}\n`);
    writeProjectFile(dir, "a.ts");
    const spawned: string[][] = [];
    const { handlers, ctx } = await mountWithExec(dir, "s-1", spawned, {
      "format-stub": { stdout: "formatter blew up", code: 1 },
    });
    const patch = await handlers.tool_result?.(
      resultEvent("write", { path: "a.ts", content: "x" }),
      ctx,
    );
    expect(patch?.isError).toBeUndefined();
    expect(patch?.content?.at(-1)?.text ?? "").toContain("[odf post-edit]");
  });

  it("never spawns lint into a pre-aborted turn", async () => {
    const dir = isolatedDir(FORMAT_LINT_CONFIG);
    writeProjectFile(dir, "a.ts");
    const controller = new AbortController();
    controller.abort();
    const captured: Array<{
      command: string;
      args: string[];
      options?: { cwd?: string; timeout?: number; signal?: AbortSignal };
    }> = [];
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctx: PiExtensionContext = {
      ...stubCtx(dir, "s-abort", notified),
      signal: controller.signal,
      exec: async (command, args, options) => {
        captured.push({ command, args, options });
        return { stdout: "", stderr: "", code: 0, killed: false };
      },
    };
    await handlers.session_start?.(startEvent(), ctx);
    const patch = await handlers.tool_result?.(
      resultEvent("edit", { path: "a.ts", edits: [] }),
      ctx,
    );
    // A pre-aborted event spawns nothing (plan 33 review hardening): the
    // pre-abort short-circuit returns cancelled without calling exec, so
    // no lint failure is reported and the patch carries no error.
    expect(captured).toHaveLength(0);
    expect(patch?.isError).toBeUndefined();
  });

  it("ignores unknown tools and stays dormant before any session start", async () => {
    const dir = isolatedDir(`${FORMAT_LINT_CONFIG}\n`);
    const spawned: string[][] = [];
    const { handlers, ctx } = await mountWithExec(dir, "s-1", spawned);
    expect(
      await handlers.tool_result?.(resultEvent("frobnicate", { path: "a.ts" }), ctx),
    ).toBeUndefined();
    expect(spawned).toEqual([]);

    const dormant = stubApi();
    piFactory(dormant.pi);
    const dormantCtx = stubCtx(dir, "s-9", dormant.notified);
    expect(
      await dormant.handlers.tool_result?.(resultEvent("write", { path: "a.ts" }), dormantCtx),
    ).toBeUndefined();
  });

  it("isolates replaced projects: same relative names drain independently", async () => {
    const dirA = isolatedDir(`${FORMAT_LINT_CONFIG}\n`);
    const dirB = isolatedDir(`${FORMAT_LINT_CONFIG}\n`);
    writeProjectFile(dirA, "a.ts");
    writeProjectFile(dirB, "a.ts");
    const spawned: string[][] = [];
    // The first lint waits while the project is replaced underneath it.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lintCalls = 0;
    const execImpl: ExecImpl = async (command, args, options) => {
      spawned.push([command, ...args]);
      if (command === "lint-stub" && lintCalls++ === 0) {
        await gate;
      }
      // Per-project findings prove feedback never crosses the generation.
      const finding = options?.cwd === dirB ? "finding B" : "finding A";
      return { stdout: finding, stderr: "", code: 1, killed: false };
    };
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctxA = stubCtx(dirA, "s-1", notified, false, execImpl);
    await handlers.session_start?.(startEvent(), ctxA);
    const firstP = handlers.tool_result?.(
      resultEvent("write", { path: "a.ts", content: "x" }),
      ctxA,
    );
    for (let i = 0; i < 500 && !spawned.some((argv) => argv[0] === "lint-stub"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Replace the project while old work is still paused: identical
    // relative names in the new generation must neither suppress the old
    // work nor inherit its feedback.
    const ctxB = stubCtx(dirB, "s-2", notified, false, execImpl);
    await handlers.session_start?.(startEvent(), ctxB);
    const secondP = handlers.tool_result?.(
      resultEvent("write", { path: "a.ts", content: "y" }),
      ctxB,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(spawned.filter((argv) => argv[0] === "lint-stub")).toHaveLength(2);
    release();
    const [first, second] = await Promise.all([firstP, secondP]);
    expect(first?.isError).toBe(true);
    expect(second?.isError).toBe(true);
    expect(first?.content?.at(-1)?.text ?? "").toContain("finding A");
    expect(second?.content?.at(-1)?.text ?? "").toContain("finding B");
  });

  it("drains a trailing lint for same-file concurrent results", async () => {
    const dir = isolatedDir(`${FORMAT_LINT_CONFIG}\n`);
    writeProjectFile(dir, "a.ts");
    const spawned: string[][] = [];
    // Rendezvous: the first format call waits until the sibling result
    // has arrived, forcing a second arrival during the first format/lint
    // cycle. Under the old whole-operation skip the second result was
    // dropped and its final bytes never linted.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waiting = false;
    const { handlers, ctx } = await mountWithExec(
      dir,
      "s-1",
      spawned,
      { "lint-stub": { stdout: "finding: bad", code: 1 } },
      async (command) => {
        if (command === "format-stub" && !waiting) {
          waiting = true;
          await gate;
        }
      },
    );
    const firstP = handlers.tool_result?.(
      resultEvent("write", { path: "a.ts", content: "x" }),
      ctx,
    );
    for (let i = 0; i < 500 && !spawned.some((argv) => argv[0] === "format-stub"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Parked, not awaited: awaiting the coalesced handler before release
    // would deadlock by construction (quiescence needs the release).
    const secondP = handlers.tool_result?.(resultEvent("edit", { path: "a.ts", edits: [] }), ctx);
    release();
    const [first, second] = await Promise.all([firstP, secondP]);
    // Both edits are tracked, and every quiescent sequence ends with lint
    // evidence for the final bytes: the initial cycle plus one trailing
    // cycle, each format-then-lint. Both same-turn surfaces report the
    // final outcome — never a superseded intermediate, never nothing.
    expect(getActiveState()?.tracker.getChangedFiles()).toEqual(["a.ts"]);
    expect(spawned.filter((argv) => argv[0] === "format-stub")).toHaveLength(2);
    expect(spawned.filter((argv) => argv[0] === "lint-stub")).toHaveLength(2);
    expect(first?.isError).toBe(true);
    expect(second?.isError).toBe(true);
    expect(first?.content?.at(-1)?.text ?? "").toContain("finding: bad");
    expect(second?.content?.at(-1)?.text ?? "").toContain("finding: bad");
  });

  async function runCrossSessionDrainRace(
    shutdown: "older" | "newer",
  ): Promise<Array<{ sessionId: string; bytes: string }>> {
    const dir = isolatedDir('profile: standard\ncommands:\n  lint: "lint-stub {file}"\n');
    writeFileSync(join(dir, "a.ts"), "v1\n", "utf8");
    const calls: Array<{ sessionId: string; bytes: string }> = [];
    let markFirstLint!: () => void;
    const firstLint = new Promise<void>((resolve) => {
      markFirstLint = resolve;
    });
    let releaseFirstLint!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseFirstLint = resolve;
    });
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const execFor =
      (sessionId: string): ExecImpl =>
      async (command, _args, _options) => {
        if (command === "lint-stub") {
          calls.push({ sessionId, bytes: readFileSync(join(dir, "a.ts"), "utf8") });
          if (sessionId === "s-A" && calls.length === 1) {
            markFirstLint();
            await held;
          }
        }
        return { stdout: "", stderr: "", code: 0, killed: false };
      };
    const ctxA = stubCtx(dir, "s-A", notified, false, execFor("s-A"));
    const ctxB = stubCtx(dir, "s-B", notified, false, execFor("s-B"));
    await handlers.session_start?.(startEvent(), ctxA);
    await handlers.session_start?.(startEvent(), ctxB);
    const first = handlers.tool_result?.(
      resultEvent("write", { path: "a.ts", content: "v1" }),
      ctxA,
    );
    await firstLint;
    writeFileSync(join(dir, "a.ts"), "v2\n", "utf8");
    // The default fixture deliberately reuses one toolCallId. Result
    // ownership comes from each handler call, not an ID-based early return.
    const second = handlers.tool_result?.(resultEvent("edit", { path: "a.ts", edits: [] }), ctxB);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await handlers.session_shutdown?.(
      { type: "session_shutdown", reason: "quit" },
      shutdown === "older" ? ctxA : ctxB,
    );
    releaseFirstLint();
    await Promise.all([first, second]);
    return calls;
  }

  it("runs trailing same-file work with the newest session's live context", async () => {
    expect(await runCrossSessionDrainRace("older")).toEqual([
      { sessionId: "s-A", bytes: "v1\n" },
      { sessionId: "s-B", bytes: "v2\n" },
    ]);
  });

  it("falls back to a live arrival when the newest session shuts down", async () => {
    expect(await runCrossSessionDrainRace("newer")).toEqual([
      { sessionId: "s-A", bytes: "v1\n" },
      { sessionId: "s-A", bytes: "v2\n" },
    ]);
  });

  it("fails open when guard evaluation itself throws", async () => {
    const dir = isolatedDir("profile: standard\n");
    const spawned: string[][] = [];
    const { handlers, ctx } = await mountWithExec(dir, "s-1", spawned);
    const throwing = {
      get path(): string {
        throw new Error("probe boom");
      },
    };
    const blocked = await handlers.tool_result?.(resultEvent("write", throwing), ctx);
    expect(blocked?.block).toBeUndefined();
    expect(blocked).toBeUndefined();
    // Advisory degrades the same way: warn-and-continue, never a block.
    const advDir = isolatedDir("profile: advisory\n");
    const advSpawned: string[][] = [];
    const adv = await mountWithExec(advDir, "s-1", advSpawned);
    const warned = await adv.handlers.tool_result?.(resultEvent("write", throwing), adv.ctx);
    expect(warned).toBeUndefined();
  });

  it("detects pre-commit availability once per result when auto", async () => {
    const dir = isolatedDir(
      ["profile: standard", "precommit: auto", "commands:", '  lint: "lint-stub {file}"'].join(
        "\n",
      ),
    );
    writeProjectFile(dir, "a.ts");
    const spawned: string[][] = [];
    const { handlers, ctx } = await mountWithExec(dir, "s-1", spawned, {
      "pre-commit": { stdout: "pre-commit 3.0.0", code: 0 },
    });
    await handlers.tool_result?.(resultEvent("write", { path: "a.ts", content: "x" }), ctx);
    expect(spawned[0]?.[0]).toBe("pre-commit");
  });

  it("classifies lint outcomes for same-turn blocking", () => {
    const outcome = (
      filePath: string,
      result: { stdout: string; stderr: string; exitCode: number; timedOut: boolean },
    ): LintOutcome => ({ skipped: false, filePath, result });
    expect(lintBlockLines([{ skipped: true, filePath: "a.ts", reason: "x" }])).toEqual([]);
    expect(
      lintBlockLines([outcome("a.ts", { stdout: "", stderr: "", exitCode: 0, timedOut: false })]),
    ).toEqual([]);
    expect(
      lintBlockLines([outcome("a.ts", { stdout: "f", stderr: "", exitCode: 1, timedOut: true })]),
    ).toEqual([]);
    expect(
      lintBlockLines([
        outcome("a.ts", { stdout: "f", stderr: "", exitCode: 127, timedOut: false }),
      ]),
    ).toEqual([]);
    expect(
      lintBlockLines([outcome("a.ts", { stdout: "", stderr: "", exitCode: 1, timedOut: false })]),
    ).toEqual([]);
    const lines = lintBlockLines([
      outcome("a.ts", { stdout: "bad", stderr: "", exitCode: 1, timedOut: false }),
    ]);
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("lint failed for a.ts (exit 1)");
    // Long linter output is capped, not dumped unbounded into context.
    const long = lintBlockLines([
      outcome("f.ts", { stdout: "x".repeat(5000), stderr: "", exitCode: 1, timedOut: false }),
    ]);
    expect(long).toHaveLength(1);
    expect(long[0]).toContain("(truncated)");
    expect(long[0]?.length ?? 0).toBeLessThan(5000);
    // More faults than the cap: first lines plus an omission tail naming
    // the remainder, so one bad multi-file edit cannot flood context.
    const many = Array.from({ length: 7 }, (_, i) => ({
      skipped: false,
      filePath: `m${i}.ts`,
      result: { stdout: `err${i}`, stderr: "", exitCode: 1, timedOut: false },
    }));
    const capped = lintBlockLines(many);
    expect(capped).toHaveLength(6);
    expect(capped[0]).toContain("err0");
    expect(capped[4]).toContain("err4");
    expect(capped[5]).toContain("2 more files: m5.ts, m6.ts");
  });
});

describe("pi adapter slice 4: settlement gate", () => {
  let extraDirs: string[];

  beforeEach(() => {
    clearConfigCache();
    extraDirs = [];
  });

  afterEach(() => {
    for (const dir of extraDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    extraDirs = [];
    clearConfigCache();
    setActiveState(null);
    vi.useRealTimers();
  });

  /** Isolated directory with its own config (avoids the per-dir config cache). */
  function isolatedDir(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), "odf-pi-"));
    extraDirs.push(dir);
    writeConfig(dir, body);
    return dir;
  }

  function settleEvent(
    entries: PiBoundaryEntry[] = [],
    outcome: "completed" | "aborted" | "error" = "completed",
  ): PiAgentBeforeSettleEvent {
    return { type: "agent_before_settle", entries, continue: false, outcome };
  }

  async function settleIn(
    dir: string,
    sessionId: string,
    spawned: string[][],
    behavior: Record<
      string,
      { stdout?: string; stderr?: string; code?: number; killed?: boolean }
    > = {},
  ): Promise<{
    handlers: PiHandlers;
    ctx: PiExtensionContext;
    settle: (
      event: PiAgentBeforeSettleEvent,
    ) => Promise<PiAgentBeforeSettleResult | undefined> | PiAgentBeforeSettleResult | undefined;
  }> {
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctx = stubCtx(dir, sessionId, notified, false, async (command, args) => {
      spawned.push([command, ...args]);
      const found = behavior[command];
      return {
        stdout: found?.stdout ?? "",
        stderr: found?.stderr ?? "",
        code: found?.code ?? 0,
        killed: found?.killed ?? false,
      };
    });
    await handlers.session_start?.(startEvent(), ctx);
    const settle = (event: PiAgentBeforeSettleEvent) => handlers.agent_before_settle?.(event, ctx);
    return { handlers, ctx, settle };
  }

  function trackFile(name: string, dir: string): void {
    writeFileSync(join(dir, name), "content\n", "utf8");
    getActiveState()?.tracker.add(name, dir);
  }

  it("skips non-completed and aborted settlements before child probing (plan 33 WP-06.4)", async () => {
    const dir = isolatedDir("profile: standard\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const base = stubCtx(dir, "s-1", notified);
    await handlers.session_start?.(startEvent(), base);
    // A session dir that WOULD identify a reviewer child via its marker:
    // if the handler probed identity first, it would find it. Dead runs
    // must never get that far.
    const markerDir = mkdtempSync(join(tmpdir(), "odf-pi-sess-"));
    extraDirs.push(markerDir);
    writeFileSync(join(markerDir, PI_CHILD_MARKER_FILE), '{"version":1}\n', "utf8");
    const getSessionDir = vi.fn(() => markerDir);
    const probed = {
      ...base,
      sessionManager: { getSessionId: () => "s-1", getSessionDir },
    };
    // Errored outcome: no marker access, no parentage probe.
    const errored = await handlers.agent_before_settle?.(settleEvent([], "error"), probed);
    expect(errored).toBeUndefined();
    expect(getSessionDir).not.toHaveBeenCalled();
    // Aborted signal on a completed outcome: same early exit.
    const controller = new AbortController();
    controller.abort();
    const abortedCtx = { ...probed, signal: controller.signal };
    const aborted = await handlers.agent_before_settle?.(settleEvent([], "completed"), abortedCtx);
    expect(aborted).toBeUndefined();
    expect(getSessionDir).not.toHaveBeenCalled();
    // A completed reviewer child still resolves identity first: the
    // marker IS accessed, and the run exits before any gate work.
    const child = await handlers.agent_before_settle?.(settleEvent([], "completed"), probed);
    expect(child).toBeUndefined();
    expect(getSessionDir).toHaveBeenCalled();
  });

  it("requests one continuation on a missing review", async () => {
    const dir = isolatedDir("profile: standard\n");
    const spawned: string[][] = [];
    const { settle } = await settleIn(dir, "s-1", spawned);
    trackFile("a.ts", dir);
    const result = await settle(settleEvent());
    expect(result).toEqual({
      entries: [
        {
          type: "custom_message",
          customType: PI_COMPLETION_GATE_TYPE,
          content: expect.stringContaining("peer-review"),
          display: false,
        },
      ],
      continue: true,
    });
  });

  it("defers gate commands on a missing review (Plan 31 Proposal B)", async () => {
    // The gate command would fail if it ran: the missing review must
    // block first, before any spawn.
    const dir = isolatedDir(["profile: standard", "commands:", '  test: "fail-stub"'].join("\n"));
    const spawned: string[][] = [];
    const { settle } = await settleIn(dir, "s-1", spawned, { "fail-stub": { code: 1 } });
    trackFile("a.ts", dir);
    const result = await settle(settleEvent());
    expect(result?.continue).toBe(true);
    const content = String(
      (result?.entries?.[0] as { content?: unknown } | undefined)?.content ?? "",
    );
    expect(content).toContain("peer-review");
    expect(content).toContain("deferred");
    expect(content).toContain("unknown");
    // Proposal A prefill rides the deferred block too.
    expect(content).toContain("Suggested review skeleton");
    // Only git probes ran: the failing gate command never spawned.
    expect(spawned.filter((argv) => argv[0] !== "git")).toEqual([]);
  });

  it("requests one continuation on a red gate", async () => {
    const dir = isolatedDir(
      [
        "profile: standard",
        "gate:",
        "  require_review: false",
        "commands:",
        '  test: "fail-stub"',
      ].join("\n"),
    );
    const spawned: string[][] = [];
    const { settle } = await settleIn(dir, "s-1", spawned, {
      "fail-stub": { stdout: "boom", code: 1 },
    });
    trackFile("a.ts", dir);
    const result = await settle(settleEvent());
    expect(result?.continue).toBe(true);
    expect(result?.entries).toHaveLength(1);
    const firstEntry = result?.entries?.[0] as { content?: unknown } | undefined;
    expect(String(firstEntry?.content ?? "")).toContain("checks are failing");
  });

  it("settles silently on a clean pass and clears tracking", async () => {
    const dir = isolatedDir(
      [
        "profile: standard",
        "gate:",
        "  require_review: false",
        "commands:",
        '  test: "ok-stub"',
      ].join("\n"),
    );
    const spawned: string[][] = [];
    const { settle } = await settleIn(dir, "s-1", spawned);
    trackFile("a.ts", dir);
    expect(await settle(settleEvent())).toBeUndefined();
    expect(spawned.map((argv) => argv[0])).toContain("ok-stub");
    expect(getActiveState()?.tracker.getChangedFiles()).toEqual([]);
  });

  it("routes gate progress through footer status in UI mode, never the terminal", async () => {
    const dir = isolatedDir(
      [
        "profile: standard",
        "gate:",
        "  require_review: false",
        "commands:",
        '  test: "ok-stub"',
      ].join("\n"),
    );
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const statusCalls: Array<{ key: string; text: string | undefined }> = [];
    const errors: unknown[] = [];
    const warned: unknown[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((text) => {
      errors.push(text);
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((text) => {
      warned.push(text);
    });
    try {
      const ctx: PiExtensionContext = {
        ...stubCtx(dir, "s-ui", notified),
        hasUI: true,
        ui: {
          notify: (message, type) => {
            notified.push({ message, type });
          },
          setStatus: (key, text) => {
            statusCalls.push({ key, text });
          },
        },
      };
      await handlers.session_start?.(startEvent(), ctx);
      expect(await handlers.agent_before_settle?.(settleEvent(), ctx)).toBeUndefined();
      // Terminal untouched: the TUI owns it, so no raw stderr may leak.
      expect(errors).toEqual([]);
      expect(warned).toEqual([]);
      // Progress announced on the footer and cleared on exit.
      expect(statusCalls.length).toBeGreaterThanOrEqual(2);
      expect(statusCalls[0]).toEqual({ key: "odf", text: "odf: running completion gate" });
      expect(statusCalls[statusCalls.length - 1]).toEqual({ key: "odf", text: undefined });
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("settles without footer status when the host predates setStatus", async () => {
    const dir = isolatedDir(
      [
        "profile: standard",
        "gate:",
        "  require_review: false",
        "commands:",
        '  test: "ok-stub"',
      ].join("\n"),
    );
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctx: PiExtensionContext = {
      ...stubCtx(dir, "s-old-ui", notified),
      hasUI: true,
    };
    await handlers.session_start?.(startEvent(), ctx);
    expect(await handlers.agent_before_settle?.(settleEvent(), ctx)).toBeUndefined();
  });

  it("skips an unchanged tree without running the gate", async () => {
    const dir = isolatedDir(
      [
        "profile: standard",
        "gate:",
        "  require_review: false",
        "commands:",
        '  test: "ok-stub"',
      ].join("\n"),
    );
    const spawned: string[][] = [];
    const { settle } = await settleIn(dir, "s-1", spawned);
    expect(await settle(settleEvent())).toBeUndefined();
    // The git changed-file fallback probe runs, but no gate suite does.
    expect(spawned.map((argv) => argv[0])).not.toContain("ok-stub");
  });

  it("stands down at the block budget", async () => {
    const dir = isolatedDir("profile: standard\ngate:\n  max_blocks: 1\n");
    const spawned: string[][] = [];
    const { settle } = await settleIn(dir, "s-1", spawned);
    trackFile("a.ts", dir);
    // Fire 1 (block 1/1): continuation. Fire 2 (block 2/1): stand-down.
    // Stuck detection stays quiet: the second evaluation is only the
    // first repeat, which is still admitted — the budget trips first.
    expect((await settle(settleEvent()))?.continue).toBe(true);
    expect(await settle(settleEvent())).toBeUndefined();
  });

  it("stands down on the third identical failure", async () => {
    const dir = isolatedDir("profile: standard\n");
    const spawned: string[][] = [];
    const { settle } = await settleIn(dir, "s-1", spawned);
    trackFile("a.ts", dir);
    expect((await settle(settleEvent()))?.continue).toBe(true);
    expect((await settle(settleEvent()))?.continue).toBe(true);
    expect(await settle(settleEvent())).toBeUndefined();
  });

  it("admits again when new edits reset no-progress", async () => {
    const dir = isolatedDir("profile: standard\n");
    const spawned: string[][] = [];
    const { settle } = await settleIn(dir, "s-1", spawned);
    trackFile("a.ts", dir);
    expect((await settle(settleEvent()))?.continue).toBe(true);
    expect((await settle(settleEvent()))?.continue).toBe(true);
    // A new edit changes the failure files: the count restarts, so the
    // next identical evaluation blocks instead of standing down.
    trackFile("b.ts", dir);
    expect((await settle(settleEvent()))?.continue).toBe(true);
    expect(await settle(settleEvent())).toBeUndefined();
  });

  it("blocks on a weakened contract with a reload between evaluations", async () => {
    const dir = isolatedDir("profile: standard\n");
    const spawned: string[][] = [];
    const { settle } = await settleIn(dir, "s-1", spawned);
    trackFile("a.ts", dir);
    expect((await settle(settleEvent()))?.continue).toBe(true);
    // Mid-session duty reduction (dropping require_review): the next
    // evaluation names the weakening instead of the gate outcome.
    // block_on_failure stays true, so the verdict still blocks.
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(1500);
      const configPath = join(dir, ".dev-framework.yml");
      writeConfig(dir, "profile: standard\ngate:\n  require_review: false\n");
      const later = new Date(Date.now() + 5000);
      utimesSync(configPath, later, later);
      const result = await settle(settleEvent());
      expect(result?.continue).toBe(true);
      const content = String(
        (result?.entries?.[0] as { content?: unknown } | undefined)?.content ?? "",
      );
      expect(content).toContain("weakened");
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips child sessions, aborted runs, errors, and off profiles", async () => {
    const dir = isolatedDir("profile: standard\n");
    const spawned: string[][] = [];
    const { settle } = await settleIn(dir, "s-1", spawned);
    const saved = process.env.ODF_PI_CHILD;
    process.env.ODF_PI_CHILD = "1";
    try {
      expect(await settle(settleEvent())).toBeUndefined();
    } finally {
      if (saved === undefined) {
        delete process.env.ODF_PI_CHILD;
      } else {
        process.env.ODF_PI_CHILD = saved;
      }
    }
    expect(spawned).toEqual([]);
    expect(await settle(settleEvent([], "aborted"))).toBeUndefined();
    expect(await settle(settleEvent([], "error"))).toBeUndefined();

    const offDir = isolatedDir("profile: off\n");
    const offSpawned: string[][] = [];
    const off = await settleIn(offDir, "s-off", offSpawned);
    expect(await off.settle(settleEvent())).toBeUndefined();
    expect(offSpawned).toEqual([]);
  });

  it("stays dormant before any session start and fails open on malformed input", async () => {
    const dir = isolatedDir("profile: standard\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const dormant = stubCtx(dir, "s-9", notified);
    expect(await handlers.agent_before_settle?.(settleEvent(), dormant)).toBeUndefined();

    const spawned: string[][] = [];
    const { settle } = await settleIn(dir, "s-1", spawned);
    // Malformed boundary input (entries missing) throws inside the
    // handler and degrades to fail-open undefined — never a crash into
    // the host's settle path.
    const malformed = {
      type: "agent_before_settle",
      continue: false,
      outcome: "completed",
    } as unknown as PiAgentBeforeSettleEvent;
    expect(await settle(malformed)).toBeUndefined();
  });

  it("preserves other extensions entries and requests exactly one turn", async () => {
    const dir = isolatedDir("profile: standard\n");
    const spawned: string[][] = [];
    const { settle } = await settleIn(dir, "s-1", spawned);
    trackFile("a.ts", dir);
    const incoming = { type: "custom", customType: "other-ext", data: { n: 1 } };
    const result = await settle(settleEvent([incoming]));
    expect(result?.entries?.[0]).toEqual(incoming);
    expect(result?.entries).toHaveLength(2);
    expect(result).toEqual({
      entries: [
        incoming,
        {
          type: "custom_message",
          customType: PI_COMPLETION_GATE_TYPE,
          content: expect.any(String),
          display: false,
        },
      ],
      continue: true,
    });
  });

  it("stays idempotent when the host carries the gate entry into the next settle", async () => {
    const dir = isolatedDir("profile: standard\n");
    const spawned: string[][] = [];
    const { settle } = await settleIn(dir, "s-1", spawned);
    trackFile("a.ts", dir);
    const first = await settle(settleEvent());
    expect(first?.continue).toBe(true);
    // The host replays the previously appended gate entry: the next
    // block replaces it instead of stacking a second copy.
    const second = await settle(settleEvent(first?.entries ?? []));
    expect(second?.continue).toBe(true);
    const gates = (second?.entries ?? []).filter(
      (entry) => (entry as { customType?: unknown }).customType === PI_COMPLETION_GATE_TYPE,
    );
    expect(gates).toHaveLength(1);
  });

  it("counts blocks per session independently", async () => {
    const dir = isolatedDir("profile: standard\n");
    const spawned: string[][] = [];
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const exec = async (command: string, args: string[]) => {
      spawned.push([command, ...args]);
      return { stdout: "", stderr: "", code: 0, killed: false };
    };
    const ctxA = stubCtx(dir, "s-A", notified, false, exec);
    const ctxB = stubCtx(dir, "s-B", notified, false, exec);
    await handlers.session_start?.(startEvent(), ctxA);
    trackFile("a.ts", dir);
    await handlers.session_start?.(startEvent(), ctxB);
    trackFile("b.ts", dir);
    const settleA = (event: PiAgentBeforeSettleEvent) =>
      handlers.agent_before_settle?.(event, ctxA);
    const settleB = (event: PiAgentBeforeSettleEvent) =>
      handlers.agent_before_settle?.(event, ctxB);
    const first = await settleA(settleEvent());
    const secondA = await settleA(settleEvent());
    const firstB = await settleB(settleEvent());
    const text = (result: unknown): string =>
      String(
        (result as { entries?: Array<{ content?: unknown }> } | undefined)?.entries?.[0]?.content ??
          "",
      );
    expect(text(first)).toContain("Block 1/");
    expect(text(secondA)).toContain("Block 2/");
    expect(text(firstB)).toContain("Block 1/");
  });

  it("stamps settlement snapshots from armed to dispatched", async () => {
    const dir = isolatedDir("profile: standard\n");
    const spawned: string[][] = [];
    const { settle } = await settleIn(dir, "s-1", spawned);
    let snapshot = await readRuntimeStatus(dir);
    for (let i = 0; i < 50 && snapshot === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      snapshot = await readRuntimeStatus(dir);
    }
    expect(snapshot?.idleHookVia).toBe("settlement");
    expect(snapshot?.continuation).toBe("armed");
    // After a blocked evaluation the snapshot reports the dispatched
    // continuation.
    trackFile("a.ts", dir);
    expect((await settle(settleEvent()))?.continue).toBe(true);
    let dispatched = await readRuntimeStatus(dir);
    for (let i = 0; i < 50 && dispatched?.continuation !== "idle"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      dispatched = await readRuntimeStatus(dir);
    }
    expect(dispatched?.idleHookVia).toBe("settlement");
    expect(dispatched?.continuation).toBe("idle");
  });

  it("reads child process identity from the environment", () => {
    expect(isPiChildProcess({} as NodeJS.ProcessEnv)).toBe(false);
    expect(isPiChildProcess({ ODF_PI_CHILD: "1" } as NodeJS.ProcessEnv)).toBe(true);
    expect(isPiChildProcess({ ODF_PI_CHILD: "0" } as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe("pi adapter slice 5: tools and human commands", () => {
  let extraDirs: string[];

  beforeEach(() => {
    clearConfigCache();
    extraDirs = [];
  });

  afterEach(() => {
    for (const dir of extraDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    extraDirs = [];
    clearConfigCache();
    setActiveState(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Isolated directory with its own config (avoids the per-dir config cache). */
  function isolatedDir(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), "odf-pi-"));
    extraDirs.push(dir);
    writeConfig(dir, body);
    return dir;
  }

  interface Slice5Harness {
    handlers: PiHandlers;
    ctx: PiExtensionContext;
    notified: Notified[];
    commands: PiRecordedCommand[];
    tools: PiRecordedTool[];
    sent: PiSentMessage[];
    spawned: string[][];
    command: (input: string, hasUI?: boolean) => Promise<unknown>;
    tool: (name: string, input?: unknown) => Promise<unknown>;
  }

  /**
   * Test-registered stand-ins for the companion's init flows (plan 48
   * slice 2: the flows live in the companion, so core tests never
   * import the moved modules). Parsing is the real shared
   * `parseInitArgs`; the run emulates the refusal push through
   * `deliver` so the adapter handoff plumbing stays pinned while the
   * real refusal text lives in the companion suite.
   */
  function registerStubInitFlows(): void {
    for (const label of ["semgrep", "tsc", "eslint"] as const) {
      const commandName = `df-init-${label}`;
      registerInitFlow({
        label,
        format: `odf-test-${label}`,
        helpLine: `Wire a ${label} findings producer (test stub)`,
        parseArgs: (raw: string) => parseInitArgs(raw, commandName),
        runCommand: async (deps) => {
          await deps.deliver(
            `${commandName}: no translator is registered for format \`odf-test-${label}\` (test stub refusal).`,
            deps.delivery,
          );
          return true;
        },
      });
    }
    // Manual stub: a tiny flag scan (the real parser is companion-
    // tested) whose run echoes the threaded declaration so the
    // adapter's parseArgs → deps.manual threading stays pinned.
    registerInitFlow({
      label: "manual",
      format: "odf-test-manual",
      helpLine: "Wire a manual attribution entry (test stub)",
      parseArgs: (raw: string) => {
        const tokens = splitCommand(raw);
        const value = (flag: string): string | undefined => {
          const index = tokens.indexOf(flag);
          return index >= 0 ? tokens[index + 1] : undefined;
        };
        const scope = value("--scope");
        return {
          refresh: raw.includes("--refresh"),
          manual: {
            check: value("--check") ?? "",
            producer: value("--producer") ?? "",
            format: value("--format") ?? "",
            ...(scope === undefined ? {} : { scope }),
          },
        };
      },
      runCommand: async (deps) => {
        await deps.deliver(`df-init-manual: manual=${JSON.stringify(deps.manual)}`, deps.delivery);
        return true;
      },
    });
  }

  async function mountSlice5(
    dir: string,
    sessionId: string,
    behavior: Record<
      string,
      { stdout?: string; stderr?: string; code?: number; killed?: boolean }
    > = {},
  ): Promise<Slice5Harness> {
    registerStubInitFlows();
    const spawned: string[][] = [];
    const { pi, handlers, notified, commands, tools, sent } = stubApi();
    piFactory(pi);
    const ctx = stubCtx(dir, sessionId, notified, false, async (command, args) => {
      spawned.push([command, ...args]);
      const found = behavior[command];
      return {
        stdout: found?.stdout ?? "",
        stderr: found?.stderr ?? "",
        code: found?.code ?? 0,
        killed: found?.killed ?? false,
      };
    });
    await handlers.session_start?.(startEvent(), ctx);
    const findCommand = (name: string): PiRecordedCommand => {
      const found = commands.find((entry) => entry.name === name);
      if (found === undefined) {
        throw new Error(`command not registered: ${name}`);
      }
      return found;
    };
    const findTool = (name: string): PiRecordedTool => {
      const found = tools.find((entry) => entry.name === name);
      if (found === undefined) {
        throw new Error(`tool not registered: ${name}`);
      }
      return found;
    };
    return {
      handlers,
      ctx,
      notified,
      commands,
      tools,
      sent,
      spawned,
      command: (input: string, hasUI = false) => {
        const space = input.indexOf(" ");
        const name = space === -1 ? input : input.slice(0, space);
        const args = space === -1 ? "" : input.slice(space + 1);
        const entry = findCommand(name);
        const commandCtx: PiExtensionContext = hasUI ? { ...ctx, hasUI: true } : ctx;
        return entry.handler(args, commandCtx);
      },
      tool: (name, input = {}) =>
        findTool(name).execute("tool_test", input, undefined, undefined, ctx),
    };
  }

  function trackFile(name: string, dir: string): void {
    writeFileSync(join(dir, name), "content\n", "utf8");
    getActiveState()?.tracker.add(name, dir);
  }

  it("registers all commands and tools, and no df-goal", async () => {
    const dir = isolatedDir("profile: standard\n");
    const { commands, tools } = await mountSlice5(dir, "s-1");
    expect(commands.map((entry) => entry.name).sort()).toEqual(
      [
        "df-baseline",
        "df-help",
        "df-ignore",
        "df-init",
        "df-init-eslint",
        "df-init-manual",
        "df-init-semgrep",
        "df-init-tsc",
        "df-profile",
        "df-runtime",
        "df-status",
        "df-update",
        "df-verify",
      ].sort(),
    );
    expect(tools.map((entry) => entry.name).sort()).toEqual(
      [
        "dev_framework_verify",
        "dev_framework_set_profile",
        "dev_framework_ignore",
        "dev_framework_status",
        "dev_framework_init",
        "dev_framework_update",
        "dev_framework_runtime",
      ].sort(),
    );
  });

  it("lists help without a goal command and names the gap", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    const logged: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((text: unknown) => {
      logged.push(String(text));
    });
    try {
      await harness.command("df-help");
    } finally {
      logSpy.mockRestore();
    }
    const text = logged.join("\n");
    expect(text).toContain("/df-status");
    expect(text).toContain("/df-verify");
    expect(text).not.toMatch(/^\/df-goal /m);
    expect(text).toContain("not available on Pi");
  });

  it("displays status text without a model turn and reports real limits", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    trackFile("a.ts", dir);
    const logged: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((text: unknown) => {
      logged.push(String(text));
    });
    try {
      await harness.command("df-status");
    } finally {
      logSpy.mockRestore();
    }
    const text = logged.join("\n");
    expect(text).toContain("Profile: standard");
    expect(text).toContain("a.ts");
    expect(text).toContain("Continuation (settlement): armed");
    expect(text).toContain("Pi adapter limits");
    expect(text).toContain("no /df-goal");
  });

  it("shows block counts and dispatched continuation after a red gate", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    trackFile("a.ts", dir);
    await harness.handlers.agent_before_settle?.(
      { type: "agent_before_settle", entries: [], continue: false, outcome: "completed" },
      harness.ctx,
    );
    const logged: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((text: unknown) => {
      logged.push(String(text));
    });
    try {
      await harness.command("df-status");
    } finally {
      logSpy.mockRestore();
    }
    const text = logged.join("\n");
    expect(text).toContain("Completion gate blocks");
    expect(text).toContain("1/3");
    expect(text).toContain("Continuation (settlement): active");
  });

  it("notifies in UI mode instead of logging to stdout", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    const logged: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((text: unknown) => {
      logged.push(String(text));
    });
    try {
      await harness.command("df-status", true);
    } finally {
      logSpy.mockRestore();
    }
    expect(logged).toEqual([]);
    expect(harness.notified.length).toBeGreaterThan(0);
  });

  it("verifies without touching retry state", async () => {
    const dir = isolatedDir(
      [
        "profile: standard",
        "gate:",
        "  require_review: false",
        "commands:",
        '  test: "fail-stub"',
      ].join("\n"),
    );
    const harness = await mountSlice5(dir, "s-1");
    const first = (await harness.tool("dev_framework_verify")) as {
      content: Array<{ text?: string }>;
    };
    expect(first.content[0]?.text ?? "").toContain("DEV_FRAMEWORK_VERDICT: PASS");
    expect(getActiveState()?.blocks.size).toBe(0);
  });

  it("rejects invalid profiles and applies valid ones through the shared reload", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    const logged: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((text: unknown) => {
      logged.push(String(text));
    });
    try {
      await harness.command("df-profile enterprise");
    } finally {
      errorSpy.mockRestore();
    }
    expect(logged.join("\n")).toContain("Unknown profile");

    const tool = harness.tools.find((entry) => entry.name === "dev_framework_set_profile");
    expect(tool).toBeDefined();
    const result = (await harness.tool("dev_framework_set_profile", {
      profile: "strict",
    })) as { content: Array<{ text?: string }> };
    expect(result.content[0]?.text ?? "").toContain("strict");
    expect(readFileSync(join(dir, ".dev-framework.yml"), "utf8")).toContain("strict");
    expect(getActiveState()?.config.profile).toBe("strict");
  });

  it("manages the ignore hotlist with readable errors", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    const errors: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((text: unknown) => {
      errors.push(String(text));
    });
    try {
      expect(await harness.command("df-ignore -z")).toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }
    expect(errors.join("\n")).toContain("Unknown /df-ignore flag");

    const tool = harness.tools.find((entry) => entry.name === "dev_framework_ignore");
    expect(tool).toBeDefined();
    const bad = (await harness.tool("dev_framework_ignore", { patterns: "nope" })) as {
      content: Array<{ text?: string }>;
    };
    expect(bad.content[0]?.text ?? "").toContain("Invalid dev_framework_ignore input");

    const added = (await harness.tool("dev_framework_ignore", { patterns: ["scratch/**"] })) as {
      content: Array<{ text?: string }>;
    };
    expect(added.content[0]?.text ?? "").toContain("scratch/**");
    expect(getActiveState()?.sessionIgnores).toContain("scratch/**");

    const listed = (await harness.tool("dev_framework_ignore", { list: true })) as {
      content: Array<{ text?: string }>;
    };
    expect(listed.content[0]?.text ?? "").toContain("scratch/**");
  });

  it("stores ignores to the config and makes them effective", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    const stored = (await harness.tool("dev_framework_ignore", {
      patterns: ["scratch/**"],
      store: true,
    })) as { content: Array<{ text?: string }> };
    expect(stored.content[0]?.text ?? "").toContain("Stored permanently");
    expect(readFileSync(join(dir, ".dev-framework.yml"), "utf8")).toContain("scratch/**");
    expect(getActiveState()?.config.gate.ignore).toContain("scratch/**");
  });

  it("hands init and update briefs off via nextTurn, staying silent when clean", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    await harness.command("df-init");
    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]?.options?.deliverAs).toBe("nextTurn");
    expect(String(harness.sent[0]?.message.content ?? "")).not.toBe("");

    // Clean rerun: no handoff, quiet confirmation instead.
    const logged: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((text: unknown) => {
      logged.push(String(text));
    });
    try {
      await harness.command("df-init");
    } finally {
      logSpy.mockRestore();
    }
    expect(harness.sent).toHaveLength(1);
    expect(logged.join("\n")).toContain("already configured");
  });

  it("df-init-semgrep hands the precondition report off instead of staying quiet", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    await harness.command("df-init-semgrep");
    // No translator is loaded in this environment, so the install
    // guidance reaches the agent as a handoff rather than silence.
    expect(harness.sent).toHaveLength(1);
  });

  it("df-init-semgrep --refresh parses through and --bogus is rejected", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    await harness.command("df-init-semgrep --refresh");
    expect(harness.sent).toHaveLength(1);
    // Parse errors surface locally (no session handoff): capture console.
    const logged: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((text: unknown) => {
      logged.push(String(text));
    });
    try {
      await harness.command("df-init-semgrep --bogus");
    } finally {
      errSpy.mockRestore();
    }
    expect(harness.sent).toHaveLength(1);
    expect(logged.join("\n")).toContain("Unexpected /df-init-semgrep argument");
  });

  it("df-init-tsc hands the precondition report off instead of staying quiet", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    await harness.command("df-init-tsc");
    // No translator is loaded in this environment, so the install
    // guidance reaches the agent as a handoff rather than silence.
    expect(harness.sent).toHaveLength(1);
  });

  it("df-init-tsc --refresh parses through and --bogus is rejected", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    await harness.command("df-init-tsc --refresh");
    expect(harness.sent).toHaveLength(1);
    // Parse errors surface locally (no session handoff): capture console.
    const logged: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((text: unknown) => {
      logged.push(String(text));
    });
    try {
      await harness.command("df-init-tsc --bogus");
    } finally {
      errSpy.mockRestore();
    }
    expect(harness.sent).toHaveLength(1);
    expect(logged.join("\n")).toContain("Unexpected /df-init-tsc argument");
  });

  it("df-init-eslint hands the precondition report off instead of staying quiet", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    await harness.command("df-init-eslint");
    // No translator is loaded in this environment, so the install
    // guidance reaches the agent as a handoff rather than silence.
    expect(harness.sent).toHaveLength(1);
  });

  it("df-init-eslint --refresh parses through and --bogus is rejected", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    await harness.command("df-init-eslint --refresh");
    expect(harness.sent).toHaveLength(1);
    // Parse errors surface locally (no session handoff): capture console.
    const logged: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((text: unknown) => {
      logged.push(String(text));
    });
    try {
      await harness.command("df-init-eslint --bogus");
    } finally {
      errSpy.mockRestore();
    }
    expect(harness.sent).toHaveLength(1);
    expect(logged.join("\n")).toContain("Unexpected /df-init-eslint argument");
  });

  it("df-init-manual threads the declared quadruple into the flow deps", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    await harness.command(
      'df-init-manual --check "make check" --producer "make findings" --format odf-test-manual --scope sub',
    );
    expect(harness.sent).toHaveLength(1);
    const text = String(harness.sent[0]?.message.content ?? "");
    expect(text).toContain('"check":"make check"');
    expect(text).toContain('"producer":"make findings"');
    expect(text).toContain('"format":"odf-test-manual"');
    expect(text).toContain('"scope":"sub"');
  });

  it("hands the update report off on drift and stays silent when current", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    await harness.command("df-init");
    expect(harness.sent).toHaveLength(1);

    // Drift a deployed template: the next update hands the refresh list off.
    const deployed = join(dir, ".opencode", "agents", "code-reviewer.md");
    writeFileSync(deployed, `${readFileSync(deployed, "utf8")}\n<!-- drift -->\n`, "utf8");
    await harness.command("df-update");
    expect(harness.sent).toHaveLength(2);
    expect(harness.sent[1]?.options?.deliverAs).toBe("nextTurn");
    expect(String(harness.sent[1]?.message.content ?? "")).toContain("code-reviewer.md");
  });

  it("returns init and update reports as tool results without a session handoff", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    const before = harness.sent.length;
    const report = (await harness.tool("dev_framework_init", { wizard: false })) as {
      content: Array<{ text?: string }>;
    };
    expect(report.content[0]?.text ?? "").toContain("Installed opencode-dev-framework templates");
    expect(harness.sent.length).toBe(before);

    const drifted = (await harness.tool("dev_framework_update")) as {
      content: Array<{ text?: string }>;
    };
    // Fresh scaffold: nothing drifted yet.
    expect(drifted.content[0]?.text ?? "").toContain("templates current");
    expect(harness.sent.length).toBe(before);
  });

  it("reads the runtime snapshot without guessing", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    const logged: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((text: unknown) => {
      logged.push(String(text));
    });
    try {
      await harness.command("df-runtime");
    } finally {
      logSpy.mockRestore();
    }
    // The session_start stamp is fire-and-forget; poll for the write.
    let text = logged.join("\n");
    for (
      let i = 0;
      i < 50 && !text.includes("Settlement hook") && !text.includes("not reported yet");
      i++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      logged.length = 0;
      const retrySpy = vi.spyOn(console, "log").mockImplementation((entry: unknown) => {
        logged.push(String(entry));
      });
      try {
        await harness.command("df-runtime");
      } finally {
        retrySpy.mockRestore();
      }
      text = logged.join("\n");
    }
    expect(text).toMatch(/Settlement hook|not reported yet/);
  });

  it("denies every gate tool to child sessions with a redirect", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    const saved = process.env.ODF_PI_CHILD;
    process.env.ODF_PI_CHILD = "1";
    try {
      for (const tool of harness.tools) {
        const result = (await harness.tool(tool.name, {})) as {
          content: Array<{ text?: string }>;
        };
        expect(result.content[0]?.text ?? "", tool.name).toContain("report findings back as text");
      }
    } finally {
      if (saved === undefined) {
        delete process.env.ODF_PI_CHILD;
      } else {
        process.env.ODF_PI_CHILD = saved;
      }
    }
  });

  it("survives a host that drops the onUpdate argument", async () => {
    const dir = isolatedDir(
      [
        "profile: standard",
        "gate:",
        "  require_review: false",
        "commands:",
        '  test: "fail-stub"',
      ].join("\n"),
    );
    const harness = await mountSlice5(dir, "s-1");
    const tool = harness.tools.find((entry) => entry.name === "dev_framework_verify");
    expect(tool).toBeDefined();
    // Four-arg host call (toolCallId, params, signal, ctx): the context
    // is resolved by shape, not position.
    const result = (await tool?.execute("tool_test", {}, undefined, harness.ctx)) as {
      content: Array<{ text?: string }>;
    };
    expect(result.content[0]?.text ?? "").toContain("DEV_FRAMEWORK_VERDICT: PASS");
  });

  it("manual verify still runs commands when review is unmet (Plan 31 Proposal B)", async () => {
    const dir = isolatedDir(["profile: standard", "commands:", '  test: "fail-stub"'].join("\n"));
    const harness = await mountSlice5(dir, "s-1", { "fail-stub": { code: 1 } });
    trackFile("a.ts", dir);
    const result = (await harness.tool("dev_framework_verify")) as {
      content: Array<{ text?: string }>;
    };
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("DEV_FRAMEWORK_VERDICT: FAIL");
    // Manual verification is not review-first: the failing command ran.
    expect(harness.spawned.map((argv) => argv[0])).toContain("fail-stub");
  });

  it("reports a host-killed step by its code, never a guessed signal name", async () => {
    // Pi's host exec surfaces `128 + signum` in the exit code and no signal,
    // and `128 + n` is indistinguishable from a real exit code — so the step
    // reads `failed (exit 143)` instead of naming a signal it cannot know.
    const dir = isolatedDir(
      [
        "profile: standard",
        "gate:",
        "  require_review: false",
        "commands:",
        '  test: "kill-stub"',
      ].join("\n"),
    );
    const harness = await mountSlice5(dir, "s-1", { "kill-stub": { code: 143 } });
    trackFile("a.ts", dir);
    const result = (await harness.tool("dev_framework_verify")) as {
      content: Array<{ text?: string }>;
    };
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("failed (exit 143)");
    expect(text).not.toContain("killed by");
  });

  it("manual verify with an aborted host signal reports FAIL without running gate commands", async () => {
    const dir = isolatedDir(["profile: standard", "commands:", '  test: "fail-stub"'].join("\n"));
    const harness = await mountSlice5(dir, "s-1", { "fail-stub": { code: 1 } });
    const tool = harness.tools.find((entry) => entry.name === "dev_framework_verify");
    expect(tool).toBeDefined();
    const controller = new AbortController();
    controller.abort();
    const result = (await tool?.execute("tool_test", {}, controller.signal, harness.ctx)) as {
      content: Array<{ text?: string }>;
    };
    const text = result.content[0]?.text ?? "";
    expect(text.startsWith("DEV_FRAMEWORK_VERDICT: FAIL")).toBe(true);
    // Pre-aborted: the stubbed command never spawned (git probes filtered).
    expect(harness.spawned.map((argv) => argv[0]).filter((name) => name !== "git")).toEqual([]);
  });

  it("stays off the terminal in UI mode when notify throws", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice5(dir, "s-1");
    const entry = harness.commands.find((command) => command.name === "df-status");
    expect(entry).toBeDefined();
    const logged: string[] = [];
    const errors: string[] = [];
    const warned: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((text: unknown) => {
      logged.push(String(text));
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation((text: unknown) => {
      errors.push(String(text));
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((text: unknown) => {
      warned.push(String(text));
    });
    try {
      await entry?.handler("", {
        ...harness.ctx,
        hasUI: true,
        ui: {
          notify: () => {
            throw new Error("toast down");
          },
        },
      });
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
    // UI mode is notify-or-nothing: the TUI owns the terminal, so even the
    // old stderr fallback must stay silent (it painted over the input area).
    expect(logged).toEqual([]);
    expect(errors).toEqual([]);
    expect(warned).toEqual([]);
  });

  it("resolves relative tool directories under the calling session", async () => {
    const dir = isolatedDir("profile: standard\n");
    mkdirSync(join(dir, "sub"));
    writeConfig(join(dir, "sub"), "profile: strict\n");
    const harness = await mountSlice5(dir, "s-1");
    const result = (await harness.tool("dev_framework_status", { directory: "sub" })) as {
      content: Array<{ text?: string }>;
    };
    expect(result.content[0]?.text ?? "").toContain("Profile: strict");
  });
});

describe("pi adapter slice 6: specialist subprocess dispatch", () => {
  let extraDirs: string[];

  beforeEach(() => {
    clearConfigCache();
    extraDirs = [];
  });

  afterEach(() => {
    for (const dir of extraDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    extraDirs = [];
    clearConfigCache();
    setActiveState(null);
    vi.useRealTimers();
  });

  /** Isolated directory with its own config (avoids the per-dir config cache). */
  // The tmpdir snapshots below assume no other process creates
  // `odf-pi-child-*` entries mid-test — false under concurrent
  // runners (the mutation sandbox runs the suite in N processes
  // against one shared tmpdir). Scope TMPDIR to a private root for
  // the duration so the snapshots observe only this test.
  // os.tmpdir() reads the env dynamically; vitest runs files in
  // separate processes and tests within a file sequentially.
  async function withPrivateTmpDir<T>(fn: () => Promise<T>): Promise<T> {
    const root = mkdtempSync(join(tmpdir(), "odf-pi-tmp-"));
    const prev = process.env.TMPDIR;
    process.env.TMPDIR = root;
    try {
      return await fn();
    } finally {
      if (prev === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prev;
      rmSync(root, { recursive: true, force: true });
    }
  }

  function isolatedDir(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), "odf-pi-"));
    extraDirs.push(dir);
    writeConfig(dir, body);
    return dir;
  }

  function piJsonStdout(texts: string[]): string {
    return `${texts
      .map((text) =>
        JSON.stringify({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text }] },
        }),
      )
      .join("\n")}\n`;
  }

  // Slice-6 harness records full exec calls (command + args + options)
  // instead of the argv-only shape slices 1–5 use, because dispatch
  // assertions need the cwd/timeout/signal options, not just argv.
  interface SpawnRecord {
    command: string;
    args: string[];
    options?: { cwd?: string; timeout?: number; signal?: unknown };
  }

  interface Slice6Harness {
    handlers: PiHandlers;
    ctx: PiExtensionContext;
    spawned: SpawnRecord[];
    settle: (
      event: PiAgentBeforeSettleEvent,
    ) => Promise<PiAgentBeforeSettleResult | undefined> | PiAgentBeforeSettleResult | undefined;
  }

  function settleEvent(
    entries: PiBoundaryEntry[] = [],
    outcome: "completed" | "aborted" | "error" = "completed",
  ): PiAgentBeforeSettleEvent {
    return { type: "agent_before_settle", entries, continue: false, outcome };
  }

  function trackFile(name: string, dir: string): void {
    writeFileSync(join(dir, name), "content\n", "utf8");
    getActiveState()?.tracker.add(name, dir);
  }

  /** Registered tool definitions only (a fresh factory, no session needed). */
  function captureTools(): PiRecordedTool[] {
    const { pi, tools } = stubApi();
    piFactory(pi);
    return tools;
  }

  async function mountSlice6(
    dir: string,
    sessionId: string,
    opts: {
      model?: { provider: string; id: string };
      piResult?: { stdout?: string; stderr?: string; code?: number; killed?: boolean };
      piThrows?: unknown;
      signal?: AbortSignal;
      onPiSpawn?: () => void;
      gatePiSpawn?: () => Promise<void>;
      onCommand?: (command: string) => void;
    } = {},
  ): Promise<Slice6Harness> {
    const spawned: SpawnRecord[] = [];
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const base = stubCtx(dir, sessionId, notified);
    const ctx: PiExtensionContext = {
      ...base,
      ...(opts.model === undefined ? {} : { model: opts.model }),
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      exec: async (command, args, options) => {
        spawned.push({ command, args, options });
        if (args.includes("--mode")) {
          opts.onPiSpawn?.();
          // Rendezvous for overlap tests: hold the reviewer phase open
          // until the test releases it.
          await opts.gatePiSpawn?.();
          if (opts.piThrows !== undefined) {
            throw opts.piThrows;
          }
          const found = opts.piResult ?? {};
          return {
            stdout: found.stdout ?? piJsonStdout(["finding: consider X [blocking]"]),
            stderr: found.stderr ?? "",
            code: found.code ?? 0,
            killed: found.killed ?? false,
          };
        }
        opts.onCommand?.(command);
        return { stdout: "", stderr: "", code: 0, killed: false };
      },
    };
    await handlers.session_start?.(startEvent(), ctx);
    const settle = (event: PiAgentBeforeSettleEvent) => handlers.agent_before_settle?.(event, ctx);
    return { handlers, ctx, spawned, settle };
  }

  it("dispatches all three read-only specialists on a blocked gate", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
    });
    trackFile("a.ts", dir);
    const result = await harness.settle(settleEvent());
    const piCalls = harness.spawned.filter((call) => call.args.includes("--mode"));
    expect(piCalls).toHaveLength(3);
    for (const call of piCalls) {
      expect(call.args).toContain("--model");
      expect(call.args).toContain("kimi-coding/kimi-for-coding");
      expect(call.args).toContain("--tools");
      expect(call.args[call.args.indexOf("--tools") + 1]).toBe("read,grep,find,ls");
      expect(call.args).toContain("--session-id");
      const idIndex = call.args.indexOf("--session-id");
      const idPattern = new RegExp(
        `^${PI_CHILD_SESSION_PREFIX}(pattern-guardian|style-enforcer|code-reviewer)-`,
      );
      expect(String(call.args[idIndex + 1])).toMatch(idPattern);
      // Wall-clock budget travels with every spawn; the combined
      // settlement signal (plan 33 WP-13.2) is live, not pre-aborted.
      expect(call.options?.cwd).toBe(dir);
      expect(call.options?.timeout).toBe(120000);
      expect(call.options?.signal?.aborted).toBe(false);
      const task = String(call.args[call.args.length - 1] ?? "");
      expect(task.startsWith("Task: ")).toBe(true);
      expect(task.toLowerCase()).toContain("do not edit");
      expect(task).toContain("s-1");
      // Compact reviewer brief (plan 33 WP-12.2): the skeleton stays in
      // the lead-facing continuation, not in each child prompt.
      expect(task).not.toContain("Suggested review skeleton");
    }
    // One invocation resolved per dispatch (plan 33 WP-12.3 batch setup):
    // every reviewer child launches through the same resolved command.
    const commands = piCalls.map((call) => call.command);
    expect(new Set(commands).size).toBe(1);
    expect(result?.continue).toBe(true);
    const body = String(
      (result?.entries?.at(-1) as { content?: unknown } | undefined)?.content ?? "",
    );
    expect(body).toContain("- [pattern-guardian]");
    expect(body).toContain("- [style-enforcer]");
    expect(body).toContain("- [code-reviewer]");
    expect(body).toContain("finding: consider X");
    // The lead-facing continuation keeps the full message (skeleton and
    // all); only the reviewer prompts were compacted.
    expect(body).toContain("Suggested review skeleton");
  });

  it("falls back loudly without a session model", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice6(dir, "s-1");
    writeFileSync(join(dir, "a.ts"), "x\n", "utf8");
    getActiveState()?.tracker.add("a.ts", dir);
    const result = await harness.settle(settleEvent());
    expect(harness.spawned.filter((call) => call.args.includes("--mode"))).toHaveLength(0);
    expect(result?.continue).toBe(true);
    const body = String(
      (result?.entries?.at(-1) as { content?: unknown } | undefined)?.content ?? "",
    );
    expect(body).toContain("specialists unavailable (no session model)");
  });

  it("dispatches once per gate signature", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
    });
    writeFileSync(join(dir, "a.ts"), "x\n", "utf8");
    getActiveState()?.tracker.add("a.ts", dir);
    expect((await harness.settle(settleEvent()))?.continue).toBe(true);
    expect((await harness.settle(settleEvent()))?.continue).toBe(true);
    expect(harness.spawned.filter((call) => call.args.includes("--mode"))).toHaveLength(3);
  });

  it("re-dispatches after a pass clears the gate signature", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
    });
    writeFileSync(join(dir, "a.ts"), "x\n", "utf8");
    getActiveState()?.tracker.add("a.ts", dir);
    expect((await harness.settle(settleEvent()))?.continue).toBe(true);
    const piCalls = () => harness.spawned.filter((call) => call.args.includes("--mode"));
    expect(piCalls()).toHaveLength(3);
    // A fresh, substantive review artifact passes the gate and clears
    // the dispatch record (artifact newer than the tracked edit, and
    // naming the changed files it covers).
    mkdirSync(join(dir, ".dev-framework"), { recursive: true });
    writeFileSync(
      join(dir, ".dev-framework", "review.md"),
      "Review of the a.ts change: substantive findings, evidence, and resolutions documented here for the gated edit.\n".repeat(
        20,
      ),
      "utf8",
    );
    const later = new Date(Date.now() + 5000);
    utimesSync(join(dir, ".dev-framework", "review.md"), later, later);
    expect(await harness.settle(settleEvent())).toBeUndefined();
    // Re-breaking with the identical signature dispatches again instead
    // of reusing the consumed findings.
    rmSync(join(dir, ".dev-framework", "review.md"));
    getActiveState()?.tracker.add("a.ts", dir);
    expect((await harness.settle(settleEvent()))?.continue).toBe(true);
    expect(piCalls()).toHaveLength(6);
  });

  it("holds one settlement pipeline per session through specialist dispatch", async () => {
    const dir = isolatedDir("profile: standard\n");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
      gatePiSpawn: () => gate,
    });
    trackFile("a.ts", dir);
    const foreign = {
      type: "custom_message",
      customType: "other-extension",
      content: "foreign",
      display: true,
    } as never;
    const firstP = harness.settle(settleEvent([foreign]));
    // Wait until the first settlement reaches specialist dispatch, then
    // fire an overlapping settlement for the same session.
    for (
      let i = 0;
      i < 500 && harness.spawned.filter((call) => call.args.includes("--mode")).length < 1;
      i++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const second = await harness.settle(settleEvent());
    // The overlap exits without side effects: no inspection, no block
    // advance, no second fan-out, and no continuation lacking the first
    // dispatch's findings.
    expect(second).toBeUndefined();
    release();
    const first = await firstP;
    expect(first?.continue).toBe(true);
    const piCalls = harness.spawned.filter((call) => call.args.includes("--mode"));
    expect(piCalls).toHaveLength(3);
    expect(getActiveState()?.blocks.size).toBe(1);
    // Other extensions' entries survive, with exactly one ODF entry.
    const entries = (first?.entries ?? []) as Array<{ customType?: string }>;
    expect(entries.filter((entry) => entry.customType === "other-extension")).toHaveLength(1);
    expect(entries.filter((entry) => entry.customType === PI_COMPLETION_GATE_TYPE)).toHaveLength(1);
  });

  it("lets another session settle while one session's dispatch is held", async () => {
    const dir = isolatedDir("profile: standard\n");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const model = { provider: "kimi-coding", id: "kimi-for-coding" };
    const spawned: SpawnRecord[] = [];
    const execImpl = async (command: string, args: string[], options?: never) => {
      spawned.push({ command, args, options });
      if (args.includes("--mode")) {
        await gate;
      }
      return {
        stdout: `[{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"finding"}]}}]\n`,
        stderr: "",
        code: 0,
        killed: false,
      };
    };
    const ctxA = { ...stubCtx(dir, "s-1", notified), model, exec: execImpl };
    const ctxB = { ...stubCtx(dir, "s-2", notified), model, exec: execImpl };
    await handlers.session_start?.(startEvent(), ctxA);
    await handlers.session_start?.(startEvent(), ctxB);
    getActiveState()?.tracker.add("a.ts", dir);
    const settleA = (event: PiAgentBeforeSettleEvent) =>
      handlers.agent_before_settle?.(event, ctxA);
    const settleB = (event: PiAgentBeforeSettleEvent) =>
      handlers.agent_before_settle?.(event, ctxB);
    const firstP = settleA(settleEvent());
    for (
      let i = 0;
      i < 500 && spawned.filter((call) => call.args.includes("--mode")).length < 3;
      i++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Same-session overlap is still rejected while the other session runs
    // its own independent pipeline.
    const overlap = await settleA(settleEvent());
    expect(overlap).toBeUndefined();
    release();
    const [first, other] = await Promise.all([firstP, settleB(settleEvent())]);
    expect(first?.continue).toBe(true);
    expect(other?.continue).toBe(true);
    expect(spawned.filter((call) => call.args.includes("--mode"))).toHaveLength(6);
  });

  it("cleans the scratch dir on settled nonzero/unparseable failures (plan 33 WP-15)", async () => {
    await withPrivateTmpDir(async () => {
      const before = new Set(readdirSync(tmpdir()));
      const leaked = () =>
        readdirSync(tmpdir()).filter(
          (name) => name.startsWith("odf-pi-child-") && !before.has(name),
        );
      // Nonzero exit: the child reaped, so its disposable dir goes too.
      const failingDir = isolatedDir("profile: standard\n");
      const failing = await mountSlice6(failingDir, "s-1", {
        model: { provider: "kimi-coding", id: "kimi-for-coding" },
        piResult: { stdout: "", stderr: "boom", code: 1, killed: false },
      });
      trackFile("a.ts", failingDir);
      expect((await failing.settle(settleEvent()))?.continue).toBe(true);
      expect(leaked()).toEqual([]);
      // Unparseable output: settled (nothing to wait for), so clean too.
      const garbledDir = isolatedDir("profile: standard\n");
      const garbled = await mountSlice6(garbledDir, "s-1", {
        model: { provider: "kimi-coding", id: "kimi-for-coding" },
        piResult: { stdout: "not json\n", stderr: "", code: 0, killed: false },
      });
      trackFile("a.ts", garbledDir);
      expect((await garbled.settle(settleEvent()))?.continue).toBe(true);
      expect(leaked()).toEqual([]);
    });
  });

  it("keeps the scratch dir on killed runs (watchdog may outrun a live child)", async () => {
    await withPrivateTmpDir(async () => {
      const before = new Set(readdirSync(tmpdir()));
      const dir = isolatedDir("profile: standard\n");
      const harness = await mountSlice6(dir, "s-1", {
        model: { provider: "kimi-coding", id: "kimi-for-coding" },
        piResult: { stdout: "", stderr: "", code: 0, killed: true },
      });
      trackFile("a.ts", dir);
      await harness.settle(settleEvent());
      const leaked = readdirSync(tmpdir()).filter(
        (name) => name.startsWith("odf-pi-child-") && !before.has(name),
      );
      // Pinned constraint: a kill may be the watchdog firing while the
      // host-owned child is still alive — never remove a live child's dir.
      expect(leaked).toHaveLength(3);
      for (const name of leaked) {
        rmSync(join(tmpdir(), name), { recursive: true, force: true });
      }
    });
  });

  it("releases ownership when specialist dispatch fails, so the next block retries", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
      piThrows: new Error("spawn pi ENOENT"),
    });
    trackFile("a.ts", dir);
    // The failed dispatch degrades to an inline note, still continuing.
    expect((await harness.settle(settleEvent()))?.continue).toBe(true);
    const piCalls = () => harness.spawned.filter((call) => call.args.includes("--mode"));
    expect(piCalls()).toHaveLength(3);
    // Ownership was released and the failure pinned nothing: an identical
    // repeat block dispatches fresh instead of wedging or reusing silence.
    expect((await harness.settle(settleEvent()))?.continue).toBe(true);
    expect(piCalls()).toHaveLength(6);
  });

  it("re-dispatches when the same paths carry changed bytes", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
    });
    writeFileSync(join(dir, "a.ts"), "v1\n", "utf8");
    getActiveState()?.tracker.add("a.ts", dir);
    expect((await harness.settle(settleEvent()))?.continue).toBe(true);
    const piCalls = () => harness.spawned.filter((call) => call.args.includes("--mode"));
    expect(piCalls()).toHaveLength(3);
    // Same names, changed bytes: the stale findings must not be reused.
    writeFileSync(join(dir, "a.ts"), "v2\n", "utf8");
    getActiveState()?.tracker.add("a.ts", dir);
    expect((await harness.settle(settleEvent()))?.continue).toBe(true);
    expect(piCalls()).toHaveLength(6);
    // (Identical-bytes reuse is covered by "dispatches once per gate
    // signature": a third identical block here would stand down on the
    // no-progress budget, not on dispatch identity.)
  });

  it("an aborted dispatch records no reuse key (plan 33 review hardening)", async () => {
    const dir = isolatedDir("profile: standard\n");
    const controller = new AbortController();
    let markParked!: () => void;
    const parked = new Promise<void>((resolve) => {
      markParked = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstSpawn = true;
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
      signal: controller.signal,
      onPiSpawn: () => {
        if (firstSpawn) {
          firstSpawn = false;
          markParked();
        }
      },
      gatePiSpawn: () => gate,
    });
    trackFile("a.ts", dir);
    const pending = harness.settle(settleEvent());
    await parked;
    // Abort lands mid-dispatch while the children are parked: they still
    // resolve successfully, but their findings are discarded downstream —
    // so the round must pin no reuse key.
    controller.abort();
    release();
    await pending;
    const piCalls = () => harness.spawned.filter((call) => call.args.includes("--mode"));
    expect(piCalls()).toHaveLength(3);
    // Identical repeat on a live signal (same session, fresh ctx signal —
    // the aborted controller stays dead by design) dispatches fresh
    // reviewers instead of reusing the aborted round's discarded findings.
    const retry = await harness.handlers.agent_before_settle?.(settleEvent(), {
      ...harness.ctx,
      signal: new AbortController().signal,
    });
    expect(retry?.continue).toBe(true);
    expect(piCalls()).toHaveLength(6);
  });

  it("restores a prior reuse key when abort lands after reviewer collection", async () => {
    const dir = isolatedDir("profile: standard\n");
    const controller = new AbortController();
    let abortOnCollection = false;
    const spy = vi.spyOn(console, "warn").mockImplementation((text: unknown) => {
      if (abortOnCollection && String(text).includes("specialist reviews collected")) {
        controller.abort();
      }
    });
    try {
      const harness = await mountSlice6(dir, "s-1", {
        model: { provider: "kimi-coding", id: "kimi-for-coding" },
        signal: controller.signal,
      });
      const piCalls = () => harness.spawned.filter((call) => call.args.includes("--mode"));
      const resetPolicyBudget = async () => {
        // Isolate specialist identity from the core no-progress stand-down:
        // repeated review blocks intentionally share one reason and file set.
        await getActiveState()?.stuckSnapshots.clear("s-1");
        await getActiveState()?.blocks.clear("s-1");
      };
      const settleLive = () =>
        harness.handlers.agent_before_settle?.(settleEvent(), {
          ...harness.ctx,
          signal: new AbortController().signal,
        });
      writeFileSync(join(dir, "a.ts"), "v1\n", "utf8");
      getActiveState()?.tracker.add("a.ts", dir);
      expect((await harness.settle(settleEvent()))?.continue).toBe(true);
      expect(piCalls()).toHaveLength(3);
      await resetPolicyBudget();

      // A different signature earns a key, then aborts after collection.
      abortOnCollection = true;
      writeFileSync(join(dir, "a.ts"), "v2\n", "utf8");
      getActiveState()?.tracker.add("a.ts", dir);
      expect(await harness.settle(settleEvent())).toBeUndefined();
      expect(piCalls()).toHaveLength(6);
      abortOnCollection = false;
      await resetPolicyBudget();

      // Rolling back to the prior bytes must restore the prior non-null key:
      // a null key would respawn here instead of reusing the delivered round.
      writeFileSync(join(dir, "a.ts"), "v1\n", "utf8");
      getActiveState()?.tracker.add("a.ts", dir);
      expect((await settleLive())?.continue).toBe(true);
      expect(piCalls()).toHaveLength(6);
      await resetPolicyBudget();

      // The aborted v2 round itself pinned nothing, so v2 dispatches fresh.
      writeFileSync(join(dir, "a.ts"), "v2\n", "utf8");
      getActiveState()?.tracker.add("a.ts", dir);
      expect((await settleLive())?.continue).toBe(true);
      expect(piCalls()).toHaveLength(9);
    } finally {
      spy.mockRestore();
    }
  });

  it("dispatches every block for unknown sessions, never deduping degraded identity", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice6(dir, "unknown", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
    });
    trackFile("a.ts", dir);
    expect((await harness.settle(settleEvent()))?.continue).toBe(true);
    expect((await harness.settle(settleEvent()))?.continue).toBe(true);
    expect(harness.spawned.filter((call) => call.args.includes("--mode"))).toHaveLength(6);
  });

  it("re-dispatches when a reviewer brief override changes", async () => {
    const dir = isolatedDir("profile: standard\n");
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
    });
    trackFile("a.ts", dir);
    expect((await harness.settle(settleEvent()))?.continue).toBe(true);
    const piCalls = () => harness.spawned.filter((call) => call.args.includes("--mode"));
    expect(piCalls()).toHaveLength(3);
    // A project brief override edits the reviewer's instructions, so the
    // previous findings no longer describe this dispatch.
    mkdirSync(join(dir, ".dev-framework", "agents"), { recursive: true });
    writeFileSync(
      join(dir, ".dev-framework", "agents", "pattern-guardian.md"),
      "Project pattern brief: prefer early returns over nesting.\n",
      "utf8",
    );
    expect((await harness.settle(settleEvent()))?.continue).toBe(true);
    expect(piCalls()).toHaveLength(6);
  });

  it("emits content-free specialist-dispatch counters", async () => {
    const warned: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((text: unknown) => {
      warned.push(String(text));
    });
    try {
      const model = { provider: "kimi-coding", id: "kimi-for-coding" };
      // Reuse arm: identical bytes re-dispatch nothing.
      const dirA = isolatedDir("profile: standard\n");
      const reuseHarness = await mountSlice6(dirA, "s-1", { model });
      trackFile("a.ts", dirA);
      await reuseHarness.settle(settleEvent());
      await reuseHarness.settle(settleEvent());
      // Freshness arm: changed bytes supersede the previous key.
      const dirB = isolatedDir("profile: standard\n");
      const freshHarness = await mountSlice6(dirB, "s-1", { model });
      writeFileSync(join(dirB, "a.ts"), "v1\n", "utf8");
      getActiveState()?.tracker.add("a.ts", dirB);
      await freshHarness.settle(settleEvent());
      writeFileSync(join(dirB, "a.ts"), "v2\n", "utf8");
      getActiveState()?.tracker.add("a.ts", dirB);
      await freshHarness.settle(settleEvent());
    } finally {
      spy.mockRestore();
    }
    const events = warned
      .filter((line) => line.includes("specialist-dispatch "))
      .map((line) => JSON.parse(line.split("specialist-dispatch ")[1] ?? "null"));
    expect(events).toEqual([
      { sessionID: "s-1", decision: "launched", reason: "review", superseded: false },
      { sessionID: "s-1", decision: "reused", reason: "review", superseded: false },
      { sessionID: "s-1", decision: "launched", reason: "review", superseded: false },
      { sessionID: "s-1", decision: "launched", reason: "review", superseded: true },
    ]);
  });

  it("turns child failure, timeout, and spawn errors into loud inline notes", async () => {
    const cases: Array<{
      name: string;
      piResult?: { stdout?: string; stderr?: string; code?: number; killed?: boolean };
      piThrows?: unknown;
      expected: string;
    }> = [
      {
        name: "exit",
        piResult: { stdout: "", stderr: "model exploded", code: 1 },
        expected: "unavailable (exit 1",
      },
      { name: "timeout", piResult: { killed: true }, expected: "timed out or aborted" },
      {
        name: "spawn",
        piThrows: new Error("spawn pi ENOENT"),
        expected: "unavailable (spawn failed",
      },
      {
        name: "unparseable",
        piResult: { stdout: "not json\n", code: 0 },
        expected: "no parseable findings",
      },
    ];
    for (const item of cases) {
      const dir = isolatedDir("profile: standard\n");
      const harness = await mountSlice6(dir, "s-1", {
        model: { provider: "kimi-coding", id: "kimi-for-coding" },
        ...(item.piResult === undefined ? {} : { piResult: item.piResult }),
        ...(item.piThrows === undefined ? {} : { piThrows: item.piThrows }),
      });
      trackFile("a.ts", dir);
      const result = await harness.settle(settleEvent());
      expect(result?.continue, item.name).toBe(true);
      const body = String(
        (result?.entries?.at(-1) as { content?: unknown } | undefined)?.content ?? "",
      );
      expect(body, item.name).toContain(item.expected);
    }
  });

  it("extracts the last assistant text from JSON-mode output", () => {
    expect(extractPiAssistantText("not json\n")).toBeNull();
    expect(extractPiAssistantText("")).toBeNull();
    expect(
      extractPiAssistantText(
        `${JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "hi" }] } })}\n` +
          `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first" }] } })}\n` +
          `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "second" }] } })}\n`,
      ),
    ).toBe("second");
    // Backward scan (plan 33 WP-15): trailing non-JSON lines and an empty
    // trailing assistant message fall through to the last real finding.
    expect(
      extractPiAssistantText(
        `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "real" }] } })}\n` +
          "trailing garbage without structure\n" +
          `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "   " }] } })}\n` +
          "\n",
      ),
    ).toBe("real");
  });

  it("recognizes dispatched child sessions by id prefix", () => {
    expect(isPiChildSession(`${PI_CHILD_SESSION_PREFIX}pattern-guardian-abc`)).toBe(true);
    expect(isPiChildSession("s-1")).toBe(false);
    expect(isPiChildSession("")).toBe(false);
  });

  it("loads briefs from override, bundled package, then fallback", async () => {
    const dir = isolatedDir("profile: standard\n");
    mkdirSync(join(dir, ".dev-framework", "agents"), { recursive: true });
    writeFileSync(
      join(dir, ".dev-framework", "agents", "pattern-guardian.md"),
      "NEUTRAL\n",
      "utf8",
    );
    mkdirSync(join(dir, ".opencode", "agents"), { recursive: true });
    writeFileSync(join(dir, ".opencode", "agents", "pattern-guardian.md"), "OVERRIDE\n", "utf8");
    // Neutral override wins over the shipped OpenCode home.
    expect(await loadSpecialistBrief("pattern-guardian", dir)).toContain("NEUTRAL");
    expect(await loadSpecialistBrief("pattern-guardian", dir)).not.toContain("OVERRIDE");
    expect(await loadSpecialistBrief("style-enforcer", dir)).toContain("style-enforcer");
    expect(await loadSpecialistBrief("no-such-kind", dir)).toContain("read-only reviewer");
  });

  it("does not dispatch or continue when the run is already aborted", async () => {
    const dir = isolatedDir("profile: standard\n");
    const controller = new AbortController();
    controller.abort();
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
      signal: controller.signal,
    });
    trackFile("a.ts", dir);
    const result = await harness.settle(settleEvent());
    expect(result).toBeUndefined();
    expect(harness.spawned.filter((call) => call.args.includes("--mode"))).toEqual([]);
  });

  it("caps folded findings at the truncation budget", async () => {
    const dir = isolatedDir("profile: standard\n");
    const long = "x".repeat(5000);
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
      piResult: { stdout: piJsonStdout([long]), code: 0 },
    });
    trackFile("a.ts", dir);
    const result = await harness.settle(settleEvent());
    const body = String(
      (result as { entries?: Array<{ content?: unknown }> } | undefined)?.entries?.[0]?.content ??
        "",
    );
    // Every child finding is capped individually; the marker proves it.
    expect(body).toContain("(truncated)");
    // Folded specialist lines only: the review-block prefill skeleton also
    // uses `- [ ]` tripwire boxes, which must not count as findings.
    const folded = body
      .split("- [")
      .slice(1)
      .filter((line) => /^(pattern-guardian|style-enforcer|code-reviewer)] /.test(line));
    expect(folded).toHaveLength(3);
    for (const line of folded) {
      // Join separators are not finding content: compare the exact capped text.
      const text = line.slice(line.indexOf("] ") + 2).trimEnd();
      expect(text).toBe(`${"x".repeat(2000 - "… (truncated)".length)}… (truncated)`);
    }
    // The review-block prefill rides the same continuation body.
    expect(body).toContain("Suggested review skeleton");
    expect(body).toContain("`a.ts`");
  });

  it("prefers the neutral brief override over the shipped home", async () => {
    const dir = isolatedDir("profile: standard\n");
    mkdirSync(join(dir, ".dev-framework", "agents"), { recursive: true });
    writeFileSync(
      join(dir, ".dev-framework", "agents", "pattern-guardian.md"),
      "NEUTRAL\n",
      "utf8",
    );
    mkdirSync(join(dir, ".opencode", "agents"), { recursive: true });
    writeFileSync(join(dir, ".opencode", "agents", "pattern-guardian.md"), "OVERRIDE\n", "utf8");
    expect(await loadSpecialistBrief("pattern-guardian", dir)).toContain("NEUTRAL");
  });

  it("passes the abort signal through to reviewer children", async () => {
    const dir = isolatedDir("profile: standard\n");
    const controller = new AbortController();
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
      signal: controller.signal,
      onPiSpawn: () => controller.abort(),
    });
    trackFile("a.ts", dir);
    await harness.settle(settleEvent());
    const piCalls = harness.spawned.filter((call) => call.args.includes("--mode"));
    expect(piCalls).toHaveLength(3);
    // The combined settlement signal tracks the event signal: aborting
    // the event aborts every reviewer child launch (plan 33 WP-13.2).
    for (const call of piCalls) {
      expect(call.options?.signal?.aborted).toBe(true);
    }
  });

  it("shutdown aborts parked reviewers and drops the continuation (plan 33 WP-13)", async () => {
    const dir = isolatedDir("profile: standard\n");
    let markParked!: () => void;
    const parked = new Promise<void>((resolve) => {
      markParked = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
      gatePiSpawn: async () => {
        markParked();
        await gate;
      },
    });
    trackFile("a.ts", dir);
    const pending = harness.settle(settleEvent());
    await parked;
    await harness.handlers.session_shutdown?.(
      { type: "session_shutdown", reason: "quit" },
      harness.ctx,
    );
    release();
    expect(await pending).toBeUndefined();
    // Shutdown propagated through the scope into the combined signal:
    // every parked reviewer launch observes the abort (plan 33 WP-13.2).
    const piCalls = harness.spawned.filter((call) => call.args.includes("--mode"));
    expect(piCalls).toHaveLength(3);
    for (const call of piCalls) {
      expect(call.options?.signal?.aborted).toBe(true);
    }
  });

  it("replacement aborts the previous scope's parked reviewers (plan 33 WP-13)", async () => {
    const dir = isolatedDir("profile: standard\n");
    let markParked!: () => void;
    const parked = new Promise<void>((resolve) => {
      markParked = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
      gatePiSpawn: async () => {
        markParked();
        await gate;
      },
    });
    trackFile("a.ts", dir);
    const pending = harness.settle(settleEvent());
    await parked;
    // Same session starts again (resume): the previous scope's in-flight
    // work dies before the replacement scope is installed.
    await harness.handlers.session_start?.(startEvent("resume"), harness.ctx);
    release();
    expect(await pending).toBeUndefined();
    const piCalls = harness.spawned.filter((call) => call.args.includes("--mode"));
    expect(piCalls).toHaveLength(3);
    for (const call of piCalls) {
      expect(call.options?.signal?.aborted).toBe(true);
    }
  });

  it("drops the continuation when an abort lands during specialist dispatch", async () => {
    const dir = isolatedDir("profile: standard\n");
    const controller = new AbortController();
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
      signal: controller.signal,
      onPiSpawn: () => controller.abort(),
    });
    trackFile("a.ts", dir);
    expect(await harness.settle(settleEvent())).toBeUndefined();
    expect(harness.spawned.filter((call) => call.args.includes("--mode"))).toHaveLength(3);
  });

  it("drops the continuation when an abort lands during gate evaluation", async () => {
    const dir = isolatedDir("profile: standard\n");
    const controller = new AbortController();
    const commands: string[] = [];
    const harness = await mountSlice6(dir, "s-1", {
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
      signal: controller.signal,
      onCommand: (command) => {
        commands.push(command);
        controller.abort();
      },
    });
    trackFile("a.ts", dir);
    expect(await harness.settle(settleEvent())).toBeUndefined();
    expect(commands.length).toBeGreaterThan(0);
    expect(harness.spawned.filter((call) => call.args.includes("--mode"))).toEqual([]);
  });

  it("does not dispatch on gate failures (review blocks only)", async () => {
    const dir = isolatedDir(
      [
        "profile: standard",
        "gate:",
        "  require_review: false",
        "commands:",
        '  test: "fail-stub"',
      ].join("\n"),
    );
    const spawned: string[][] = [];
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctx = stubCtx(dir, "s-1", notified, false, async (command, args) => {
      spawned.push([command, ...args]);
      if (command === "fail-stub") {
        return { stdout: "boom", stderr: "", code: 1, killed: false };
      }
      return { stdout: "", stderr: "", code: 0, killed: false };
    });
    await handlers.session_start?.(startEvent(), ctx);
    writeFileSync(join(dir, "a.ts"), "x\n", "utf8");
    getActiveState()?.tracker.add("a.ts", dir);
    const result = await handlers.agent_before_settle?.(
      { type: "agent_before_settle", entries: [], continue: false, outcome: "completed" },
      { ...ctx, model: { provider: "kimi-coding", id: "kimi-for-coding" } },
    );
    // Still blocked (gate failed), but with the gate message only — no
    // specialist section, no subprocess spawned.
    expect(result?.continue).toBe(true);
    const body = String(
      (result as { entries?: Array<{ content?: unknown }> } | undefined)?.entries?.[0]?.content ??
        "",
    );
    expect(body).toContain("checks are failing");
    expect(body).not.toContain("Specialist review");
    expect(spawned.filter((argv) => argv[0] === "pi" || argv.includes("--mode"))).toHaveLength(0);
  });

  it("skips the gate for reviewer sessions identified by id or marker file", async () => {
    const dir = isolatedDir("profile: standard\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const spawned: string[][] = [];
    const baseExec = async (command: string, args: string[]) => {
      spawned.push([command, ...args]);
      return { stdout: "", stderr: "", code: 0, killed: false };
    };
    // Session-id prefix alone skips without spawning anything.
    const childCtx: PiExtensionContext = {
      ...stubCtx(dir, `${PI_CHILD_SESSION_PREFIX}code-reviewer-x1`, notified),
      model: { provider: "kimi-coding", id: "kimi-for-coding" },
      exec: baseExec,
    };
    await handlers.session_start?.(startEvent(), childCtx);
    trackFile("a.ts", dir);
    const skipped = await handlers.agent_before_settle?.(
      { type: "agent_before_settle", entries: [], continue: false, outcome: "completed" },
      childCtx,
    );
    expect(skipped).toBeUndefined();
    expect(spawned.filter((argv) => argv.includes("--mode"))).toHaveLength(0);

    // Marker file alone (session id mangled by the host, session dir
    // intact) also denies child tool use via the same identity check.
    const markerDir = mkdtempSync(join(tmpdir(), "odf-marker-"));
    try {
      writeFileSync(
        join(markerDir, "odf-reviewer-child.json"),
        JSON.stringify({ version: 1, parentSession: "s-9", kind: "style-enforcer", depth: 1 }),
        "utf8",
      );
      const tools = captureTools();
      const status = tools.find((tool) => tool.name === "dev_framework_status");
      expect(status).toBeDefined();
      const markerCtx: PiExtensionContext = {
        ...stubCtx(dir, "s-plain", notified),
        sessionManager: {
          getSessionId: () => "s-plain",
          getSessionDir: () => markerDir,
        },
        exec: baseExec,
      };
      const denial = (await status?.execute("t0", {}, undefined, undefined, markerCtx)) as {
        content: Array<{ text?: unknown }>;
        isError?: unknown;
      };
      expect(String(denial.content[0]?.text ?? "")).toContain("report findings back as text");
    } finally {
      rmSync(markerDir, { recursive: true, force: true });
    }
  });
});

describe("pi adapter: exec transport (Pi 1.7 layout)", () => {
  let extraDirs: string[];

  beforeEach(() => {
    clearConfigCache();
    extraDirs = [];
  });

  afterEach(() => {
    for (const dir of extraDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    extraDirs = [];
    clearConfigCache();
    setActiveState(null);
  });

  function piCtxWithoutExec(
    dir: string,
    sessionId: string,
    notified: Notified[],
  ): PiExtensionContext {
    const { exec: _dropped, ...rest } = stubCtx(dir, sessionId, notified);
    void _dropped;
    return rest;
  }

  it("runs gate commands through pi.exec when ctx.exec is absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "odf-pi-"));
    extraDirs.push(dir);
    writeConfig(
      dir,
      [
        "profile: standard",
        "gate:",
        "  require_review: false",
        "commands:",
        '  test: "pass-stub"',
      ].join("\n"),
    );
    writeFileSync(join(dir, "a.ts"), "x\n", "utf8");
    const { pi, handlers, notified, piCalls } = stubApi({
      piExec: async () => ({ stdout: "ok", stderr: "", code: 0, killed: false }),
    });
    piFactory(pi);
    const ctx = piCtxWithoutExec(dir, "s-exec", notified);
    await handlers.session_start?.(startEvent(), ctx);
    getActiveState()?.tracker.add("a.ts", dir);
    const result = await handlers.agent_before_settle?.(
      { type: "agent_before_settle", entries: [], continue: false, outcome: "completed" },
      ctx,
    );
    expect(result).toBeUndefined();
    // Empty stdout would also pass; the point is the command really ran
    // through pi.exec instead of failing closed with exit 127.
    expect(piCalls.map((call) => call.command)).toContain("pass-stub");
  });

  it("uses the stubbed core fallback when neither host exec exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "odf-pi-"));
    extraDirs.push(dir);
    writeConfig(
      dir,
      [
        "profile: standard",
        "gate:",
        "  require_review: false",
        "commands:",
        '  test: "fallback-stub"',
      ].join("\n"),
    );
    writeFileSync(join(dir, "a.ts"), "x\n", "utf8");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctx = piCtxWithoutExec(dir, "s-fallback", notified);
    expect("exec" in ctx).toBe(false);
    await handlers.session_start?.(startEvent(), ctx);
    getActiveState()?.tracker.add("a.ts", dir);
    // Old code returned exit 127 here (blocked). The mocked core fallback
    // proves delegation and result mapping without spawning a process.
    const result = await handlers.agent_before_settle?.(
      { type: "agent_before_settle", entries: [], continue: false, outcome: "completed" },
      ctx,
    );
    expect(result).toBeUndefined();
    expect(coreFallbackCalls).toContainEqual(["fallback-stub"]);
  });

  it("resolves tool context by shape, not position", async () => {
    const dir = mkdtempSync(join(tmpdir(), "odf-pi-"));
    extraDirs.push(dir);
    writeConfig(dir, "profile: standard\n");
    const { pi, handlers, notified, tools } = stubApi();
    piFactory(pi);
    const ctx = stubCtx(dir, "s-shape", notified);
    await handlers.session_start?.(startEvent(), ctx);
    const verify = tools.find((tool) => tool.name === "dev_framework_verify");
    expect(verify).toBeDefined();
    // Four-arg host call (no onUpdate slot): the context is found by
    // shape, not position.
    const ctxLike = { ...ctx };
    delete (ctxLike as { exec?: unknown }).exec;
    const result = (await verify?.execute("t0", {}, undefined, ctxLike)) as {
      content: Array<{ text?: string }>;
    };
    expect(result.content[0]?.text ?? "").toContain("DEV_FRAMEWORK_VERDICT");
  });
});

describe("pi session isolation and ownership", () => {
  let extraDirs: string[];

  beforeEach(() => {
    clearConfigCache();
    extraDirs = [];
  });

  afterEach(() => {
    for (const dir of extraDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    extraDirs = [];
    clearConfigCache();
    setActiveState(null);
  });

  function newDir(config: string): string {
    const dir = mkdtempSync(join(tmpdir(), "odf-pi-iso-"));
    extraDirs.push(dir);
    writeConfig(dir, config);
    return dir;
  }

  function settleEvent(): PiAgentBeforeSettleEvent {
    return { type: "agent_before_settle", entries: [], continue: false, outcome: "completed" };
  }

  it("keeps tracker and executor ownership per session", async () => {
    const dir = newDir(
      'profile: standard\ncommands:\n  typecheck: "true"\n  test: "true"\ngate:\n  require_review: false\n',
    );
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const spawnedA: string[][] = [];
    const spawnedB: string[][] = [];
    const execA = async (command: string, args: string[]) => {
      spawnedA.push([command, ...args]);
      return { stdout: "", stderr: "", code: 0, killed: false };
    };
    const execB = async (command: string, args: string[]) => {
      spawnedB.push([command, ...args]);
      return { stdout: "", stderr: "", code: 0, killed: false };
    };
    const ctxA = { ...stubCtx(dir, "s-A", notified), exec: execA };
    const ctxB = { ...stubCtx(dir, "s-B", notified), exec: execB };
    await handlers.session_start?.(startEvent(), ctxA);
    await handlers.session_start?.(startEvent(), ctxB);
    writeFileSync(join(dir, "b.js"), "x\n", "utf8");
    // B edits; A has no edits of its own.
    getActiveState()?.tracker.add("b.js", dir);
    const event = settleEvent();
    const first = await handlers.agent_before_settle?.(event, ctxA);
    spawnedA.length = 0;
    spawnedB.length = 0;
    const second = await handlers.agent_before_settle?.(event, ctxB);
    expect(first).toBeUndefined();
    expect(second).toBeUndefined();
    expect(spawnedA).toEqual([]);
    expect(spawnedB.some((argv) => argv[0] === "true")).toBe(true);
  });

  it("does not replay one session's cached pass into another", async () => {
    const dir = newDir(
      'profile: standard\ncommands:\n  typecheck: "true"\n  test: "true"\ngate:\n  require_review: false\n',
    );
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const spawnedA: string[][] = [];
    const spawnedB: string[][] = [];
    const ctxA = {
      ...stubCtx(dir, "s-A", notified),
      exec: async (command: string, args: string[]) => {
        spawnedA.push([command, ...args]);
        return { stdout: "", stderr: "", code: 0, killed: false };
      },
    };
    const ctxB = {
      ...stubCtx(dir, "s-B", notified),
      exec: async (command: string, args: string[]) => {
        spawnedB.push([command, ...args]);
        return { stdout: "", stderr: "", code: 0, killed: false };
      },
    };
    await handlers.session_start?.(startEvent(), ctxA);
    writeFileSync(join(dir, "a.js"), "x\n", "utf8");
    getActiveState()?.tracker.add("a.js", dir);
    await handlers.agent_before_settle?.(settleEvent(), ctxA);
    await handlers.session_start?.(startEvent(), ctxB);
    spawnedA.length = 0;
    spawnedB.length = 0;
    getActiveState()?.tracker.add("a.js", dir);
    const result = await handlers.agent_before_settle?.(settleEvent(), ctxB);
    expect(result).toBeUndefined();
    expect(spawnedB.some((argv) => argv[0] === "true")).toBe(true);
  });

  it("keeps host-bound logging with the session that owns the event", async () => {
    const dir = newDir(
      'profile: standard\ncommands:\n  typecheck: "true"\n  test: "false"\ngate:\n  require_review: false\n',
    );
    const { pi, handlers } = stubApi();
    piFactory(pi);
    const notifiedA: Notified[] = [];
    const notifiedB: Notified[] = [];
    const ctxA = {
      ...stubCtx(dir, "s-A", notifiedA, true),
      exec: async () => ({ stdout: "", stderr: "", code: 1, killed: false }),
    };
    const ctxB = { ...stubCtx(dir, "s-B", notifiedB, true) };
    await handlers.session_start?.(startEvent(), ctxA);
    writeFileSync(join(dir, "a.js"), "x\n", "utf8");
    getActiveState()?.tracker.add("a.js", dir);
    await handlers.session_start?.(startEvent(), ctxB);
    await handlers.agent_before_settle?.(settleEvent(), ctxA);
    expect(notifiedA.some((entry) => entry.type === "error")).toBe(true);
    expect(notifiedB).toEqual([]);
  });

  it("clears active state only for the session actually shutting down", async () => {
    const dir = newDir("profile: standard\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctxA = stubCtx(dir, "s-A", notified);
    const ctxB = stubCtx(dir, "s-B", notified);
    await handlers.session_start?.(startEvent(), ctxA);
    await handlers.session_start?.(startEvent(), ctxB);
    await handlers.tool_call?.(
      {
        type: "tool_call",
        toolCallId: "read-a",
        toolName: "read",
        input: { path: "README.md" },
      },
      ctxA,
    );
    const activeA = getActiveState();
    await handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, ctxB);
    expect(getActiveState()).toBe(activeA);
    await handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, ctxA);
    expect(getActiveState()).toBeNull();
  });

  it("does not clear another factory's active state on shutdown or failed mount", async () => {
    const dir = newDir("profile: standard\n");
    const first = stubApi();
    const second = stubApi();
    piFactory(first.pi);
    piFactory(second.pi);
    const ctxA = stubCtx(dir, "s-A", first.notified);
    const ctxB = stubCtx(dir, "s-B", second.notified);
    await first.handlers.session_start?.(startEvent(), ctxA);
    await second.handlers.session_start?.(startEvent(), ctxB);
    const activeB = getActiveState();
    await first.handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, ctxA);
    expect(getActiveState()).toBe(activeB);
    await first.handlers.session_start?.(startEvent(), stubCtx("", "s-invalid", first.notified));
    expect(getActiveState()).toBe(activeB);
    await second.handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, ctxB);
    expect(getActiveState()).toBeNull();
  });

  it("drops a stale settlement instead of capturing a same-ID replacement", async () => {
    const dir = newDir(
      'profile: standard\ncommands:\n  test: "hold-stub"\ngate:\n  require_review: false\n',
    );
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let releaseGate!: (result: {
      stdout: string;
      stderr: string;
      code: number;
      killed: boolean;
    }) => void;
    const gate = new Promise<{ stdout: string; stderr: string; code: number; killed: boolean }>(
      (resolve) => {
        releaseGate = resolve;
      },
    );
    const oldCtx = {
      ...stubCtx(dir, "s-same", notified),
      exec: async (command: string) => {
        if (command === "hold-stub") {
          markStarted();
          return gate;
        }
        return { stdout: "", stderr: "", code: 0, killed: false };
      },
    };
    await handlers.session_start?.(startEvent(), oldCtx);
    writeFileSync(join(dir, "a.ts"), "x\n", "utf8");
    getActiveState()?.tracker.add("a.ts", dir);
    const pending = handlers.agent_before_settle?.(settleEvent(), oldCtx);
    await started;
    await handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, oldCtx);
    const replacement = stubCtx(dir, "s-same", notified);
    await handlers.session_start?.(startEvent("new"), replacement);
    const replacementState = getActiveState();
    replacementState?.blockCounts.set("s-same", 2);
    await replacementState?.stuckSnapshots.record("s-same", {
      signature: "replacement-proof",
      files: ["new.ts"],
      repeats: 1,
    });
    releaseGate({ stdout: "", stderr: "old gate failed", code: 1, killed: false });
    const result = await pending;
    expect(result).toBeUndefined();
    expect(getActiveState()).toBe(replacementState);
    expect(replacementState?.blockCounts.get("s-same")).toBe(2);
    expect(await replacementState?.stuckSnapshots.get("s-same")).toEqual({
      signature: "replacement-proof",
      files: ["new.ts"],
      repeats: 1,
    });
  });

  it("does not adopt a replacement session during the initial config reload", async () => {
    const dir = newDir(
      'profile: standard\ncommands:\n  test: "fail-stub"\ngate:\n  require_review: false\n',
    );
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const oldCtx = stubCtx(dir, "s-same", notified);
    await handlers.session_start?.(startEvent(), oldCtx);
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let releaseReload!: () => void;
    const reload = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });
    vi.mocked(reloadConfigIfChanged).mockImplementationOnce(async () => {
      markEntered();
      await reload;
    });
    const pending = handlers.agent_before_settle?.(settleEvent(), oldCtx);
    await entered;
    await handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, oldCtx);
    const replacementCalls: string[] = [];
    const replacement = {
      ...stubCtx(dir, "s-same", notified),
      exec: async (command: string) => {
        replacementCalls.push(command);
        return { stdout: "", stderr: "", code: 1, killed: false };
      },
    };
    await handlers.session_start?.(startEvent("new"), replacement);
    writeFileSync(join(dir, "new.ts"), "x\n", "utf8");
    getActiveState()?.tracker.add("new.ts", dir);
    const replacementState = getActiveState();
    releaseReload();
    expect(await pending).toBeUndefined();
    expect(replacementCalls).not.toContain("fail-stub");
    expect(getActiveState()).toBe(replacementState);
  });

  it("does not sync a pending tool reload across a project replacement", async () => {
    const dirA = newDir("profile: standard\n");
    const dirB = newDir("profile: strict\n");
    const { pi, handlers, tools, notified } = stubApi();
    piFactory(pi);
    const ctxA = stubCtx(dirA, "s-A", notified);
    const ctxB = stubCtx(dirB, "s-B", notified);
    await handlers.session_start?.(startEvent(), ctxA);
    const holderA = getActiveState();
    expect(holderA).not.toBeNull();
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let releaseReload!: () => void;
    const reload = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });
    vi.mocked(reloadConfigIfChanged).mockImplementationOnce(async () => {
      markEntered();
      await reload;
    });
    const verify = tools.find((tool) => tool.name === "dev_framework_verify");
    const pending = verify?.execute("t0", {}, undefined, undefined, ctxA);
    await entered;
    await handlers.session_start?.(startEvent(), ctxB);
    releaseReload();
    await pending;
    expect(holderA?.directory).toBe(dirA);
    expect(holderA?.config.profile).toBe("standard");
    expect(getActiveState()?.directory).toBe(dirB);
  });

  it("invalidates an older in-flight reload on session start", async () => {
    const dir = newDir("profile: standard\n");
    const { pi, handlers, tools, notified } = stubApi();
    piFactory(pi);
    const oldCtx = stubCtx(dir, "s-old", notified);
    await handlers.session_start?.(startEvent(), oldCtx);
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let releaseConstitution!: (value: { constitution: string; source: "custom" }) => void;
    const constitution = new Promise<{ constitution: string; source: "custom" }>((resolve) => {
      releaseConstitution = resolve;
    });
    vi.mocked(loadConstitution).mockImplementationOnce(async () => {
      markEntered();
      return constitution;
    });
    writeConfig(dir, "profile: advisory\n");
    const verify = tools.find((tool) => tool.name === "dev_framework_verify");
    const pending = verify?.execute("t0", {}, undefined, undefined, oldCtx);
    await entered;
    writeConfig(dir, "profile: strict\n");
    const replacement = stubCtx(dir, "s-new", notified);
    await handlers.session_start?.(startEvent("new"), replacement);
    releaseConstitution({ constitution: "stale", source: "custom" });
    await pending;
    await handlers.tool_call?.(
      {
        type: "tool_call",
        toolCallId: "sync-new",
        toolName: "read",
        input: { path: "README.md" },
      },
      replacement,
    );
    expect(getActiveState()?.config.profile).toBe("strict");
    expect(getActiveState()?.constitution).toBeNull();
  });

  it("drops stale prompt injection instead of marking a replacement scope", async () => {
    const dir = newDir("profile: standard\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const oldCtx = stubCtx(dir, "s-same", notified);
    await handlers.session_start?.(startEvent(), oldCtx);
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let releaseConstitution!: (value: { constitution: string; source: "custom" }) => void;
    const constitution = new Promise<{ constitution: string; source: "custom" }>((resolve) => {
      releaseConstitution = resolve;
    });
    vi.mocked(loadConstitution).mockImplementationOnce(async () => {
      markEntered();
      return constitution;
    });
    const oldEvent = agentEvent();
    const pending = handlers.before_agent_start?.(oldEvent, oldCtx);
    await entered;
    await handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, oldCtx);
    writeConfig(dir, "profile: strict\n");
    const replacement = stubCtx(dir, "s-same", notified);
    await handlers.session_start?.(startEvent("new"), replacement);
    releaseConstitution({ constitution: "STALE-REPLACEMENT-PROBE", source: "custom" });
    await pending;
    const currentEvent = agentEvent();
    await handlers.before_agent_start?.(currentEvent, replacement);
    const injected = currentEvent.systemPromptOptions.sections[PI_CONSTITUTION_SECTION] ?? "";
    expect(injected).not.toBe("");
    expect(injected).not.toContain("STALE-REPLACEMENT-PROBE");
    expect(currentEvent.systemPromptOptions.sections[PI_ROSTER_SECTION] ?? "").not.toBe("");
  });

  it("keeps degraded-identity tracking persistent and separate from known sessions", async () => {
    const dir = newDir(
      'profile: standard\ncommands:\n  test: "fail-stub"\ngate:\n  require_review: false\n',
    );
    const { pi, handlers, commands, notified } = stubApi();
    piFactory(pi);
    const unknownCalls: string[] = [];
    const knownCalls: string[] = [];
    const unknown = {
      ...stubCtx(dir, "s-placeholder", notified),
      sessionManager: { getSessionId: () => "unknown" },
      exec: async (command: string) => {
        unknownCalls.push(command);
        return { stdout: "", stderr: "", code: 1, killed: false };
      },
    };
    const known = {
      ...stubCtx(dir, "s-known", notified),
      exec: async (command: string) => {
        knownCalls.push(command);
        return { stdout: "", stderr: "", code: 0, killed: false };
      },
    };
    await handlers.session_start?.(startEvent(), unknown);
    await handlers.session_start?.(startEvent(), known);
    writeFileSync(join(dir, "unknown.ts"), "x\n", "utf8");
    await handlers.tool_result?.(
      {
        type: "tool_result",
        toolCallId: "write-unknown",
        toolName: "write",
        input: { path: "unknown.ts" },
        content: [],
        isError: false,
      },
      unknown,
    );
    const verify = commands.find((command) => command.name === "df-verify");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await verify?.handler("", known);
      await verify?.handler("", unknown);
    } finally {
      logSpy.mockRestore();
    }
    expect(knownCalls).not.toContain("fail-stub");
    expect(unknownCalls).toContain("fail-stub");
  });

  it("refreshes config before a new session takes its enforceable baseline", async () => {
    const dir = newDir("profile: standard\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    await handlers.session_start?.(startEvent(), stubCtx(dir, "s-A", notified));
    writeConfig(dir, "profile: off\n");
    await handlers.session_start?.(startEvent("resume"), stubCtx(dir, "s-B", notified));
    expect(getActiveState()?.config.profile).toBe("off");
    expect(getActiveState()?.initialEnforceable.profile).toBe("off");
    writeConfig(dir, "{ unbalanced: [\n");
    const ctxC = stubCtx(dir, "s-C", notified);
    await handlers.session_start?.(startEvent("new"), ctxC);
    expect(getActiveState()).toBeNull();
    const event = agentEvent();
    await handlers.before_agent_start?.(event, ctxC);
    expect(event.systemPromptOptions.sections).toEqual({});
  });

  it("keeps human-command ignores in the invoking session", async () => {
    const dir = newDir("profile: standard\n");
    const { pi, handlers, commands, notified } = stubApi();
    piFactory(pi);
    const ctxA = stubCtx(dir, "s-A", notified);
    const ctxB = stubCtx(dir, "s-B", notified);
    await handlers.session_start?.(startEvent(), ctxA);
    await handlers.session_start?.(startEvent(), ctxB);
    const ignore = commands.find((command) => command.name === "df-ignore");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await ignore?.handler("scratch/**", ctxA);
      expect(getActiveState()?.sessionIgnores).toEqual(["scratch/**"]);
      await ignore?.handler("--list", ctxB);
      expect(getActiveState()?.sessionIgnores).toEqual([]);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("verifies the invoking session's tracked files through the human command", async () => {
    const dir = newDir(
      'profile: standard\ncommands:\n  test: "fail-stub"\ngate:\n  require_review: false\n',
    );
    const { pi, handlers, commands, notified } = stubApi();
    piFactory(pi);
    const spawnedA: string[] = [];
    const spawnedB: string[] = [];
    const ctxA = {
      ...stubCtx(dir, "s-A", notified),
      exec: async (command: string) => {
        spawnedA.push(command);
        return { stdout: "", stderr: "", code: 0, killed: false };
      },
    };
    const ctxB = {
      ...stubCtx(dir, "s-B", notified),
      exec: async (command: string) => {
        spawnedB.push(command);
        return { stdout: "", stderr: "", code: 0, killed: false };
      },
    };
    await handlers.session_start?.(startEvent(), ctxA);
    await handlers.session_start?.(startEvent(), ctxB);
    writeFileSync(join(dir, "a.ts"), "x\n", "utf8");
    await handlers.tool_result?.(
      {
        type: "tool_result",
        toolCallId: "write-a",
        toolName: "write",
        input: { path: "a.ts" },
        content: [],
        isError: false,
      },
      ctxA,
    );
    const verify = commands.find((command) => command.name === "df-verify");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await verify?.handler("", ctxB);
      await verify?.handler("", ctxA);
    } finally {
      logSpy.mockRestore();
    }
    expect(spawnedB).not.toContain("fail-stub");
    expect(spawnedA).toContain("fail-stub");
  });

  it("keeps parallel agent-tool mutations with their calling session", async () => {
    const dir = newDir("profile: standard\n");
    const { pi, handlers, tools, notified } = stubApi();
    piFactory(pi);
    const ctxA = stubCtx(dir, "s-A", notified);
    const ctxB = stubCtx(dir, "s-B", notified);
    await handlers.session_start?.(startEvent(), ctxA);
    await handlers.session_start?.(startEvent(), ctxB);
    const ignore = tools.find((tool) => tool.name === "dev_framework_ignore");
    await Promise.all([
      ignore?.execute("a", { patterns: ["a/**"] }, undefined, undefined, ctxA),
      ignore?.execute("b", { patterns: ["b/**"] }, undefined, undefined, ctxB),
    ]);
    const listA = (await ignore?.execute("a", { list: true }, undefined, undefined, ctxA)) as {
      content: Array<{ text?: string }>;
    };
    expect(listA.content[0]?.text).toContain("a/**");
    expect(listA.content[0]?.text).not.toContain("b/**");
    const listB = (await ignore?.execute("b", { list: true }, undefined, undefined, ctxB)) as {
      content: Array<{ text?: string }>;
    };
    expect(listB.content[0]?.text).toContain("b/**");
    expect(listB.content[0]?.text).not.toContain("a/**");
  });

  it("denies review-artifact writes by dispatched reviewer processes", async () => {
    const dir = newDir("profile: standard\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const child = stubCtx(dir, `${PI_CHILD_SESSION_PREFIX}code-reviewer-test`, notified);
    await handlers.session_start?.(startEvent(), child);
    const result = await handlers.tool_call?.(
      {
        type: "tool_call",
        toolCallId: "child-write",
        toolName: "write",
        input: { path: ".dev-framework/review.md", content: "review" },
      },
      child,
    );
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("review duty belongs to the top-level session");
  });
});

describe("pi adapter slice 7: verified goal (/df-goal)", () => {
  let directory: string;

  beforeEach(() => {
    clearConfigCache();
    directory = mkdtempSync(join(tmpdir(), "odf-pi-goal-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
    clearConfigCache();
    setActiveState(null);
  });

  function writeBlockingConfig(dir: string): void {
    writeConfig(dir, 'profile: standard\ncommands:\n  typecheck: "true"\n');
  }

  function startWith(
    dir: string,
    sessionId: string,
    extra: {
      commands?: Array<{ name: string }>;
      throwingCommands?: boolean;
      sendUserMessage?: (content: string, options?: unknown) => void;
    },
  ) {
    writeBlockingConfig(dir);
    const { pi, handlers, notified, commands } = stubApi({
      getCommands:
        extra.throwingCommands === true
          ? () => {
              throw new Error("listing failed");
            }
          : extra.commands === undefined
            ? undefined
            : () => extra.commands as Array<{ name: string }>,
      sendUserMessage: extra.sendUserMessage,
    });
    piFactory(pi);
    const ctx = stubCtx(dir, sessionId, notified, true);
    return { pi, handlers, notified, commands, ctx };
  }

  async function started(
    dir: string,
    sessionId: string,
    extra: {
      commands?: Array<{ name: string }>;
      throwingCommands?: boolean;
      sendUserMessage?: (content: string, options?: unknown) => void;
    },
  ) {
    const harness = startWith(dir, sessionId, extra);
    await harness.handlers.session_start?.(startEvent(), harness.ctx);
    return harness;
  }

  function findCommand(commands: PiRecordedCommand[], name: string) {
    return commands.find((c) => c.name === name);
  }

  it("registers df-goal when the provider goal command is listed", async () => {
    const { commands } = await started(directory, "s-g1", {
      commands: [{ name: "goal" }],
    });
    expect(findCommand(commands, "df-goal")).toBeDefined();
  });

  it("does not register df-goal when no goal command is listed", async () => {
    const { commands } = await started(directory, "s-g2", { commands: [] });
    expect(findCommand(commands, "df-goal")).toBeUndefined();
  });

  it("does not register df-goal when listing throws or is unavailable", async () => {
    const { commands: without } = await started(directory, "s-g3", {});
    expect(findCommand(without, "df-goal")).toBeUndefined();
    const { commands } = await started(directory, "s-g4", { throwingCommands: true });
    expect(findCommand(commands, "df-goal")).toBeUndefined();
  });

  it("registers on the first turn when the provider loads after session start", async () => {
    const { pi, handlers, notified, commands } = stubApi({ getCommands: () => [] });
    piFactory(pi);
    const dir = directory;
    writeBlockingConfig(dir);
    const ctx = stubCtx(dir, "s-g0", notified, true);
    await handlers.session_start?.(startEvent(), ctx);
    expect(findCommand(commands, "df-goal")).toBeUndefined();
    // Provider finishes loading before the first turn.
    (pi as { getCommands?: () => Array<{ name: string }> }).getCommands = () => [{ name: "goal" }];
    await handlers.before_agent_start?.(agentEvent(), ctx);
    expect(findCommand(commands, "df-goal")).toBeDefined();
  });

  it("delegates once with the wrapped objective when available", async () => {
    const dispatched: { content: string; options?: unknown }[] = [];
    const { commands, notified, ctx } = await started(directory, "s-g5", {
      commands: [{ name: "goal" }],
      sendUserMessage: (content, options) => {
        dispatched.push({ content, options });
      },
    });
    const dfGoal = findCommand(commands, "df-goal");
    expect(dfGoal).toBeDefined();
    const before = notified.length;
    await dfGoal?.handler("Ship the fix", ctx);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.content.startsWith("/goal Ship the fix\n\n")).toBe(true);
    expect(dispatched[0]?.content).toContain("dev_framework_verify");
    expect(
      (dispatched[0]?.options as { expandPromptTemplates?: boolean })?.expandPromptTemplates,
    ).toBe(true);
    expect(notified.length).toBeGreaterThan(before);
  });

  it("refuses an empty objective without delegating", async () => {
    const dispatched: unknown[] = [];
    const { commands, notified, ctx } = await started(directory, "s-g6", {
      commands: [{ name: "goal" }],
      sendUserMessage: (content) => {
        dispatched.push(content);
      },
    });
    const dfGoal = findCommand(commands, "df-goal");
    await dfGoal?.handler("   ", ctx);
    expect(dispatched).toHaveLength(0);
    expect(notified.some((n) => n.message.includes("empty"))).toBe(true);
  });

  it("refuses when the provider disappears after registration", async () => {
    const dispatched: unknown[] = [];
    const first = await started(directory, "s-g7", {
      commands: [{ name: "goal" }],
      sendUserMessage: (content) => {
        dispatched.push(content);
      },
    });
    const dfGoal = findCommand(first.commands, "df-goal");
    expect(dfGoal).toBeDefined();
    // Same session, provider gone: re-probe fails closed, no substitute.
    (first.pi as { getCommands?: () => Array<{ name: string }> }).getCommands = () => [];
    await dfGoal?.handler("Ship the fix", first.ctx);
    expect(dispatched).toHaveLength(0);
    expect(first.notified.some((n) => n.message.includes("not available"))).toBe(true);
  });

  it("refuses on a non-blocking profile without delegating", async () => {
    writeConfig(directory, 'profile: advisory\ncommands:\n  typecheck: "true"\n');
    clearConfigCache();
    const dispatched: unknown[] = [];
    const { pi, handlers, notified, commands } = stubApi({
      getCommands: () => [{ name: "goal" }],
      sendUserMessage: (content) => {
        dispatched.push(content);
      },
    });
    piFactory(pi);
    const ctx = stubCtx(directory, "s-g8", notified, true);
    await handlers.session_start?.(startEvent(), ctx);
    const dfGoal = findCommand(commands, "df-goal");
    expect(dfGoal).toBeDefined();
    await dfGoal?.handler("Ship the fix", ctx);
    expect(dispatched).toHaveLength(0);
    expect(notified.some((n) => n.message.includes("block"))).toBe(true);
  });

  it("errors without delegating when the host cannot dispatch", async () => {
    const { commands, notified, ctx } = await started(directory, "s-g9", {
      commands: [{ name: "goal" }],
    });
    const dfGoal = findCommand(commands, "df-goal");
    await dfGoal?.handler("Ship the fix", ctx);
    expect(notified.some((n) => n.message.includes("dispatch"))).toBe(true);
  });

  it("warns when the provider supervisor is enabled, stays silent otherwise", async () => {
    const dispatched: { content: string }[] = [];
    const { commands, notified, ctx } = await started(directory, "s-g10", {
      commands: [{ name: "goal" }],
      sendUserMessage: (content: string) => {
        dispatched.push({ content });
      },
    });
    const dfGoal = findCommand(commands, "df-goal");
    // Supervisor enabled: warning appended, delegation still happens.
    mkdirSync(join(directory, ".pi", "pi-goal"), { recursive: true });
    writeFileSync(
      join(directory, ".pi", "pi-goal", "config.json"),
      JSON.stringify({ version: 1, enabled: true, completionMode: "independent-review" }),
    );
    await dfGoal?.handler("Ship the fix", ctx);
    expect(dispatched).toHaveLength(1);
    expect(notified.some((n) => n.message.includes("supervisor"))).toBe(true);
    // Supervisor disabled: no warning.
    notified.length = 0;
    dispatched.length = 0;
    writeFileSync(
      join(directory, ".pi", "pi-goal", "config.json"),
      JSON.stringify({ version: 1, enabled: false }),
    );
    await dfGoal?.handler("Ship the fix", ctx);
    expect(dispatched).toHaveLength(1);
    expect(notified.some((n) => n.message.includes("supervisor"))).toBe(false);
  });

  it("warns and stays unregistered when the host rejects registration", async () => {
    const { pi, handlers, notified, commands } = stubApi({
      getCommands: () => [{ name: "goal" }],
      throwOnRegisterCommands: ["df-goal"],
    });
    piFactory(pi);
    const dir = directory;
    writeBlockingConfig(dir);
    const ctx = stubCtx(dir, "s-g14", notified, true);
    await handlers.session_start?.(startEvent(), ctx);
    expect(findCommand(commands, "df-goal")).toBeUndefined();
    expect(notified.some((n) => n.message.includes("could not register df-goal"))).toBe(true);
  });

  it("reports failure without crashing when dispatch throws", async () => {
    const { commands, notified, ctx } = await started(directory, "s-g15", {
      commands: [{ name: "goal" }],
      sendUserMessage: () => {
        throw new Error("dispatch blew up");
      },
    });
    const dfGoal = findCommand(commands, "df-goal");
    await dfGoal?.handler("Ship the fix", ctx);
    expect(notified.some((n) => n.message.includes("df-goal failed"))).toBe(true);
  });

  it("parses supervisor config defensively", async () => {
    expect(goalSupervisorWarning("not json")).toBeNull();
    expect(goalSupervisorWarning("[1,2]")).toBeNull();
    expect(goalSupervisorWarning('"just a string"')).toBeNull();
    expect(goalSupervisorWarning("42")).toBeNull();
    expect(goalSupervisorWarning("null")).toBeNull();
    expect(goalSupervisorWarning(JSON.stringify({ version: 2, enabled: true }))).toBeNull();
    expect(goalSupervisorWarning(JSON.stringify({ version: 1 }))).toBeNull();
    expect(goalSupervisorWarning(JSON.stringify({ version: 1, enabled: false }))).toBeNull();
    expect(goalSupervisorWarning(JSON.stringify({ version: 1, enabled: "yes" }))).toBeNull();
    const warning = goalSupervisorWarning(JSON.stringify({ version: 1, enabled: true }));
    expect(warning).toContain("supervisor");
    expect(warning).toContain("checks-only");
  });

  it("df-help advertises df-goal only when the provider is listed", async () => {
    const withGoal = await started(directory, "s-g12", { commands: [{ name: "goal" }] });
    const helpWith = findCommand(withGoal.commands, "df-help");
    await helpWith?.handler("", withGoal.ctx);
    expect(
      withGoal.notified.some((n) => n.message.includes("delegates to the Pi goal provider")),
    ).toBe(true);

    const dir2 = mkdtempSync(join(tmpdir(), "odf-pi-goal-"));
    try {
      const withoutGoal = await started(dir2, "s-g13", { commands: [] });
      const helpWithout = findCommand(withoutGoal.commands, "df-help");
      await helpWithout?.handler("", withoutGoal.ctx);
      expect(
        withoutGoal.notified.some(
          (n) => n.message.includes("/df-goal") && !n.message.includes("not available"),
        ),
      ).toBe(false);
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });
});
