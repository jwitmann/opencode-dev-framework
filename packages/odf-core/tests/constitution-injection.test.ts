import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../src/adapters/opencode/index";
import { clearConfigCache } from "../src/core/config";
import { drainRuntimeStatusWrites } from "../src/core/runtime-status";

describe("constitution injection on context and compaction hooks", () => {
  let directory: string;

  beforeEach(() => {
    clearConfigCache();
    directory = mkdtempSync(join(tmpdir(), "df-constitution-"));
    writeFileSync(join(directory, ".opencode-dev-framework.yml"), "profile: standard\n");
  });

  afterEach(async () => {
    clearConfigCache();
    await drainRuntimeStatusWrites();
    rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function createMockCtx() {
    const sessionHooks = new Map<string, (event: never) => Promise<void> | void>();
    const toolHooks = new Map<string, (event: never) => Promise<void> | void>();
    const disposers: Array<{ dispose: () => Promise<void> }> = [];
    const makeRegistration = () => {
      const registration = { dispose: vi.fn(async () => {}) };
      disposers.push(registration);
      return registration;
    };
    const ctx = {
      location: { directory },
      session: {
        hook: vi.fn(async (name: string, callback: (event: never) => Promise<void> | void) => {
          sessionHooks.set(name, callback);
          return makeRegistration();
        }),
        prompt: vi.fn(),
        synthetic: vi.fn(),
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
      event: {
        subscribe: () => ({
          [Symbol.asyncIterator]: async function* () {},
        }),
      },
      app: { version: "2.0.26" },
    };
    return { ctx, sessionHooks, toolHooks, disposers };
  }

  it("registers context, compaction, experimental.idle (+ inert idle key) and execute.before hooks (no generate/title)", async () => {
    const { ctx, sessionHooks, toolHooks } = createMockCtx();
    const mod = plugin as unknown as { setup: (c: unknown) => Promise<unknown> };

    const cleanup = (await mod.setup(ctx)) as () => Promise<void> | void;
    expect(typeof cleanup).toBe("function");

    for (const name of ["context", "compaction", "experimental.idle", "idle"]) {
      expect(sessionHooks.has(name), `session hook ${name} registered`).toBe(true);
    }
    expect(sessionHooks.has("generate")).toBe(false);
    expect(sessionHooks.has("title")).toBe(false);
    expect(toolHooks.has("execute.before")).toBe(true);

    await cleanup();
  });

  it("injects the constitution into compaction system prompts exactly once", async () => {
    const { ctx, sessionHooks } = createMockCtx();
    const mod = plugin as unknown as { setup: (c: unknown) => Promise<unknown> };

    const cleanup = (await mod.setup(ctx)) as () => Promise<void> | void;
    const compactionHook = sessionHooks.get("compaction");
    expect(compactionHook).toBeDefined();

    const event = { system: [{ type: "text", text: "hello" }] };
    await (compactionHook as (event: unknown) => Promise<void>)(event);
    expect(event.system).toHaveLength(2);
    expect(event.system[1].text).toContain("Activation Gate");

    // Second call with the same event is idempotent — no duplicate injection.
    await (compactionHook as (event: unknown) => Promise<void>)(event);
    expect(event.system).toHaveLength(2);

    await cleanup();
  });

  it("injects constitution on context requests while never registering generate/title hooks", async () => {
    const { ctx, sessionHooks } = createMockCtx();
    const mod = plugin as unknown as { setup: (c: unknown) => Promise<unknown> };

    const cleanup = (await mod.setup(ctx)) as () => Promise<void> | void;
    expect(sessionHooks.has("generate")).toBe(false);
    expect(sessionHooks.has("title")).toBe(false);
    const contextHook = sessionHooks.get("context") as (event: unknown) => Promise<void>;
    const primaryEvent = {
      sessionID: "ses_test",
      messages: [],
      system: [{ type: "text", text: "base" }],
    };
    await contextHook(primaryEvent);
    expect(primaryEvent.system.some((part) => part.text.includes("Activation Gate"))).toBe(true);

    await cleanup();
  });

  it("skips compaction injection when profile is off", async () => {
    writeFileSync(join(directory, ".opencode-dev-framework.yml"), "profile: off\n");
    clearConfigCache();
    const { ctx, sessionHooks } = createMockCtx();
    const mod = plugin as unknown as { setup: (c: unknown) => Promise<unknown> };

    const cleanup = (await mod.setup(ctx)) as () => Promise<void> | void;
    const compactionHook = sessionHooks.get("compaction");
    expect(compactionHook).toBeDefined();

    const event = { system: [{ type: "text", text: "hello" }] };
    await (compactionHook as (event: unknown) => Promise<void>)(event);
    expect(event.system).toHaveLength(1);
    expect(event.system[0].text).toBe("hello");

    await cleanup();
  });
});
