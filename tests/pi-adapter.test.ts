import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildPiSections,
  PI_CONSTITUTION_SECTION,
  PI_DRIFT_SECTION,
  PI_ROSTER_SECTION,
  sessionIdOf,
} from "../src/adapters/pi/extract";
import piFactory, {
  type PiApi,
  type PiBeforeAgentStartEvent,
  type PiExtensionContext,
  type PiSessionShutdownEvent,
  type PiSessionStartEvent,
} from "../src/adapters/pi/index";
import { clearConfigCache } from "../src/core/config";
import { getActiveState } from "../src/core/run-hooks";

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

interface PiHandlers {
  session_start?: SessionStartHandler;
  session_shutdown?: SessionShutdownHandler;
  before_agent_start?: BeforeAgentStartHandler;
}

interface Notified {
  message: string;
  type?: string;
}

function stubApi(): { pi: PiApi; handlers: PiHandlers; notified: Notified[] } {
  const handlers: PiHandlers = {};
  const notified: Notified[] = [];
  const pi: PiApi = {
    on: (event, handler) => {
      if (event === "session_start") {
        handlers.session_start = handler as SessionStartHandler;
      } else if (event === "session_shutdown") {
        handlers.session_shutdown = handler as SessionShutdownHandler;
      } else {
        handlers.before_agent_start = handler as BeforeAgentStartHandler;
      }
      return () => {
        if (event === "session_start") {
          delete handlers.session_start;
        } else if (event === "session_shutdown") {
          delete handlers.session_shutdown;
        } else {
          delete handlers.before_agent_start;
        }
      };
    },
  };
  return { pi, handlers, notified };
}

function stubCtx(
  directory: string,
  sessionId: string,
  notified: Notified[],
  hasUI = false,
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
    exec: async () => ({ stdout: "", stderr: "", code: 0, killed: false }),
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

  beforeEach(() => {
    clearConfigCache();
    directory = mkdtempSync(join(tmpdir(), "odf-pi-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
    clearConfigCache();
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

  it("stays dormant on config-load failure and never breaks run assembly", async () => {
    writeConfig(directory, "{ unbalanced: [\n");
    const { pi, handlers, notified } = stubApi();
    piFactory(pi);
    const ctx = stubCtx(directory, "s-1", notified, true);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await handlers.session_start?.(startEvent(), ctx);
      const event = agentEvent();
      expect(await handlers.before_agent_start?.(event, ctx)).toBeUndefined();
      expect(event.systemPromptOptions.sections).toEqual({});
      expect(errorSpy).toHaveBeenCalled();
      expect(notified.some((n) => n.message.includes("ODF gates disabled"))).toBe(true);
    } finally {
      errorSpy.mockRestore();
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

  it("imports no OpenCode or DSH adapter code", () => {
    for (const file of ["index.ts", "extract.ts"]) {
      const source = readFileSync(join("src", "adapters", "pi", file), "utf8");
      expect(source).not.toMatch(/adapters\/(opencode|dsh)/);
      expect(source).not.toMatch(/from ["']@opencode\//);
    }
  });
});
