import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProducerInitFlow } from "../src/core/attribution.js";

/**
 * Plan 53: `df-init-*` commands register unconditionally and resolve
 * their producer flow at execute time, so a companion that loads after
 * core (concurrent host plugin loading — seen in ~/tvmRSS) still gets
 * working commands. Setup with an empty flow registry registers all
 * four commands on every host; invoking with no flow delivers the core
 * miss refusal and writes nothing; a flow registered after setup
 * (the late-companion race) runs normally at invoke time.
 *
 * Every test runs in a fresh module graph (`vi.resetModules` + dynamic
 * import): the init-flow registry is module-global, so absence and
 * late arrival need isolated graphs.
 */

const PRODUCERS = ["semgrep", "tsc", "eslint", "manual"] as const;
const initName = (producer: string): string => `df-init-${producer}`;

function stubFlow(label: string): ProducerInitFlow {
  return {
    label,
    format: `odf-test-${label}`,
    helpLine: `Wire a ${label} findings producer (test stub)`,
    parseArgs: (raw: string) => ({ refresh: raw.includes("--refresh") }),
    runCommand: async (deps) => {
      await deps.deliver(`STUB-RAN-${label} (test stub report).`, deps.delivery);
      return true;
    },
  };
}

describe("df-init-* registration is unconditional (all adapters)", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "df-init-registration-"));
  });

  afterEach(async () => {
    // Dynamic import after setup()'s vi.resetModules() resolves the same
    // runtime-status module instance (and pendingSnapshots map) the
    // adapters dynamically imported; a static import would drain a
    // pre-reset module copy whose pending set is always empty.
    const { drainRuntimeStatusWrites } = await import("../src/core/runtime-status.js");
    await drainRuntimeStatusWrites();
    rmSync(directory, { recursive: true, force: true });
  });

  describe("opencode adapter", () => {
    type CommandDef = { name: string; execute: (invocation: unknown) => Promise<unknown> };

    async function setup() {
      vi.resetModules();
      const attribution = await import("../src/core/attribution.js");
      const mod = await import("../src/adapters/opencode/index");
      const plugin = mod.default as unknown as {
        setup: (context: unknown) => Promise<() => Promise<void> | void>;
      };
      const defs: CommandDef[] = [];
      const prompt = vi.fn(async () => ({}));
      const ctx: Record<string, unknown> = {
        location: { directory },
        session: {
          hook: async () => ({ dispose: async () => {} }),
          synthetic: async () => ({}),
          prompt,
        },
        permission: { hook: async () => ({ dispose: async () => {} }) },
        tool: {
          hook: async () => ({ dispose: async () => {} }),
          transform: async () => ({ dispose: async () => {} }),
        },
        command: {
          transform: async (callback: (editor: { add: (def: CommandDef) => void }) => void) => {
            callback({ add: (def: CommandDef) => void defs.push(def) });
            return { dispose: async () => {} };
          },
          list: async () => [],
        },
        event: { subscribe: () => ({ [Symbol.asyncIterator]: async function* () {} }) },
        app: { version: "2.0.26" },
      };
      const cleanup = await plugin.setup(ctx);
      const find = (name: string): CommandDef => {
        const def = defs.find((entry) => entry.name === name);
        if (def === undefined) throw new Error(`command not registered: ${name}`);
        return def;
      };
      return { defs, prompt, cleanup, find, registerInitFlow: attribution.registerInitFlow };
    }

    it("registers all four df-init-* commands with an empty flow registry", async () => {
      const { defs, cleanup } = await setup();
      await cleanup();
      expect(defs.map((def) => def.name)).toContain("df-init");
      for (const producer of PRODUCERS) {
        expect(defs.map((def) => def.name)).toContain(initName(producer));
      }
    });

    it("a flow registered after setup still runs at invoke time", async () => {
      const { find, prompt, cleanup, registerInitFlow } = await setup();
      registerInitFlow(stubFlow("semgrep"));
      await find("df-init-semgrep").execute({ sessionID: "s-1", prompt: "", delivery: undefined });
      await cleanup();
      expect(prompt).toHaveBeenCalledTimes(1);
      const text = (prompt.mock.calls[0]?.[0] as { text?: unknown } | undefined)?.text;
      expect(String(text ?? "")).toContain("STUB-RAN-semgrep");
    });

    it("invoking with no flow delivers the miss refusal and writes nothing", async () => {
      const { find, prompt, cleanup } = await setup();
      await find("df-init-tsc").execute({ sessionID: "s-1", prompt: "", delivery: undefined });
      await cleanup();
      expect(prompt).toHaveBeenCalledTimes(1);
      const text = String(
        (prompt.mock.calls[0]?.[0] as { text?: unknown } | undefined)?.text ?? "",
      );
      expect(text).toContain("no init flow is registered");
      expect(text).toContain("Nothing written");
      expect(existsSync(join(directory, ".dev-framework.yml"))).toBe(false);
      expect(existsSync(join(directory, ".opencode-dev-framework.yml"))).toBe(false);
    });
  });

  describe("dsh adapter", () => {
    const OLD_WORKDIR = process.env.ODF_WORKDIR;

    async function setup() {
      vi.resetModules();
      const attribution = await import("../src/core/attribution.js");
      const { apply } = await import("../src/adapters/dsh/index");
      process.env.ODF_WORKDIR = directory;
      writeFileSync(join(directory, ".dev-framework.yml"), "profile: standard\n", "utf8");
      const registered: Array<{
        name: string;
        handler: (invocation: unknown) => Promise<{ kind: string; text: string }>;
      }> = [];
      const ctx = {
        subprocess: {
          spawn: () => {
            throw new Error("no spawn in registration test");
          },
        },
        logger: {
          info: () => {},
          warn: () => {},
          error: () => {},
          debug: () => {},
        },
        commands: {
          register: (def: {
            name: string;
            handler: (invocation: unknown) => Promise<{ kind: string; text: string }>;
          }) => void registered.push(def),
          list: async () => [],
        },
        tools: {
          register: () => {},
        },
        on: () => () => {},
      };
      const dispose = (apply as (context: unknown) => () => Promise<void>)(ctx as never);
      const find = (name: string) => {
        const def = registered.find((entry) => entry.name === name);
        if (def === undefined) throw new Error(`command not registered: ${name}`);
        return def;
      };
      return { registered, dispose, find, registerInitFlow: attribution.registerInitFlow };
    }

    afterEach(() => {
      if (OLD_WORKDIR === undefined) delete process.env.ODF_WORKDIR;
      else process.env.ODF_WORKDIR = OLD_WORKDIR;
    });

    it("registers all four df-init-* commands with an empty flow registry", async () => {
      const { registered, dispose } = await setup();
      await dispose();
      expect(registered.map((def) => def.name)).toContain("df-init");
      for (const producer of PRODUCERS) {
        expect(registered.map((def) => def.name)).toContain(initName(producer));
      }
    });

    it("a flow registered after setup still runs at invoke time", async () => {
      const { find, dispose, registerInitFlow } = await setup();
      registerInitFlow(stubFlow("semgrep"));
      const followup = vi.fn();
      const decision = await find("df-init-semgrep").handler({
        agent: { followup },
        rawInput: "",
      });
      await dispose();
      expect(decision.kind).toBe("success");
      expect(followup).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(followup.mock.calls[0]?.[0] ?? "")).toContain("STUB-RAN-semgrep");
      expect(decision.text).toContain("setup report handed to the session");
    });

    it("invoking with no flow delivers the miss refusal and writes nothing", async () => {
      const { find, dispose } = await setup();
      const followup = vi.fn();
      const decision = await find("df-init-tsc").handler({
        agent: { followup },
        rawInput: "",
      });
      await dispose();
      expect(decision.kind).toBe("success");
      expect(followup).toHaveBeenCalledTimes(1);
      const text = JSON.stringify(followup.mock.calls[0]?.[0] ?? "");
      expect(text).toContain("no init flow is registered");
      expect(text).toContain("Nothing written");
      expect(decision.text).toContain("no tsc init flow is registered");
    });
  });

  describe("pi adapter", () => {
    type PiCommand = { name: string; handler: (args: string, ctx: unknown) => Promise<unknown> };

    async function setup() {
      vi.resetModules();
      const attribution = await import("../src/core/attribution.js");
      const mod = await import("../src/adapters/pi/index");
      const factory = mod.default as unknown as (pi: unknown) => void;
      const commands: PiCommand[] = [];
      const sent: unknown[] = [];
      const pi = {
        on: () => () => {},
        registerCommand: (name: string, def: { handler: PiCommand["handler"] }) =>
          void commands.push({ name, handler: def.handler }),
        registerTool: () => {},
        sendMessage: (message: unknown) => void sent.push(message),
        getCommands: () => [],
      };
      factory(pi);
      const find = (name: string): PiCommand => {
        const def = commands.find((entry) => entry.name === name);
        if (def === undefined) throw new Error(`command not registered: ${name}`);
        return def;
      };
      return { commands, sent, find, registerInitFlow: attribution.registerInitFlow };
    }

    it("registers all four df-init-* commands with an empty flow registry", async () => {
      const { commands } = await setup();
      expect(commands.map((def) => def.name)).toContain("df-init");
      for (const producer of PRODUCERS) {
        expect(commands.map((def) => def.name)).toContain(initName(producer));
      }
    });

    it("a flow registered after setup still runs at invoke time", async () => {
      const { find, sent, registerInitFlow } = await setup();
      registerInitFlow(stubFlow("eslint"));
      const logged: string[] = [];
      const logSpy = vi.spyOn(console, "log").mockImplementation((text: unknown) => {
        logged.push(String(text));
      });
      try {
        await find("df-init-eslint").handler("", { cwd: directory });
      } finally {
        logSpy.mockRestore();
      }
      expect(sent).toHaveLength(1);
      expect(JSON.stringify(sent[0] ?? "")).toContain("STUB-RAN-eslint");
      expect(logged.join("\n")).toContain("wiring complete");
    });

    it("invoking with no flow delivers the miss refusal and writes nothing", async () => {
      const { find, sent } = await setup();
      const logged: string[] = [];
      const logSpy = vi.spyOn(console, "log").mockImplementation((text: unknown) => {
        logged.push(String(text));
      });
      try {
        await find("df-init-manual").handler("", { cwd: directory });
      } finally {
        logSpy.mockRestore();
      }
      expect(sent).toHaveLength(1);
      expect(JSON.stringify(sent[0] ?? "")).toContain("no init flow is registered");
      expect(logged.join("\n")).toContain("df-init-manual: no manual init flow is registered.");
      expect(existsSync(join(directory, ".dev-framework.yml"))).toBe(false);
    });
  });
});
