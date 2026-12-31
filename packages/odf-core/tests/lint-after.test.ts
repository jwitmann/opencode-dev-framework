import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../src/adapters/opencode/index";
import { clearConfigCache } from "../src/core/config";

const lintControl = vi.hoisted(() => ({ failLintFor: "" as string }));

vi.mock("../src/core/lint", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/lint")>();
  return {
    ...original,
    lintFile: async (
      run: Parameters<typeof original.lintFile>[0],
      config: Parameters<typeof original.lintFile>[1],
      filePath: string,
      options: Parameters<typeof original.lintFile>[3],
    ) => {
      if (lintControl.failLintFor !== "" && filePath === lintControl.failLintFor) {
        throw new Error("lint engine boom");
      }
      return original.lintFile(run, config, filePath, options);
    },
  };
});

describe("Phase 24: per-edit lint via tool.hook(execute.after)", () => {
  let directory: string;
  let cleanup: (() => Promise<void> | void) | undefined;

  /** Lint command writes a marker file: observable proof the linter ran. */
  function markerPath(): string {
    return join(directory, "lint-marker");
  }

  function writeConfig(profile = "standard", lintCommand?: string): void {
    writeFileSync(
      join(directory, ".opencode-dev-framework.yml"),
      `profile: ${profile}\ncommands:\n  lint: "${lintCommand ?? `touch ${markerPath()}`}"\n`,
    );
  }

  function createMockCtx(locationDirectory = directory, projectDirectory?: string) {
    const sessionHooks = new Map<string, (event: never) => Promise<void> | void>();
    const toolHooks = new Map<string, (event: never) => Promise<void> | void>();
    const addedTools = new Map<
      string,
      { execute: (input: unknown) => Promise<{ content: string }> }
    >();
    const disposers: Array<{ dispose: () => Promise<void> }> = [];
    const makeRegistration = () => {
      const registration = { dispose: vi.fn(async () => {}) };
      disposers.push(registration);
      return registration;
    };
    const ctx = {
      location: {
        directory: locationDirectory,
        ...(projectDirectory !== undefined
          ? { project: { directory: projectDirectory, id: "proj-1", canonical: projectDirectory } }
          : {}),
      },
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
          callback({
            add: (t: { name: string; execute: (input: unknown) => Promise<{ content: string }> }) =>
              addedTools.set(t.name, t),
          });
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
    return { ctx, sessionHooks, toolHooks, addedTools, disposers };
  }

  async function setup(
    profile = "standard",
    lintCommand?: string,
    location?: { directory: string; project: string },
  ) {
    writeConfig(profile, lintCommand);
    const mocks = createMockCtx(location?.directory, location?.project);
    const mod = plugin as unknown as { setup: (c: unknown) => Promise<unknown> };
    cleanup = (await mod.setup(mocks.ctx)) as () => Promise<void> | void;
    const after = mocks.toolHooks.get("execute.after");
    expect(after).toBeDefined();
    return { ...mocks, afterHook: after as (event: unknown) => Promise<void> };
  }

  async function statusContent(
    addedTools: Map<string, { execute: (input: unknown) => Promise<{ content: string }> }>,
  ): Promise<string> {
    const tool = addedTools.get("dev_framework_status");
    expect(tool).toBeDefined();
    if (tool === undefined) throw new Error("dev_framework_status tool not registered");
    const result = await tool.execute({ directory });
    return result.content;
  }

  beforeEach(() => {
    clearConfigCache();
    lintControl.failLintFor = "";
    directory = mkdtempSync(join(tmpdir(), "df-lint-after-"));
  });

  afterEach(async () => {
    if (cleanup) {
      await cleanup();
      cleanup = undefined;
    }
    clearConfigCache();
    // CI runners can still be settling spawned lint processes when cleanup
    // runs — retry the recursive remove instead of failing the suite.
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
    vi.restoreAllMocks();
  });

  it("edit→lint: completed edit tracks the file and runs the linter", async () => {
    const { afterHook, addedTools } = await setup();
    // A completed edit leaves a real file behind — ghosts are skipped.
    mkdirSync(join(directory, "src"), { recursive: true });
    writeFileSync(join(directory, "src", "a.ts"), "export {};\n", "utf8");
    await afterHook({
      tool: "edit",
      sessionID: "lint-after-s1",
      agent: "build",
      messageID: "m1",
      id: "call-1",
      input: { filePath: "src/a.ts" },
      status: "completed",
      result: { data: {}, metadata: {} },
    });
    // Linter ran (marker written by the `touch` lint command).
    expect(existsSync(markerPath())).toBe(true);
    // File tracked for the gate.
    expect(await statusContent(addedTools)).toContain("src/a.ts");
  });

  it("read→skip: read-only tools neither track nor lint", async () => {
    const { afterHook, addedTools } = await setup();
    await afterHook({
      tool: "read",
      sessionID: "lint-after-s2",
      agent: "build",
      messageID: "m1",
      id: "call-1",
      input: { path: "src/a.ts" },
      status: "completed",
      result: { data: {}, metadata: {} },
    });
    expect(existsSync(markerPath())).toBe(false);
    expect(await statusContent(addedTools)).not.toContain("src/a.ts");
  });

  it("error→track-only: failed edits track without linting", async () => {
    const { afterHook, addedTools } = await setup();
    await afterHook({
      tool: "edit",
      sessionID: "lint-after-s3",
      agent: "build",
      messageID: "m1",
      id: "call-1",
      input: { filePath: "src/b.ts" },
      status: "error",
      error: { message: "boom", data: {} },
    });
    expect(existsSync(markerPath())).toBe(false);
    expect(await statusContent(addedTools)).toContain("src/b.ts");
  });

  it("off profile is a no-op (no track, no lint)", async () => {
    const { afterHook, addedTools } = await setup("off");
    await afterHook({
      tool: "edit",
      sessionID: "lint-after-s4",
      agent: "build",
      messageID: "m1",
      id: "call-1",
      input: { filePath: "src/c.ts" },
      status: "completed",
      result: { data: {}, metadata: {} },
    });
    expect(existsSync(markerPath())).toBe(false);
    expect(await statusContent(addedTools)).not.toContain("src/c.ts");
  });

  it("stale hook after teardown is a no-op (no double-lint)", async () => {
    const { afterHook } = await setup();
    if (cleanup) {
      await cleanup();
      cleanup = undefined;
    }
    await expect(
      afterHook({
        tool: "edit",
        sessionID: "lint-after-s5",
        agent: "build",
        messageID: "m1",
        id: "call-1",
        input: { filePath: "src/d.ts" },
        status: "completed",
        result: { data: {}, metadata: {} },
      }),
    ).resolves.toBeUndefined();
    expect(existsSync(markerPath())).toBe(false);
  });

  it("skips events with no extractable file path", async () => {
    const { afterHook, addedTools } = await setup();
    await afterHook({
      tool: "bash",
      sessionID: "lint-after-s6",
      agent: "build",
      messageID: "m1",
      id: "call-1",
      input: { command: "echo hi" },
      status: "completed",
      result: { data: {}, metadata: {} },
    });
    expect(existsSync(markerPath())).toBe(false);
    expect(await statusContent(addedTools)).toContain("Changed files tracked: 0");
  });

  it("patch: completed patch tracks and lints every file target in patchText", async () => {
    const logPath = join(directory, "lint-log.txt");
    const recorder = join(directory, "lint-recorder.mjs");
    writeFileSync(
      recorder,
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(logPath)}, process.argv[2] + "\\n");\n`,
      "utf8",
    );
    const { afterHook, addedTools } = await setup("standard", `node ${recorder} {file}`);
    mkdirSync(join(directory, "src"), { recursive: true });
    writeFileSync(join(directory, "src", "patch-a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(join(directory, "src", "patch-b.ts"), "export const b = 1;\n", "utf8");

    await afterHook({
      tool: "patch",
      sessionID: "lint-after-patch",
      agent: "build",
      messageID: "m1",
      id: "call-patch",
      input: {
        patchText: [
          "*** Begin Patch",
          "*** Update File: src/patch-a.ts",
          "@@",
          "-old",
          "+new",
          "*** Update File: src/patch-b.ts",
          "@@",
          "-old",
          "+new",
          "*** End Patch",
          "",
        ].join("\n"),
      },
      status: "completed",
      result: {},
    });

    expect(await statusContent(addedTools)).toContain("src/patch-a.ts");
    expect(await statusContent(addedTools)).toContain("src/patch-b.ts");
    const logged = readFileSync(logPath, "utf8").trim().split("\n");
    expect(logged.sort()).toEqual(["src/patch-a.ts", "src/patch-b.ts"].sort());
  });

  it("never rejects into the host when per-edit lint throws after a landed edit", async () => {
    const { afterHook, addedTools } = await setup();
    mkdirSync(join(directory, "src"), { recursive: true });
    writeFileSync(join(directory, "src", "a.ts"), "export {};\n", "utf8");
    lintControl.failLintFor = "src/a.ts";
    await expect(
      afterHook({
        tool: "edit",
        sessionID: "lint-after-throw",
        agent: "build",
        messageID: "m1",
        id: "call-throw",
        input: { filePath: "src/a.ts" },
        status: "completed",
        result: {},
      }),
    ).resolves.toBeUndefined();
    expect(await statusContent(addedTools)).toContain("src/a.ts");
  });

  it("keeps linting remaining patch files when one file's lint throws", async () => {
    const { afterHook, addedTools } = await setup();
    mkdirSync(join(directory, "src"), { recursive: true });
    writeFileSync(join(directory, "src", "first.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(join(directory, "src", "second.ts"), "export const b = 2;\n", "utf8");
    lintControl.failLintFor = "src/first.ts";
    await afterHook({
      tool: "patch",
      sessionID: "lint-after-partial",
      agent: "build",
      messageID: "m1",
      id: "call-partial",
      input: {
        patchText: [
          "*** Begin Patch",
          "*** Update File: src/first.ts",
          "@@",
          "-a",
          "+b",
          "*** Update File: src/second.ts",
          "@@",
          "-a",
          "+b",
          "*** End Patch",
          "",
        ].join("\n"),
      },
      status: "completed",
      result: {},
    });
    expect(await statusContent(addedTools)).toContain("src/first.ts");
    expect(await statusContent(addedTools)).toContain("src/second.ts");
    expect(existsSync(markerPath())).toBe(true);
  });

  it("subdirectory Location tracks and lints edit paths against the Location directory", async () => {
    const subDir = join(directory, "packages", "pkg");
    mkdirSync(join(subDir, "src"), { recursive: true });
    writeFileSync(join(subDir, "src", "sub-a.ts"), "export const a = 1;\n", "utf8");
    const logPath = join(directory, "lint-log-sub.txt");
    const recorder = join(directory, "lint-recorder-sub.mjs");
    writeFileSync(
      recorder,
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(logPath)}, process.argv[2] + "\\n");\n`,
      "utf8",
    );
    const { afterHook, addedTools } = await setup("standard", `node ${recorder} {file}`, {
      directory: subDir,
      project: directory,
    });

    await afterHook({
      tool: "edit",
      sessionID: "lint-after-subdir",
      agent: "build",
      messageID: "m1",
      id: "call-sub",
      input: { filePath: "src/sub-a.ts" },
      status: "completed",
      result: {},
    });

    expect(await statusContent(addedTools)).toContain("packages/pkg/src/sub-a.ts");
    expect(readFileSync(logPath, "utf8").trim()).toBe("packages/pkg/src/sub-a.ts");
  });
});
