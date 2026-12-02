import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../src/adapters/opencode/index";
import { clearConfigCache } from "../src/core/config";
import { installTemplates } from "../src/core/installer";
import { resetRegistry } from "../src/core/registry";
import { readRuntimeStatus } from "../src/core/runtime-status";

describe("startup template-drift mention (plan 20)", () => {
  let directory: string;
  let setupOutcome: "not-run" | "succeeded" | "failed";

  beforeEach(() => {
    clearConfigCache();
    resetRegistry();
    setupOutcome = "not-run";
    directory = mkdtempSync(join(tmpdir(), "df-startup-"));
    writeFileSync(join(directory, ".opencode-dev-framework.yml"), "profile: standard\n");
  });

  async function cleanupFixture(
    outcome: "not-run" | "succeeded" | "failed",
    dependencies: {
      readStatus?: typeof readRuntimeStatus;
      remove?: (directory: string) => void;
    } = {},
  ): Promise<void> {
    const readStatus = dependencies.readStatus ?? readRuntimeStatus;
    const remove =
      dependencies.remove ??
      ((directory: string) => rmSync(directory, { recursive: true, force: true }));
    try {
      if (outcome === "succeeded") {
        // Plugin setup stamps runtime status fire-and-forget. Wait for the
        // actual snapshot write before deleting the fixture; an arbitrary
        // sleep would only hide this race on faster machines.
        await vi.waitFor(async () => {
          expect(await readStatus(directory)).not.toBeNull();
        });
      } else if (outcome === "failed") {
        // A setup failure after the stamp must not hide the original error
        // behind a cleanup timeout. Bound this best-effort wait, then bound
        // removal retries below as well.
        try {
          await vi.waitFor(
            async () => {
              expect(await readStatus(directory)).not.toBeNull();
            },
            { timeout: 100, interval: 5 },
          );
        } catch {
          // Preserve the setup failure; cleanup below remains best-effort.
        }
      }
    } finally {
      if (outcome === "failed") {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            remove(directory);
            break;
          } catch (error) {
            if ((error as { code?: unknown }).code !== "ENOTEMPTY" || attempt === 2) {
              // Never replace the actionable setup error with a cleanup error.
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
      } else {
        remove(directory);
      }
    }
  }

  afterEach(async () => {
    clearConfigCache();
    resetRegistry();
    try {
      await cleanupFixture(setupOutcome);
    } finally {
      vi.restoreAllMocks();
    }
  });

  function createMockCtx() {
    const sessionHooks = new Map<string, (event: never) => Promise<void> | void>();
    const makeRegistration = () => ({ dispose: vi.fn(async () => {}) });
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
      permission: {
        hook: vi.fn(async () => makeRegistration()),
      },
      tool: {
        hook: vi.fn(async () => makeRegistration()),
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
          [Symbol.asyncIterator]: async function* () {},
        }),
      },
      app: { version: "2.0.18" },
    };
    return { ctx, sessionHooks };
  }

  async function runSetup(ctx: unknown): Promise<void> {
    const mod = plugin as unknown as { setup: (c: unknown) => Promise<unknown> };
    try {
      await mod.setup(ctx);
      setupOutcome = "succeeded";
    } catch (error) {
      setupOutcome = "failed";
      throw error;
    }
  }

  async function contextHook() {
    const { ctx, sessionHooks } = createMockCtx();
    await runSetup(ctx);
    const hook = sessionHooks.get("context");
    expect(hook).toBeDefined();
    return hook as (event: unknown) => Promise<void>;
  }

  function mentionParts(system: { type: string; text: string }[]): string[] {
    return system.filter((p) => p.text.includes("dev_framework_update")).map((p) => p.text);
  }

  it("mentions once on first sighting of a drifted tree", async () => {
    await installTemplates(directory, { skipExisting: true });
    // Drift it: remove all but one shipped file, so the rest read as add.
    const { listTemplateFiles } = await import("../src/core/installer");
    const all = await listTemplateFiles();
    const { rm } = await import("node:fs/promises");
    for (const name of all.slice(1)) {
      await rm(join(directory, name));
    }
    const hook = await contextHook();
    const system: { type: string; text: string }[] = [];
    await hook({ system, sessionID: "startup-s1" });
    const first = mentionParts(system);
    expect(first).toHaveLength(1);
    expect(first[0]).toContain("to add");

    // Second turn of the same session mentions nothing new.
    await hook({ system, sessionID: "startup-s1" });
    expect(mentionParts(system)).toHaveLength(1);
  });

  it("mentions again for a new session", async () => {
    await installTemplates(directory, { skipExisting: true });
    const { listTemplateFiles } = await import("../src/core/installer");
    const all = await listTemplateFiles();
    const { rm } = await import("node:fs/promises");
    for (const name of all.slice(1)) {
      await rm(join(directory, name));
    }
    const hook = await contextHook();
    const first: { type: string; text: string }[] = [];
    await hook({ system: first, sessionID: "startup-s2" });
    expect(mentionParts(first)).toHaveLength(1);
    const second: { type: string; text: string }[] = [];
    await hook({ system: second, sessionID: "startup-s3" });
    expect(mentionParts(second)).toHaveLength(1);
  });

  it("stays silent on a current tree", async () => {
    await installTemplates(directory, { skipExisting: true });
    const hook = await contextHook();
    const system: { type: string; text: string }[] = [];
    await hook({ system, sessionID: "startup-s4" });
    expect(mentionParts(system)).toHaveLength(0);
  });

  it("preserves a post-stamp setup rejection through best-effort cleanup", async () => {
    const { ctx } = createMockCtx();
    const failure = new Error("execute hook registration failed");
    // The runtime stamp is scheduled before execute.before/after registration.
    // Rejecting here exercises the bounded rejected-setup cleanup path.
    ctx.tool.hook.mockRejectedValue(failure);
    await expect(runSetup(ctx)).rejects.toBe(failure);
  });

  it("bounds rejected-setup snapshot timeouts and ENOTEMPTY retries", async () => {
    let reads = 0;
    const readStatus = async () => {
      reads += 1;
      return null;
    };
    const notEmpty = () => Object.assign(new Error("simulated ENOTEMPTY"), { code: "ENOTEMPTY" });
    let attempts = 0;
    await cleanupFixture("failed", {
      readStatus,
      remove: () => {
        attempts += 1;
        if (attempts < 3) throw notEmpty();
      },
    });
    // The absent snapshot forced the bounded wait, and two failures forced
    // the third, successful removal attempt.
    expect(reads).toBeGreaterThan(1);
    expect(attempts).toBe(3);

    let finalAttempts = 0;
    await expect(
      cleanupFixture("failed", {
        readStatus,
        remove: () => {
          finalAttempts += 1;
          throw notEmpty();
        },
      }),
    ).resolves.toBeUndefined();
    // Persistent removal failure is still bounded and never replaces the
    // original setup rejection with a cleanup error.
    expect(finalAttempts).toBe(3);
  });

  it("stays silent on an empty tree (no /df-init nag)", async () => {
    const hook = await contextHook();
    const system: { type: string; text: string }[] = [];
    await hook({ system, sessionID: "startup-s5" });
    expect(mentionParts(system)).toHaveLength(0);
  });
});
