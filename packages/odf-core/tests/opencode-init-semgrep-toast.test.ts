import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../src/adapters/opencode/index";
import { ODF_TOAST_EVENT } from "../src/adapters/opencode/notifications";
import { registerInitFlow } from "../src/core/attribution.js";
import { parseInitArgs } from "../src/core/commands.js";
import { clearConfigCache } from "../src/core/config";

vi.mock("../src/core/host", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/host")>();
  const runCommand: typeof original.runCommand = async (command) => {
    if (command[0] === "semgrep") {
      return { stdout: "", stderr: "not installed", exitCode: 127, timedOut: false };
    }
    return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
  };
  return { ...original, runCommand };
});

type Cleanup = () => Promise<void> | void;
type Hook = (event: unknown) => Promise<void> | void;
type CommandDef = { name: string; execute: (invocation: unknown) => Promise<unknown> };

describe("OpenCode df-init-semgrep interim toast", () => {
  let directory: string;
  let cleanup: Cleanup | undefined;

  /**
   * Test-registered stand-ins for the companion's init flows (plan 48
   * slice 2: the flows live in the companion, so core tests never
   * import the moved modules). Parsing is the real shared
   * `parseInitArgs`; the run emulates the orchestrator's clean+handoff
   * refusal branch (notify push when the host offers a toast channel,
   * deliver handoff otherwise) so the adapter toast mechanics stay
   * pinned while the real refusal text lives in the companion suite.
   */
  function stubInitFlow(label: string, commandName: string): void {
    registerInitFlow({
      label,
      format: `odf-test-${label}`,
      helpLine: `Wire a ${label} findings producer (test stub)`,
      parseArgs: (raw: string) => parseInitArgs(raw, commandName),
      runCommand: async (deps) => {
        const text =
          `${commandName}: no translator is registered for format \`odf-test-${label}\`` +
          " (test stub refusal).";
        if (deps.notify !== undefined) {
          await deps.notify(text);
        } else {
          await deps.deliver(text, deps.delivery);
        }
        return true;
      },
    });
  }

  /**
   * Manual stub: the real parser is companion-tested; this stub's
   * parse returns a fixed declaration and its run echoes the
   * threaded `deps.manual` through the refusal-push channel so the
   * adapter's parseArgs → deps.manual threading stays pinned.
   */
  function stubManualFlow(): void {
    registerInitFlow({
      label: "manual",
      format: "odf-test-manual",
      helpLine: "Wire a manual attribution entry (test stub)",
      parseArgs: () => ({
        refresh: false,
        manual: {
          check: "make check",
          producer: "make findings",
          format: "odf-test-manual",
          scope: "sub",
        },
      }),
      runCommand: async (deps) => {
        const text = `df-init-manual: manual=${JSON.stringify(deps.manual)} (test stub refusal).`;
        if (deps.notify !== undefined) {
          await deps.notify(text);
        } else {
          await deps.deliver(text, deps.delivery);
        }
        return true;
      },
    });
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "df-opencode-toast-"));
    clearConfigCache();
  });

  afterEach(async () => {
    if (cleanup !== undefined) await cleanup();
    cleanup = undefined;
    clearConfigCache();
    rmSync(directory, { recursive: true, force: true });
  });

  async function setup(withRpc: boolean) {
    stubInitFlow("semgrep", "df-init-semgrep");
    stubInitFlow("tsc", "df-init-tsc");
    stubInitFlow("eslint", "df-init-eslint");
    stubManualFlow();
    const emitted: Array<{ event: unknown; data: unknown }> = [];
    const emit = vi.fn(async (event: unknown, data: unknown) => {
      emitted.push({ event, data });
    });
    const register = vi.fn(async (definition: unknown) => {
      void definition;
      return { dispose: async () => {}, events: { emit } };
    });
    const prompt = vi.fn(async () => ({}));
    const defs: CommandDef[] = [];
    const ctx: Record<string, unknown> = {
      location: { directory },
      session: {
        hook: async () => ({ dispose: async () => {} }),
        synthetic: async () => ({}),
        prompt,
      },
      permission: { hook: async () => ({ dispose: async () => {} }) },
      tool: {
        hook: async (_name: string, _callback: Hook) => ({ dispose: async () => {} }),
        transform: async () => ({ dispose: async () => {} }),
      },
      command: {
        transform: async (callback: (editor: { add: (def: CommandDef) => void }) => void) => {
          callback({ add: (def: CommandDef) => defs.push(def) });
          return { dispose: async () => {} };
        },
        list: async () => [],
      },
      event: { subscribe: () => ({ [Symbol.asyncIterator]: async function* () {} }) },
      app: { version: "2.0.26" },
      ...(withRpc ? { rpc: { register } } : {}),
    };
    const mod = plugin as unknown as { setup: (context: unknown) => Promise<Cleanup> };
    cleanup = await mod.setup(ctx);
    const initSemgrep = defs.find((def) => def.name === "df-init-semgrep");
    return { emitted, emit, register, prompt, initSemgrep, defs };
  }

  it("shares the wire event name with the TUI listener", () => {
    expect(ODF_TOAST_EVENT).toBe("rpc.opencode-dev-framework.toast");
  });

  it("emits initializing before the refusal push, with no session handoff", async () => {
    const h = await setup(true);
    expect(h.register).toHaveBeenCalledOnce();
    const definition = h.register.mock.calls[0]?.[0] as
      | { id?: unknown; events?: unknown }
      | undefined;
    expect(definition?.id).toBe("opencode-dev-framework");
    expect(definition?.events).toHaveProperty("toast");
    expect(h.initSemgrep).toBeDefined();
    await h.initSemgrep?.execute({ sessionID: "toast-session", prompt: "", delivery: undefined });
    // No semgrep translator is loaded here: interim toast first, then
    // the refusal pushes — the install guidance reaches the user with
    // no turn spent.
    expect(h.emit).toHaveBeenCalledTimes(2);
    const [event, raw] = h.emit.mock.calls[0] as [
      unknown,
      { title: unknown; message: unknown; variant: unknown },
    ];
    expect(event).toBe("toast");
    expect(raw.title).toBe("df-init-semgrep");
    expect(String(raw.message)).toContain("initializing");
    expect(raw.variant).toBe("info");
    const [, refusal] = h.emit.mock.calls[1] as [
      unknown,
      { title: unknown; message: unknown; variant: unknown },
    ];
    expect(String(refusal.message)).toContain("no translator is registered");
    expect(h.prompt).not.toHaveBeenCalled();
  });

  it("pushes refusals as a second toast instead of spending a turn", async () => {
    const h = await setup(true);
    expect(h.initSemgrep).toBeDefined();
    await h.initSemgrep?.execute({ sessionID: "toast-session", prompt: "", delivery: undefined });
    // No semgrep translator is loaded here: the interim toast fires,
    // then the refusal pushes as a toast — no session handoff, no turn.
    expect(h.emit).toHaveBeenCalledTimes(2);
    const [event, raw] = h.emit.mock.calls[1] as [
      unknown,
      { title: unknown; message: unknown; variant: unknown },
    ];
    expect(event).toBe("toast");
    expect(raw.title).toBe("df-init-semgrep");
    expect(String(raw.message)).toContain("no translator is registered");
    expect(raw.variant).toBe("info");
    expect(h.prompt).not.toHaveBeenCalled();
  });

  it("registers df-init-tsc with its own toast and handoff", async () => {
    const h = await setup(true);
    const initTsc = h.defs.find((def) => def.name === "df-init-tsc");
    expect(initTsc).toBeDefined();
    await initTsc?.execute({ sessionID: "toast-session", prompt: "", delivery: undefined });
    expect(h.emit).toHaveBeenCalledTimes(2);
    const [event, raw] = h.emit.mock.calls[1] as [
      unknown,
      { title: unknown; message: unknown; variant: unknown },
    ];
    expect(event).toBe("toast");
    expect(raw.title).toBe("df-init-tsc");
    // No tsc translator is loaded here: the refusal pushes as a toast
    // instead of spending a turn on the install guidance.
    expect(String(raw.message)).toContain("no translator is registered");
    expect(h.prompt).not.toHaveBeenCalled();
  });

  it("registers df-init-eslint with its own toast and handoff", async () => {
    const h = await setup(true);
    const initEslint = h.defs.find((def) => def.name === "df-init-eslint");
    expect(initEslint).toBeDefined();
    await initEslint?.execute({ sessionID: "toast-session", prompt: "", delivery: undefined });
    expect(h.emit).toHaveBeenCalledTimes(2);
    const [event, raw] = h.emit.mock.calls[1] as [
      unknown,
      { title: unknown; message: unknown; variant: unknown },
    ];
    expect(event).toBe("toast");
    expect(raw.title).toBe("df-init-eslint");
    // No eslint translator is loaded here: the refusal pushes as a
    // toast instead of spending a turn on the install guidance.
    expect(String(raw.message)).toContain("no translator is registered");
    expect(h.prompt).not.toHaveBeenCalled();
  });

  it("registers df-init-manual with its own toast and threads the declaration", async () => {
    const h = await setup(true);
    const initManual = h.defs.find((def) => def.name === "df-init-manual");
    expect(initManual).toBeDefined();
    await initManual?.execute({ sessionID: "toast-session", prompt: "", delivery: undefined });
    expect(h.emit).toHaveBeenCalledTimes(2);
    const [event, raw] = h.emit.mock.calls[1] as [
      unknown,
      { title: unknown; message: unknown; variant: unknown },
    ];
    expect(event).toBe("toast");
    expect(raw.title).toBe("df-init-manual");
    expect(String(raw.message)).toContain('"check":"make check"');
    expect(String(raw.message)).toContain('"format":"odf-test-manual"');
    expect(String(raw.message)).toContain('"scope":"sub"');
    expect(h.prompt).not.toHaveBeenCalled();
  });

  it("runs without interim feedback when the host predates ctx.rpc", async () => {
    const h = await setup(false);
    await h.initSemgrep?.execute({ sessionID: "toast-session", prompt: "", delivery: undefined });
    expect(h.prompt).toHaveBeenCalledOnce();
  });
});
