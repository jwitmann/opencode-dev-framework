import { describe, expect, it } from "vitest";
import plugin from "../src/adapters/opencode/index";

describe("plugin entry point (V2)", () => {
  it("exports a V2 plugin with id and setup", () => {
    const p = plugin as unknown as { id: string; setup: unknown };
    expect(typeof p).toBe("object");
    expect(p.id).toBe("opencode-dev-framework");
    expect(typeof p.setup).toBe("function");
  });

  it("setup is async and returns a cleanup function", async () => {
    const ctx: Record<string, unknown> = {
      location: { directory: "/tmp" },
      session: { hook: async () => {} },
      tool: { hook: async () => {}, transform: async () => {} },
      event: { subscribe: () => ({ [Symbol.asyncIterator]: async function* () {} }) },
      app: { version: "2.0.0" },
    };
    const mod = plugin as unknown as { setup: (c: unknown) => Promise<unknown> };
    const result = await mod.setup(ctx);
    expect(result === undefined || typeof result === "function").toBe(true);
    // Reset the module singleton so later suites start clean.
    if (typeof result === "function") {
      await (result as () => Promise<void> | void)();
    }
  });

  it("registers constitution (context/compaction/title), idle and guardrail hooks", async () => {
    const sessionNames: string[] = [];
    const toolNames: string[] = [];
    const permissionNames: string[] = [];
    const commandNames: string[] = [];
    const ctx: Record<string, unknown> = {
      location: { directory: "/tmp" },
      session: {
        hook: async (name: string) => {
          sessionNames.push(name);
          return { dispose: async () => {} };
        },
      },
      permission: {
        hook: async (name: string) => {
          permissionNames.push(name);
          return { dispose: async () => {} };
        },
      },
      tool: {
        hook: async (name: string) => {
          toolNames.push(name);
          return { dispose: async () => {} };
        },
        transform: async () => ({ dispose: async () => {} }),
      },
      command: {
        transform: async (callback: (editor: { add: (c: { name: string }) => void }) => void) => {
          callback({ add: (c: { name: string }) => commandNames.push(c.name) });
          return { dispose: async () => {} };
        },
        list: async () => [],
      },
      event: { subscribe: () => ({ [Symbol.asyncIterator]: async function* () {} }) },
      app: { version: "2.0.0" },
    };
    const mod = plugin as unknown as { setup: (c: unknown) => Promise<unknown> };
    const result = (await mod.setup(ctx)) as (() => Promise<void> | void) | undefined;
    for (const name of ["context", "compaction", "title", "experimental.idle", "idle"]) {
      expect(sessionNames).toContain(name);
    }
    // Auxiliary session.generate never runs the agent loop (/btw Q&A, /goal JSON judge,
    // cache warming): agent-loop constitution belongs on context, not generate.
    expect(sessionNames).not.toContain("generate");
    expect(permissionNames).toContain("evaluate");
    expect(toolNames).toContain("execute.before");
    expect(toolNames).toContain("execute.after");
    expect(commandNames).toContain("df-goal");
    if (typeof result === "function") {
      await result();
    }
  });
});
