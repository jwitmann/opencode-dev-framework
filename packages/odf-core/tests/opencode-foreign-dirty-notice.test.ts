import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../src/adapters/opencode/index";
import { findLiveStateForDirectory } from "../src/adapters/opencode/location-state";
import { clearConfigCache } from "../src/core/config";
import { renderStatus } from "../src/core/format-status";

const host = vi.hoisted(() => ({
  calls: [] as string[][],
  gitFiles: [".gitignore"],
}));

vi.mock("../src/core/host", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/host")>();
  const runCommand: typeof original.runCommand = async (command) => {
    host.calls.push(command);
    if (command[0] === "git") {
      return {
        stdout: host.gitFiles.map((file) => ` M ${file}`).join("\n"),
        stderr: "",
        exitCode: 0,
        timedOut: false,
      };
    }
    return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
  };
  return { ...original, runCommand };
});

type Cleanup = () => Promise<void> | void;
type Hook = (event: unknown) => Promise<void> | void;

describe("OpenCode foreign dirty-tree notice", () => {
  let directory: string;
  let cleanup: Cleanup | undefined;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "df-opencode-notice-"));
    host.calls = [];
    host.gitFiles = [".gitignore"];
    writeFileSync(join(directory, ".gitignore"), "scratch/\n");
    writeFileSync(
      join(directory, ".opencode-dev-framework.yml"),
      `profile: standard
commands:
  typecheck: "true"
gate:
  run_typecheck: true
  run_tests: false
  block_on_failure: true
`,
    );
    clearConfigCache();
  });

  afterEach(async () => {
    if (cleanup !== undefined) await cleanup();
    cleanup = undefined;
    clearConfigCache();
    rmSync(directory, { recursive: true, force: true });
  });

  async function setup() {
    const sessionHooks = new Map<string, Hook>();
    const toolHooks = new Map<string, Hook>();
    const events: unknown[] = [];
    let wake: (() => void) | undefined;
    const synthetic = vi.fn(async () => ({}));
    const prompt = vi.fn(async () => ({}));
    const ctx = {
      location: { directory },
      session: {
        hook: async (name: string, callback: Hook) => {
          sessionHooks.set(name, callback);
          return { dispose: async () => {} };
        },
        synthetic,
        prompt,
      },
      permission: { hook: async () => ({ dispose: async () => {} }) },
      tool: {
        hook: async (name: string, callback: Hook) => {
          toolHooks.set(name, callback);
          return { dispose: async () => {} };
        },
        transform: async () => ({ dispose: async () => {} }),
      },
      command: {
        transform: async () => ({ dispose: async () => {} }),
        list: async () => [],
      },
      event: {
        subscribe: ({ signal }: { signal?: AbortSignal }) => ({
          [Symbol.asyncIterator]: async function* () {
            while (signal?.aborted !== true) {
              const event = events.shift();
              if (event !== undefined) {
                yield event;
                continue;
              }
              await new Promise<void>((resolve) => {
                wake = resolve;
                signal?.addEventListener("abort", resolve, { once: true });
              });
            }
          },
        }),
      },
      app: { version: "2.0.26" },
    };
    const mod = plugin as unknown as { setup: (context: unknown) => Promise<Cleanup> };
    cleanup = await mod.setup(ctx);

    const emit = async (event: unknown) => {
      events.push(event);
      wake?.();
      await new Promise((resolve) => setTimeout(resolve, 10));
    };
    return { sessionHooks, toolHooks, synthetic, prompt, emit };
  }

  async function createSession(emit: (event: unknown) => Promise<void>, sessionID: string) {
    await emit({ type: "session.created", data: { info: { id: sessionID } } });
    expect(findLiveStateForDirectory(directory)?.sessionActivity.has(sessionID)).toBe(true);
  }

  it("notifies a neutral-tool session without continuation and exposes status", async () => {
    const h = await setup();
    await createSession(h.emit, "clean-session");
    await h.toolHooks.get("execute.before")?.({
      tool: "read",
      sessionID: "clean-session",
      input: { filePath: join(directory, ".gitignore") },
    });
    await h.toolHooks.get("execute.before")?.({
      tool: "dev_framework_verify",
      sessionID: "clean-session",
      input: {},
    });

    await h.sessionHooks.get("experimental.idle")?.({ sessionID: "clean-session", background: [] });

    expect(h.synthetic).not.toHaveBeenCalled();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(host.calls.some((command) => command[0] === "true")).toBe(false);
    const state = findLiveStateForDirectory(directory);
    if (state === undefined) throw new Error("expected live OpenCode state");
    expect(state.lastNotice?.changedFiles).toEqual([".gitignore"]);
    expect(state.blockCounts.size).toBe(0);
    expect(renderStatus(state.config, state)).toContain("Last dirty-tree notice");
  });

  it("keeps the full gate for shell activity without a filesystem event", async () => {
    const h = await setup();
    await createSession(h.emit, "shell-session");
    await h.toolHooks.get("execute.before")?.({
      tool: "bash",
      sessionID: "shell-session",
      input: { command: "printf change > .gitignore" },
    });

    await h.sessionHooks.get("experimental.idle")?.({ sessionID: "shell-session", background: [] });

    expect(h.synthetic).toHaveBeenCalledTimes(1);
    expect(findLiveStateForDirectory(directory)?.lastNotice).toBeUndefined();
    expect(findLiveStateForDirectory(directory)?.blockCounts.get("shell-session")).toBe(1);
  });

  it("does not mistake a pre-existing session for observed-from-start", async () => {
    const h = await setup();
    await h.sessionHooks.get("experimental.idle")?.({ sessionID: "old-session", background: [] });

    expect(h.synthetic).toHaveBeenCalledTimes(1);
    expect(findLiveStateForDirectory(directory)?.lastNotice).toBeUndefined();
  });
});
