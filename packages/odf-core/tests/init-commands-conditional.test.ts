import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProducerInitFlow } from "../src/core/attribution.js";

/**
 * Plan 48 slice 2 fail-before: `df-init-*` commands are
 * companion-provided, so each adapter registers them only when the flow
 * is present in the core registry. Companion-absent setup (fresh module
 * graph, no flow module ever imported) must register NO `df-init-*`
 * producer command on any host — while the core-owned `/df-init`
 * project setup still registers. Companion-first setup (a flow in the
 * registry before adapter setup) registers the command.
 *
 * Every test runs in a fresh module graph (`vi.resetModules` + dynamic
 * import): the init-flow registry is module-global, so a shared graph
 * would leak flows between the absent and present cases.
 */

const PRODUCERS = ["semgrep", "tsc", "eslint", "manual"] as const;
const initName = (producer: string): string => `df-init-${producer}`;

function stubFlow(label: string): {
  label: string;
  format: string;
  helpLine: string;
  parseArgs: (raw: string) => { refresh: boolean };
  runCommand: (deps: unknown) => Promise<boolean>;
} {
  return {
    label,
    format: `test-${label}`,
    helpLine: `Wire a ${label} findings producer (stub flow)`,
    parseArgs: () => ({ refresh: false }),
    runCommand: async () => false,
  };
}

describe("init commands follow flow presence (all adapters)", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "df-init-conditional-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  describe("opencode adapter", () => {
    async function setup(extraFlows: ProducerInitFlow[] = []) {
      vi.resetModules();
      const { registerInitFlow } = await import("../src/core/attribution.js");
      for (const flow of extraFlows) registerInitFlow(flow);
      const mod = await import("../src/adapters/opencode/index");
      const plugin = mod.default as unknown as {
        setup: (context: unknown) => Promise<() => Promise<void> | void>;
      };
      const names: string[] = [];
      const ctx: Record<string, unknown> = {
        location: { directory },
        session: {
          hook: async () => ({ dispose: async () => {} }),
          synthetic: async () => ({}),
          prompt: async () => ({}),
        },
        permission: { hook: async () => ({ dispose: async () => {} }) },
        tool: {
          hook: async () => ({ dispose: async () => {} }),
          transform: async () => ({ dispose: async () => {} }),
        },
        command: {
          transform: async (
            callback: (editor: { add: (def: { name: string }) => void }) => void,
          ) => {
            callback({ add: (def: { name: string }) => void names.push(def.name) });
            return { dispose: async () => {} };
          },
          list: async () => [],
        },
        event: { subscribe: () => ({ [Symbol.asyncIterator]: async function* () {} }) },
        app: { version: "2.0.26" },
      };
      const cleanup = await plugin.setup(ctx);
      return { names, cleanup };
    }

    it("registers no df-init-* producer command when no flow is present", async () => {
      const { names, cleanup } = await setup();
      await cleanup();
      expect(names).toContain("df-init");
      for (const producer of PRODUCERS) expect(names).not.toContain(initName(producer));
    });

    it("registers the df-init-* command when its flow is present", async () => {
      const { names, cleanup } = await setup([stubFlow("semgrep"), stubFlow("manual")]);
      await cleanup();
      expect(names).toContain("df-init-semgrep");
      expect(names).toContain("df-init-manual");
    });
  });

  describe("dsh adapter", () => {
    async function setup(extraFlows: ProducerInitFlow[] = []) {
      vi.resetModules();
      const { registerInitFlow } = await import("../src/core/attribution.js");
      for (const flow of extraFlows) registerInitFlow(flow);
      const { apply } = await import("../src/adapters/dsh/index");
      const registered: Array<{ name: string }> = [];
      const tools: Array<{ name: string }> = [];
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
          register: (def: { name: string }) => void registered.push(def),
          list: async () => [],
        },
        tools: {
          register: (def: { name: string }) => void tools.push(def),
        },
        on: () => () => {},
      };
      const dispose = (apply as (context: unknown) => () => void)(ctx as unknown as never);
      return { registered, tools, dispose };
    }

    it("registers no df-init-* producer command when no flow is present", async () => {
      const { registered, dispose } = await setup();
      dispose();
      expect(registered.map((def) => def.name)).toContain("df-init");
      for (const producer of PRODUCERS) {
        expect(registered.map((def) => def.name)).not.toContain(initName(producer));
      }
    });

    it("registers the df-init-* command when its flow is present", async () => {
      const { registered, dispose } = await setup([stubFlow("tsc"), stubFlow("manual")]);
      dispose();
      expect(registered.map((def) => def.name)).toContain("df-init-tsc");
      expect(registered.map((def) => def.name)).toContain("df-init-manual");
    });
  });

  describe("pi adapter", () => {
    async function setup(extraFlows: ProducerInitFlow[] = []) {
      vi.resetModules();
      const { registerInitFlow } = await import("../src/core/attribution.js");
      for (const flow of extraFlows) registerInitFlow(flow);
      const mod = await import("../src/adapters/pi/index");
      const factory = mod.default as unknown as (pi: unknown) => void;
      const commands: Array<{ name: string }> = [];
      const tools: Array<{ name: string }> = [];
      const pi = {
        on: () => () => {},
        registerCommand: (name: string) => void commands.push({ name }),
        registerTool: (tool: { name: string }) => void tools.push(tool),
        sendMessage: () => {},
        getCommands: () => [],
      };
      factory(pi);
      return { commands };
    }

    it("registers no df-init-* producer command when no flow is present", async () => {
      const { commands } = await setup();
      expect(commands.map((def) => def.name)).toContain("df-init");
      for (const producer of PRODUCERS) {
        expect(commands.map((def) => def.name)).not.toContain(initName(producer));
      }
    });

    it("registers the df-init-* command when its flow is present", async () => {
      const { commands } = await setup([stubFlow("eslint"), stubFlow("manual")]);
      expect(commands.map((def) => def.name)).toContain("df-init-eslint");
      expect(commands.map((def) => def.name)).toContain("df-init-manual");
    });
  });
});
