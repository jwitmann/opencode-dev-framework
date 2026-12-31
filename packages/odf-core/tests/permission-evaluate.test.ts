import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../src/adapters/opencode/index";
import { getLocationState, openCodeLocationKey } from "../src/adapters/opencode/location-state";
import { clearConfigCache } from "../src/core/config";

const artifactReadCounts = vi.hoisted(() => ({
  count: 0,
  failArtifact: false,
  failLog: false,
  messages: [] as string[],
}));

// Counts pre-flight artifact-state reads (plan 33 WP-06.1): the wrapper
// calls through to the real implementation, so behavior is unchanged and
// the count proves eligible calls read once while ineligible calls skip.
vi.mock("../src/core/harness", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/harness")>();
  return {
    ...original,
    artifactStateFirst: async (...args: Parameters<typeof original.artifactStateFirst>) => {
      artifactReadCounts.count += 1;
      if (artifactReadCounts.failArtifact) {
        throw new Error("artifact read boom");
      }
      return original.artifactStateFirst(...args);
    },
  };
});

vi.mock("../src/core/logger", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/logger")>();
  return {
    ...original,
    createLogger: () => {
      const inner = original.createLogger() as (...a: unknown[]) => Promise<void>;
      return async (...args: unknown[]) => {
        if (artifactReadCounts.failLog) {
          throw new Error("log sink boom");
        }
        artifactReadCounts.messages.push(
          args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "),
        );
        return inner(...args);
      };
    },
  };
});

interface EvalEvent {
  sessionID: string;
  action: string;
  resources: string[];
  effect: string;
  message?: string;
  metadata?: Record<string, unknown>;
}

describe("Phase 25: permission.hook(evaluate) native layer", () => {
  let directory: string;
  let cleanup: (() => Promise<void> | void) | undefined;

  function writeConfig(body: string): void {
    writeFileSync(join(directory, ".opencode-dev-framework.yml"), body);
  }

  function standardConfig(): string {
    return 'profile: standard\nprotect:\n  - ".env*"\n';
  }

  function createMockCtx(sessionLocationDir?: string) {
    const permissionHooks = new Map<string, (event: never) => Promise<void> | void>();
    const toolHooks = new Map<string, (event: never) => Promise<void> | void>();
    const ctx = {
      location: {
        directory: sessionLocationDir ?? directory,
        ...(sessionLocationDir !== undefined ? { project: { directory } } : {}),
      },
      session: {
        hook: vi.fn(async () => ({ dispose: async () => {} })),
        prompt: vi.fn(),
        synthetic: vi.fn(),
      },
      permission: {
        hook: vi.fn(async (name: string, callback: (event: never) => Promise<void> | void) => {
          permissionHooks.set(name, callback);
          return { dispose: async () => {} };
        }),
      },
      tool: {
        hook: vi.fn(async (name: string, callback: (event: never) => Promise<void> | void) => {
          toolHooks.set(name, callback);
          return { dispose: async () => {} };
        }),
        transform: vi.fn(async (callback: (editor: { add: (t: unknown) => void }) => void) => {
          callback({ add: () => {} });
          return { dispose: async () => {} };
        }),
      },
      event: {
        subscribe: () => ({
          [Symbol.asyncIterator]: async function* () {},
        }),
      },
      app: { version: "2.0.26" },
    };
    return { ctx, permissionHooks, toolHooks };
  }

  async function setup(configBody: string, sessionLocationDir?: string) {
    writeConfig(configBody);
    const mocks = createMockCtx(sessionLocationDir);
    const mod = plugin as unknown as { setup: (c: unknown) => Promise<unknown> };
    cleanup = (await mod.setup(mocks.ctx)) as () => Promise<void> | void;
    const evaluate = mocks.permissionHooks.get("evaluate");
    expect(evaluate).toBeDefined();
    const executeBefore = mocks.toolHooks.get("execute.before");
    expect(executeBefore).toBeDefined();
    return {
      ...mocks,
      evaluateHook: evaluate as (event: EvalEvent) => Promise<void>,
      executeBeforeHook: executeBefore as (event: unknown) => Promise<unknown>,
    };
  }

  function makeEvent(over: Partial<EvalEvent> & { action: string }): EvalEvent {
    return {
      sessionID: "perm-s1",
      resources: [],
      effect: "allow",
      ...over,
    };
  }

  beforeEach(() => {
    clearConfigCache();
    artifactReadCounts.count = 0;
    artifactReadCounts.failArtifact = false;
    artifactReadCounts.failLog = false;
    artifactReadCounts.messages = [];
    directory = mkdtempSync(join(tmpdir(), "df-perm-"));
  });

  afterEach(async () => {
    if (cleanup) {
      await cleanup();
      cleanup = undefined;
    }
    clearConfigCache();
    rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("deny + message: protected-path edit is denied with a reason", async () => {
    const { evaluateHook } = await setup(standardConfig());
    const event = makeEvent({ action: "edit", resources: [".env.probe"] });
    await evaluateHook(event);
    expect(event.effect).toBe("deny");
    expect(event.message).toContain("protected path");
  });

  it("deny + message: dangerous shell command is denied with a reason", async () => {
    const { evaluateHook } = await setup(standardConfig());
    const event = makeEvent({ action: "shell", resources: ["rm -rf /tmp/x"] });
    await evaluateHook(event);
    expect(event.effect).toBe("deny");
    expect(event.message).toContain("rm -rf");
  });

  it("advisory warns but leaves the engine verdict untouched", async () => {
    const { evaluateHook } = await setup('profile: advisory\nprotect:\n  - ".env*"\n');
    const editEvent = makeEvent({ action: "edit", resources: [".env.probe"] });
    await evaluateHook(editEvent);
    expect(editEvent.effect).toBe("allow");
    expect(editEvent.message).toBeUndefined();
    const shellEvent = makeEvent({ action: "shell", resources: ["rm -rf /tmp/x"] });
    await evaluateHook(shellEvent);
    expect(shellEvent.effect).toBe("allow");
    expect(shellEvent.message).toBeUndefined();
  });

  it("allowed calls pass through untouched (engine default wins)", async () => {
    const { evaluateHook } = await setup(standardConfig());
    const editEvent = makeEvent({ action: "edit", resources: ["src/a.ts"] });
    await evaluateHook(editEvent);
    expect(editEvent.effect).toBe("allow");
    expect(editEvent.message).toBeUndefined();
    const shellEvent = makeEvent({ action: "shell", resources: ["echo hi"] });
    await evaluateHook(shellEvent);
    expect(shellEvent.effect).toBe("allow");
    expect(shellEvent.message).toBeUndefined();
  });

  it("never weakens enforcement: engine denies stay denied", async () => {
    const { evaluateHook } = await setup(standardConfig());
    const event = makeEvent({ action: "edit", resources: ["src/a.ts"], effect: "deny" });
    event.message = "host denied";
    await evaluateHook(event);
    expect(event.effect).toBe("deny");
    expect(event.message).toBe("host denied");
  });

  it("already-denied calls abstain even when guardrails would also deny (host message wins)", async () => {
    const { evaluateHook } = await setup(standardConfig());
    const event = makeEvent({ action: "edit", resources: [".env.probe"], effect: "deny" });
    event.message = "host denied this path";
    await evaluateHook(event);
    expect(event.effect).toBe("deny");
    expect(event.message).toBe("host denied this path");
  });

  it("unknown actions and empty resources abstain", async () => {
    const { evaluateHook } = await setup(standardConfig());
    const unknown = makeEvent({ action: "read", resources: ["src/a.ts"] });
    await evaluateHook(unknown);
    expect(unknown.effect).toBe("allow");
    expect(unknown.message).toBeUndefined();
    const empty = makeEvent({ action: "edit", resources: [] });
    await evaluateHook(empty);
    expect(empty.effect).toBe("allow");
    expect(empty.message).toBeUndefined();
  });

  it("off profile is a no-op", async () => {
    const { evaluateHook } = await setup("profile: off\n");
    const event = makeEvent({ action: "edit", resources: [".env.probe"] });
    await evaluateHook(event);
    expect(event.effect).toBe("allow");
    expect(event.message).toBeUndefined();
  });

  it("preflight pending denies edits (mirrors execute.before)", async () => {
    const { evaluateHook } = await setup(
      'profile: standard\npreflight:\n  - "Review the diff before editing"\n',
    );
    const event = makeEvent({ action: "edit", resources: ["src/a.ts"] });
    await evaluateHook(event);
    expect(event.effect).toBe("deny");
    expect(event.message).toContain("pre-flight");
  });

  it("preflight skips the artifact read for ineligible calls (plan 33 WP-06.1)", async () => {
    const { evaluateHook } = await setup(
      'profile: standard\npreflight:\n  - "Review the diff before editing"\n',
    );
    // Read-only actions never reach the pre-flight read.
    artifactReadCounts.count = 0;
    const read = makeEvent({ action: "read", resources: ["src/a.ts"] });
    await evaluateHook(read);
    expect(read.effect).toBe("allow");
    expect(artifactReadCounts.count).toBe(0);
    // The artifact itself stays writable without reading the old artifact.
    artifactReadCounts.count = 0;
    const artifact = makeEvent({ action: "edit", resources: [".dev-framework/preflight.md"] });
    await evaluateHook(artifact);
    expect(artifact.effect).toBe("allow");
    expect(artifactReadCounts.count).toBe(0);
    // A real edit reads once and denies while the artifact is missing.
    artifactReadCounts.count = 0;
    const edit = makeEvent({ action: "edit", resources: ["src/a.ts"] });
    await evaluateHook(edit);
    expect(edit.effect).toBe("deny");
    expect(artifactReadCounts.count).toBe(1);
  });

  it("stale hook after teardown is a no-op (never denies)", async () => {
    const { evaluateHook } = await setup(standardConfig());
    if (cleanup) {
      await cleanup();
      cleanup = undefined;
    }
    const event = makeEvent({ action: "edit", resources: [".env.probe"] });
    await expect(evaluateHook(event)).resolves.toBeUndefined();
    expect(event.effect).toBe("allow");
    expect(event.message).toBeUndefined();
  });

  it("checks every resource in a multi-target edit and every segment in shell", async () => {
    const { evaluateHook } = await setup(standardConfig());
    const multiEdit = makeEvent({
      action: "edit",
      resources: ["src/safe.ts", ".env.production"],
    });
    await evaluateHook(multiEdit);
    expect(multiEdit.effect).toBe("deny");
    expect(multiEdit.message).toContain("protected path");

    const multiShell = makeEvent({
      action: "shell",
      resources: ["echo safe", "rm -rf /tmp/odf-danger"],
    });
    await evaluateHook(multiShell);
    expect(multiShell.effect).toBe("deny");
  });

  it("preflight exempts only the artifact target, never a mixed batch", async () => {
    const { evaluateHook } = await setup(
      'profile: standard\npreflight:\n  - "Review the diff before editing"\n',
    );
    const mixed = makeEvent({
      action: "edit",
      resources: [".dev-framework/preflight.md", "src/a.ts"],
    });
    await evaluateHook(mixed);
    expect(mixed.effect).toBe("deny");

    const artifactOnly = makeEvent({
      action: "edit",
      resources: [".dev-framework/preflight.md"],
    });
    await evaluateHook(artifactOnly);
    expect(artifactOnly.effect).toBe("allow");
  });

  it("abstains on directory resources such as worktree_create/worktree_remove asserts", async () => {
    const { evaluateHook } = await setup(
      'profile: standard\npreflight:\n  - "Review the diff before editing"\n',
    );
    // worktree_create asserts action:"edit" with resources:["."] (project dir).
    const worktreeCreate = makeEvent({ action: "edit", resources: ["."] });
    await evaluateHook(worktreeCreate);
    expect(worktreeCreate.effect).toBe("allow");

    const subDir = join(directory, "worktrees", "w1");
    mkdirSync(subDir, { recursive: true });
    const worktreeRemove = makeEvent({
      action: "edit",
      resources: [subDir],
    });
    await evaluateHook(worktreeRemove);
    expect(worktreeRemove.effect).toBe("allow");
  });

  it("preflight exemption reaches root preflight artifact via .. from a subdirectory session", async () => {
    const sessionDir = join(directory, "packages", "sub");
    mkdirSync(sessionDir, { recursive: true });
    const { evaluateHook } = await setup(
      'profile: standard\npreflight:\n  - "Review the diff before editing"\n',
      sessionDir,
    );
    // Relative to packages/sub, "../../.dev-framework/preflight.md" IS the root artifact.
    const rootArtifact = makeEvent({
      action: "edit",
      resources: ["../../.dev-framework/preflight.md"],
    });
    await evaluateHook(rootArtifact);
    expect(rootArtifact.effect).toBe("allow");

    // A normal sibling source file in that session is still preflight-blocked.
    const siblingSource = makeEvent({
      action: "edit",
      resources: ["./a.ts"],
    });
    await evaluateHook(siblingSource);
    expect(siblingSource.effect).toBe("deny");
  });

  it("matches relative resources resolved against the session's location directory", async () => {
    const sessionDir = join(directory, "packages", "sub");
    mkdirSync(sessionDir, { recursive: true });
    const { evaluateHook } = await setup(
      'profile: standard\nprotect:\n  - "packages/sub/.secret"\n',
      sessionDir,
    );
    const relativeResource = makeEvent({
      action: "edit",
      resources: [".secret"],
    });
    await evaluateHook(relativeResource);
    expect(relativeResource.effect).toBe("deny");
  });

  it("never rejects into the host, even when error-path logging also fails", async () => {
    const preflight = 'profile: standard\npreflight:\n  - "Check"\n';
    const { evaluateHook } = await setup(preflight);
    artifactReadCounts.failArtifact = true;
    artifactReadCounts.failLog = true;
    const standardEvent = makeEvent({ action: "edit", resources: ["src/a.ts"] });
    await expect(evaluateHook(standardEvent)).resolves.toBeUndefined();
    expect(standardEvent.effect).toBe("deny");
    expect(standardEvent.message).toContain("guard error");

    await cleanup?.();
    cleanup = undefined;
    artifactReadCounts.failArtifact = false;
    artifactReadCounts.failLog = false;
    clearConfigCache();
    const advisory = await setup('profile: advisory\npreflight:\n  - "Check"\n');
    artifactReadCounts.failArtifact = true;
    artifactReadCounts.failLog = true;
    const advisoryEvent = makeEvent({ action: "edit", resources: ["src/a.ts"] });
    await expect(advisory.evaluateHook(advisoryEvent)).resolves.toBeUndefined();
    expect(advisoryEvent.effect).toBe("allow");
  });

  it("contains an outer permission hook error without rejecting into the host", async () => {
    const { evaluateHook } = await setup(standardConfig());
    const state = getLocationState(openCodeLocationKey({ directory }));
    expect(state).toBeDefined();
    if (state === undefined) return;
    const original = Object.getOwnPropertyDescriptor(state, "config");
    Object.defineProperty(state, "config", {
      configurable: true,
      get() {
        throw new Error("config access boom");
      },
    });
    try {
      const event = makeEvent({ action: "edit", resources: ["src/a.ts"] });
      await expect(evaluateHook(event)).resolves.toBeUndefined();
      expect(event.effect).toBe("allow");
      expect(artifactReadCounts.messages.join("\n")).toContain(
        "permission.evaluate outer guard contained an error: config access boom",
      );
    } finally {
      if (original !== undefined) Object.defineProperty(state, "config", original);
    }
  });

  it("execute.before guard checks every target path in a multi-file patch", async () => {
    const { executeBeforeHook } = await setup(standardConfig());
    const patchText = [
      "*** Begin Patch",
      "*** Update File: src/safe.ts",
      "@@",
      "-a",
      "+b",
      "*** Update File: .env.local",
      "@@",
      "-a",
      "+b",
      "*** End Patch",
      "",
    ].join("\n");
    await expect(
      executeBeforeHook({
        tool: "patch",
        sessionID: "perm-patch",
        input: { patchText },
      }),
    ).rejects.toThrow(/protected path/);
  });

  it("shell redirects resolve against the session's Location directory at both guard layers", async () => {
    const sessionDir = join(directory, "packages", "sub");
    mkdirSync(sessionDir, { recursive: true });
    const { evaluateHook, executeBeforeHook } = await setup(
      'profile: standard\nprotect:\n  - "packages/sub/.secret"\n',
      sessionDir,
    );
    const event = makeEvent({ action: "shell", resources: ["echo x > .secret"] });
    await evaluateHook(event);
    expect(event.effect).toBe("deny");
    await expect(
      executeBeforeHook({
        tool: "bash",
        sessionID: "perm-shell-sub",
        input: { command: "echo x > .secret" },
      }),
    ).rejects.toThrow(/protected path/);
  });

  it("resolves execute.before edit targets against the Location directory", async () => {
    const sessionDir = join(directory, "packages", "sub");
    mkdirSync(sessionDir, { recursive: true });
    const { executeBeforeHook } = await setup(
      'profile: standard\nprotect:\n  - "packages/sub/.secret"\n',
      sessionDir,
    );
    await expect(
      executeBeforeHook({
        tool: "edit",
        sessionID: "perm-edit-sub-loc",
        input: { path: ".secret" },
      }),
    ).rejects.toThrow(/protected path/);
  });

  it("resolves relative edit resources against the Location directory only (file/directory collision)", async () => {
    const sessionDir = join(directory, "packages", "sub");
    mkdirSync(join(directory, "foo"), { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "foo"), "export {};\n", "utf8");
    const { evaluateHook } = await setup(
      'profile: standard\nprotect:\n  - "packages/sub/foo"\n',
      sessionDir,
    );
    const event = makeEvent({ action: "edit", resources: ["foo"] });
    await evaluateHook(event);
    expect(event.effect).toBe("deny");
    expect(event.message).toContain("protected path");
  });

  it("does not deny a subdirectory file for a root-anchored pattern that only matches the root base", async () => {
    const sessionDir = join(directory, "packages", "sub");
    mkdirSync(sessionDir, { recursive: true });
    const { evaluateHook } = await setup(
      'profile: standard\nprotect:\n  - "secrets/**"\n',
      sessionDir,
    );
    const event = makeEvent({ action: "edit", resources: ["secrets/x.ts"] });
    await evaluateHook(event);
    expect(event.effect).toBe("allow");
    expect(event.message).toBeUndefined();
  });
});
