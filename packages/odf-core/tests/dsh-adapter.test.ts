import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractDshCommand, extractDshPaths } from "../src/adapters/dsh/extract";
import {
  apply,
  type DshContext,
  type DshPostDecision,
  type DshPreDecision,
  extractStructuredFindings,
  isChildAgent,
  SPECIALIST_FINDINGS_SCHEMA,
} from "../src/adapters/dsh/index";
import { registerInitFlow } from "../src/core/attribution.js";
import { splitCommand } from "../src/core/command-utils.js";
import { parseInitArgs } from "../src/core/commands.js";
import { clearConfigCache, loadConfig } from "../src/core/config";
import { type LintOutcome, lintBlockLines } from "../src/core/lint";
import {
  checkToolCall,
  decideFileGuard,
  decideShellGuard,
  guardErrorDecision,
} from "../src/core/protect";
import { getActiveState, reloadConfigIfChanged } from "../src/core/run-hooks";
import { drainRuntimeStatusWrites, trackSnapshotTask } from "../src/core/runtime-status.js";

const artifactReadCounts = vi.hoisted(() => ({ count: 0 }));

// Counts pre-flight artifact-state reads (plan 33 WP-06.1): the wrapper
// calls through to the real implementation, so behavior is unchanged and
// the count proves eligible calls read once while ineligible calls skip.
vi.mock("../src/core/harness", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/harness")>();
  return {
    ...original,
    artifactStateFirst: async (...args: Parameters<typeof original.artifactStateFirst>) => {
      artifactReadCounts.count += 1;
      return original.artifactStateFirst(...args);
    },
  };
});

vi.mock("../src/core/run-hooks", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/run-hooks")>();
  return { ...original, reloadConfigIfChanged: vi.fn(original.reloadConfigIfChanged) };
});

const configLoadCounts = vi.hoisted(() => ({ count: 0 }));

const summaryCounts = vi.hoisted(() => ({ format: 0, lint: 0 }));

// Counts post-edit summary constructions (plan 33 WP-14): passthrough,
// so behavior is unchanged; the summary-once test asserts one
// construction per file instead of one per log/report use.
vi.mock("../src/core/lint", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/lint")>();
  return {
    ...original,
    summarizeFormat: (...args: Parameters<typeof original.summarizeFormat>) => {
      summaryCounts.format += 1;
      return original.summarizeFormat(...args);
    },
    summarizeLint: (...args: Parameters<typeof original.summarizeLint>) => {
      summaryCounts.lint += 1;
      return original.summarizeLint(...args);
    },
  };
});

const redirectParseCounts = vi.hoisted(() => ({ count: 0 }));

// Counts redirect-target parses (plan 33 WP-15): passthrough, so verdicts
// are unchanged; the parse-once test asserts one tokenization per hook
// instead of one per enforcement tier.
vi.mock("../src/core/protect", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/protect")>();
  return {
    ...original,
    extractRedirectTargets: (...args: Parameters<typeof original.extractRedirectTargets>) => {
      redirectParseCounts.count += 1;
      return original.extractRedirectTargets(...args);
    },
  };
});

// Counts config parses (plan 33 WP-06.3): passthrough, so behavior is
// unchanged; the mount-baseline test asserts mount + first guard parses
// once instead of twice.
vi.mock("../src/core/config.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/config.js")>();
  return {
    ...original,
    loadConfig: (...args: Parameters<typeof original.loadConfig>) => {
      configLoadCounts.count += 1;
      return original.loadConfig(...args);
    },
  };
});

function writeConfig(directory: string, body: string): void {
  writeFileSync(join(directory, ".opencode-dev-framework.yml"), body);
}

/** Model-facing text of a post-execute accept decision's `content` blocks. */
function postContentText(decision: unknown): string {
  const content = (decision as { content?: Array<{ text?: unknown }> } | undefined)?.content ?? [];
  return content
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

interface Captured {
  pre: (
    exec: {
      name: string;
      arguments?: unknown;
      agent?: {
        session?: { header?: { origin?: unknown; parentSession?: unknown } };
      };
    },
    next: () => Promise<DshPreDecision>,
  ) => Promise<DshPreDecision>;
  post:
    | ((
        exec: { name: string; arguments?: unknown },
        result: { isError: boolean; content?: Array<{ type: string; [key: string]: unknown }> },
        next: () => Promise<{ kind: string }>,
      ) => Promise<{
        kind: string;
        content?: Array<{ type: string; [key: string]: unknown }>;
        additionalContexts?: unknown;
      }>)
    | undefined;
  stopping:
    | ((payload: {
        agent: {
          steer?: (m: unknown) => void;
          followup?: (m: unknown) => void;
          session?: { header?: { origin?: unknown; parentSession?: unknown } };
        };
        turn: unknown;
        signal?: AbortSignal;
      }) => Promise<void> | void)
    | undefined;
  preStep:
    | ((
        payload: {
          agent: { steer?: (m: unknown) => void; followup?: (m: unknown) => void };
          messages: unknown[];
          turn: unknown;
          step?: unknown;
          signal?: AbortSignal;
        },
        next: () => Promise<unknown>,
      ) => Promise<unknown>)
    | undefined;
  registered: Array<{
    name: string;
    description: string;
    handler: (invocation?: { agent?: unknown; rawInput?: string; signal?: AbortSignal }) => unknown;
  }>;
  goalsCreated: Array<{ objective: string }>;
  commandNames: string[] | undefined;
  tools: Array<{
    name: string;
    description: string;
    parameters: unknown;
    output: unknown;
    isConcurrencySafe?: (args: unknown) => boolean;
    execute: (args: unknown, exec: unknown) => Promise<unknown>;
  }>;
  warns: string[];
  sections: Array<{
    definition: {
      name: string;
      order: unknown;
      text: unknown;
      interpolate?: unknown;
      replacement?: unknown;
      retirement?: unknown;
    };
    disposed: boolean;
  }>;
}

function stubContext(
  spawn?: { exitCode?: number | null; stdout?: string; stderr?: string; signal?: string | null },
  commandNames: string[] | undefined = ["goal"],
  gateSpawn?: (argv: string[]) => Promise<void> | void,
  opts?: { systemPrompt?: boolean },
): {
  ctx: DshContext;
  captured: Captured;
  spawned: string[][];
} {
  const captured = {
    pre: undefined,
    post: undefined,
    stopping: undefined,
    registered: [],
    warns: [],
    goalsCreated: [],
    tools: [],
    sections: [],
    commandNames,
  } as unknown as Captured;
  const spawned: string[][] = [];
  const ctx = {
    subprocess: {
      spawn: (spec: { argv: string[] }) => {
        spawned.push(spec.argv);
        // Optional rendezvous: lets a test pause one command (e.g. the
        // first lint) until a sibling post-execute has arrived, forcing
        // the interleaving the final-content drain exists for.
        const gate = gateSpawn?.(spec.argv);
        return {
          done: (async () => {
            await gate;
            // `null` means "no exit code" (signal death) and must survive:
            // `null ?? 0` would report a passing run that never finished.
            const exitCode = spawn?.exitCode === null ? null : (spawn?.exitCode ?? 0);
            return { exitCode, signal: spawn?.signal ?? null };
          })(),
          collected: {
            stdout: { readFrom: () => ({ text: spawn?.stdout ?? "" }) },
            stderr: { readFrom: () => ({ text: spawn?.stderr ?? "" }) },
          },
        };
      },
    },
    logger: {
      info: vi.fn(),
      warn: (message: string) => {
        captured.warns.push(message);
      },
      error: vi.fn(),
      debug: vi.fn(),
    },
    commands: {
      register: (def: { name: string; description: string; handler: () => unknown }) => {
        captured.registered.push(def);
      },
      list: async () => (captured.commandNames ?? []).map((name) => ({ name })),
    },
    tools: {
      register: (def: {
        name: string;
        description: string;
        parameters: unknown;
        output: unknown;
        isConcurrencySafe?: (args: unknown) => boolean;
        execute: (args: unknown, exec: unknown) => Promise<unknown>;
      }) => {
        captured.tools.push(def);
      },
    },
    goals: {
      create: (_agent: unknown, request: { objective: string }) => {
        captured.goalsCreated.push(request);
        return { id: "goal-1" };
      },
    },
    on: (event: string, listener: never) => {
      if (event === "tools/pre-execute") captured.pre = listener as never;
      if (event === "tools/post-execute") captured.post = listener as never;
      if (event === "agent/turn-stopping") captured.stopping = listener as never;
      if (event === "agent/pre-step") captured.preStep = listener as never;
    },
    ...(opts?.systemPrompt === true
      ? {
          systemPrompt: {
            section: (definition: {
              name: string;
              order: unknown;
              text: unknown;
              interpolate?: unknown;
              replacement?: unknown;
              retirement?: unknown;
            }) => {
              const entry = { definition, disposed: false };
              captured.sections.push(entry);
              return () => {
                entry.disposed = true;
              };
            },
          },
        }
      : {}),
  } as unknown as DshContext;
  return { ctx, captured, spawned };
}

/**
 * Test-registered stand-ins for the companion's init flows (plan 48
 * slice 2: the flows live in the companion, so core tests never import
 * the moved modules). Parsing is the real shared `parseInitArgs`; the
 * run emulates the refusal push through `deliver` so the adapter
 * handoff plumbing stays pinned while the real refusal text lives in
 * the companion suite.
 */
function registerStubInitFlows(): void {
  for (const label of ["semgrep", "tsc", "eslint"] as const) {
    const commandName = `df-init-${label}`;
    registerInitFlow({
      label,
      format: `odf-test-${label}`,
      helpLine: `Wire a ${label} findings producer (test stub)`,
      parseArgs: (raw: string) => parseInitArgs(raw, commandName),
      runCommand: async (deps) => {
        await deps.deliver(
          `${commandName}: no translator is registered for format \`odf-test-${label}\` (test stub refusal).`,
          deps.delivery,
        );
        return true;
      },
    });
  }
  // Manual stub: a tiny flag scan (the real parser is companion-
  // tested) whose run echoes the threaded declaration so the
  // adapter's parseArgs → deps.manual threading stays pinned.
  registerInitFlow({
    label: "manual",
    format: "odf-test-manual",
    helpLine: "Wire a manual attribution entry (test stub)",
    parseArgs: (raw: string) => {
      const tokens = splitCommand(raw);
      const value = (flag: string): string | undefined => {
        const index = tokens.indexOf(flag);
        return index >= 0 ? tokens[index + 1] : undefined;
      };
      const scope = value("--scope");
      return {
        refresh: raw.includes("--refresh"),
        manual: {
          check: value("--check") ?? "",
          producer: value("--producer") ?? "",
          format: value("--format") ?? "",
          ...(scope === undefined ? {} : { scope }),
        },
      };
    },
    runCommand: async (deps) => {
      await deps.deliver(`df-init-manual: manual=${JSON.stringify(deps.manual)}`, deps.delivery);
      return true;
    },
  });
}

describe("DSH envelope extraction", () => {
  it("reads snake_case file_path for write/edit", () => {
    expect(extractDshPaths({ name: "write", arguments: { file_path: "a.ts" } })).toEqual(["a.ts"]);
    expect(extractDshPaths({ name: "edit", arguments: { file_path: "b.ts" } })).toEqual(["b.ts"]);
  });

  it("falls back to core camelCase keys", () => {
    expect(extractDshPaths({ name: "edit", arguments: { filePath: "c.ts" } })).toEqual(["c.ts"]);
  });

  it("parses apply_patch headers", () => {
    const input = "*** Begin Patch\n*** Add File: new.ts\n+hi\n*** End Patch";
    expect(extractDshPaths({ name: "apply_patch", arguments: { input } })).toEqual(["new.ts"]);
  });

  it("returns [] for unrecognized envelopes", () => {
    expect(extractDshPaths({ name: "read", arguments: { file_path: "a.ts" } })).toEqual([]);
    expect(extractDshPaths({ name: "apply_patch", arguments: { input: "no headers" } })).toEqual(
      [],
    );
  });

  it("extracts shell commands only for bash/shell", () => {
    expect(extractDshCommand({ name: "bash", arguments: { command: "ls" } })).toBe("ls");
    expect(extractDshCommand({ name: "write", arguments: { command: "ls" } })).toBeUndefined();
  });
});

describe("core guard seam (plan 25 slice 4)", () => {
  it("decideFileGuard uses core reason text", () => {
    const directory = mkdtempSync(join(tmpdir(), "odf-seam-"));
    try {
      writeConfig(directory, `profile: standard\nprotect:\n  - ".env*"\n`);
      const config = loadConfig(directory);
      const verdict = decideFileGuard(config, ".env", directory);
      expect(verdict.decision).toBe("deny");
      expect(verdict.reason).toContain('matched ".env*"');
      expect(verdict.reason).toContain("edit on protected path");
    } finally {
      clearConfigCache();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("checkToolCall delegates to the seam with identical verdicts (one logic)", () => {
    const directory = mkdtempSync(join(tmpdir(), "odf-seam-"));
    try {
      writeConfig(directory, `profile: standard\nprotect:\n  - ".env*"\n`);
      const config = loadConfig(directory);
      for (const tool of ["edit", "write", "patch"]) {
        expect(checkToolCall(config, tool, { filePath: ".env" }, directory)).toEqual(
          decideFileGuard(config, ".env", directory, undefined, tool),
        );
      }
      expect(checkToolCall(config, "bash", { command: "rm -rf /tmp/x" }, directory)).toEqual(
        decideShellGuard(config, "rm -rf /tmp/x", undefined, "bash"),
      );
    } finally {
      clearConfigCache();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("decideShellGuard blocks dangerous commands and honors off", () => {
    const directory = mkdtempSync(join(tmpdir(), "odf-seam-"));
    try {
      writeConfig(directory, "profile: standard\n");
      const config = loadConfig(directory);
      expect(decideShellGuard(config, "rm -rf /tmp/x").decision).toBe("deny");
      expect(decideShellGuard({ ...config, profile: "off" }, "rm -rf /tmp/x").decision).toBe(
        "allow",
      );
      expect(decideShellGuard({ ...config, protect_off: true }, "rm -rf /tmp/x").decision).toBe(
        "allow",
      );
    } finally {
      clearConfigCache();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("core seam still reports warn (adapter never blocks on it)", () => {
    const directory = mkdtempSync(join(tmpdir(), "odf-seam-"));
    try {
      writeConfig(directory, "profile: advisory\n");
      const config = loadConfig(directory);
      expect(decideShellGuard(config, "rm -rf /tmp/x").decision).toBe("warn");
    } finally {
      clearConfigCache();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("DSH adapter (plan 25 slice 4)", () => {
  let directory: string;
  let savedEnv: string | undefined;

  const userMessage = {
    role: "user",
    content: [{ type: "text", text: "do the thing" }],
    source: { kind: "user" },
  };

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "odf-dsh-"));
    savedEnv = process.env.ODF_WORKDIR;
    process.env.ODF_WORKDIR = directory;
  });

  afterEach(async () => {
    if (savedEnv === undefined) {
      delete process.env.ODF_WORKDIR;
    } else {
      process.env.ODF_WORKDIR = savedEnv;
    }
    clearConfigCache();
    await drainRuntimeStatusWrites();
    rmSync(directory, { recursive: true, force: true });
  });

  it("denies rm -rf with the core reason and denies .env writes", async () => {
    writeConfig(directory, 'profile: standard\nprotect:\n  - ".env*"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    const bash = await captured.pre(
      { name: "bash", arguments: { command: "rm -rf /tmp/x" } },
      next,
    );
    expect(bash.kind).toBe("deny");
    expect((bash as { reason: string }).reason).toContain("recursive force delete");
    // Denials carry a structured identity for host diagnostics.
    expect((bash as { info?: { name: string; code: string } }).info).toEqual({
      name: "opencode-dev-framework",
      code: "guard-deny",
    });
    const env = await captured.pre({ name: "write", arguments: { file_path: ".env" } }, next);
    expect(env.kind).toBe("deny");
    expect((env as { reason: string }).reason).toContain('matched ".env*"');
    const ok = await captured.pre({ name: "write", arguments: { file_path: "src/app.ts" } }, next);
    expect(ok).toEqual({ kind: "allow" });
  });

  describe("dispose (DSH teardown)", () => {
    const allowNext = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    const postNext = async () => ({ kind: "accept" as const });

    it("a disposed mount fails open: stale listeners pass everything through", async () => {
      writeConfig(directory, 'profile: standard\nprotect:\n  - ".env*"\n');
      const { ctx, captured, spawned } = stubContext();
      const dispose = apply(ctx);
      // Sanity: live mount denies.
      const live = await captured.pre(
        { name: "bash", arguments: { command: "rm -rf /tmp/x" } },
        allowNext,
      );
      expect(live.kind).toBe("deny");
      const disposed = dispose();
      // Sync half still runs immediately for non-awaiting callers.
      expect(getActiveState()).toBeNull();
      await disposed;
      // Every listener passes through instead of enforcing with dead state.
      const pre = await captured.pre(
        { name: "bash", arguments: { command: "rm -rf /tmp/x" } },
        allowNext,
      );
      expect(pre).toEqual({ kind: "allow" });
      const post = await captured.post?.(
        { name: "write", arguments: { file_path: ".env" } },
        { isError: false },
        postNext,
      );
      expect(post).toEqual({ kind: "accept" });
      const step = await captured.preStep?.(
        { agent: {}, messages: [{ role: "user", content: [] }], turn: 1 },
        async () => ({ kind: "enter", messages: [] }),
      );
      expect(step).toEqual({ kind: "enter", messages: [] });
      await captured.stopping?.({ agent: {}, turn: 1 });
      expect(spawned).toEqual([]);
    });

    it("dispose drains in-flight snapshot writes before resolving", async () => {
      writeConfig(directory, "profile: standard\n");
      const { ctx } = stubContext();
      const dispose = apply(ctx);
      // Track a held task on the same per-directory map drainRuntimeStatusWrites
      // awaits, then prove dispose stays pending until we release it.
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      trackSnapshotTask(directory, held);
      let disposeDone = false;
      const disposing = Promise.resolve(dispose()).then(() => {
        disposeDone = true;
      });
      try {
        // Flush microtasks up to dispose's drain await (no fixed sleep).
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(disposeDone).toBe(false);
      } finally {
        release();
        await disposing;
      }
      expect(disposeDone).toBe(true);
    });

    it("re-apply supersedes: old listeners pass through, new listeners enforce", async () => {
      writeConfig(directory, 'profile: standard\nprotect:\n  - ".env*"\n');
      const first = stubContext();
      apply(first.ctx);
      const second = stubContext();
      apply(second.ctx);
      const stale = await first.captured.pre(
        { name: "bash", arguments: { command: "rm -rf /tmp/x" } },
        allowNext,
      );
      expect(stale).toEqual({ kind: "allow" });
      const live = await second.captured.pre(
        { name: "bash", arguments: { command: "rm -rf /tmp/x" } },
        allowNext,
      );
      expect(live.kind).toBe("deny");
    });

    it("dispose is ownership-guarded: disposing a superseded mount keeps the live one", async () => {
      writeConfig(directory, 'profile: standard\nprotect:\n  - ".env*"\n');
      const first = stubContext();
      const disposeFirst = apply(first.ctx);
      const second = stubContext();
      apply(second.ctx);
      disposeFirst();
      const live = await second.captured.pre(
        { name: "bash", arguments: { command: "rm -rf /tmp/x" } },
        allowNext,
      );
      expect(live.kind).toBe("deny");
    });

    it("dispose landing mid-gate drops the dead generation's steer", async () => {
      writeConfig(directory, "profile: standard\n");
      writeFileSync(join(directory, "work.ts"), "export const y = 2;\n");
      const activations: unknown[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { ctx, captured, spawned } = stubContext(undefined, ["goal"], (argv) => {
        // Park gate work mid-flight so dispose lands inside the evaluation.
        if (argv[0] === "git") {
          return gate;
        }
        return undefined;
      });
      const dispose = apply({
        ...ctx,
        subagents: {
          getProvider: () => ({ capabilities: { outputSchema: true } }),
          startActivation: async (request: unknown) => {
            activations.push(request);
            return { name: "spec-review-1" };
          },
        },
      } as unknown as DshContext);
      const postNext = async () => ({ kind: "accept" as const });
      await captured.post?.(
        { name: "write", arguments: { file_path: "work.ts" } },
        { isError: false },
        postNext,
      );
      const agent = { steer: vi.fn(), followup: vi.fn() };
      const pending = captured.stopping?.({ agent, turn: 1 });
      // Wait until the gate is parked inside the evaluation, then kill
      // the mount: the post-gate generation re-check must drop the steer.
      const deadline = Date.now() + 15000;
      while (!spawned.some((argv) => argv[0] === "git") && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(spawned.some((argv) => argv[0] === "git")).toBe(true);
      dispose();
      release();
      await pending;
      expect(agent.steer).not.toHaveBeenCalled();
      expect(agent.followup).not.toHaveBeenCalled();
      expect(activations).toEqual([]);
    });
  });

  it("parses shell redirect targets once per pre-execute call (plan 33 WP-15)", async () => {
    writeConfig(directory, 'profile: standard\nprotect:\n  - ".env*"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    redirectParseCounts.count = 0;
    // Benign redirect: the artifact duty and the guard tier share one
    // parse instead of tokenizing the same command twice.
    const result = await captured.pre(
      { name: "bash", arguments: { command: "echo hi > out.txt" } },
      next,
    );
    expect(result).toEqual({ kind: "allow" });
    expect(redirectParseCounts.count).toBe(1);
  });

  it("never blocks on warn: advisory allows with a warn log", async () => {
    writeConfig(directory, 'profile: advisory\nprotect:\n  - ".env*"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    // No approval seam in this stub: warn allows with a warn log, exactly
    // like the OpenCode adapter. With the seam present (next test), the
    // human gets the question instead.
    const bash = await captured.pre(
      { name: "bash", arguments: { command: "rm -rf /tmp/x" } },
      next,
    );
    expect(bash).toEqual({ kind: "allow" });
    const env = await captured.pre({ name: "write", arguments: { file_path: ".env" } }, next);
    expect(env).toEqual({ kind: "allow" });
    expect(captured.warns.length).toBeGreaterThan(0);
  });

  it("asks the human on warn when the approval seam is present (TUI intent)", async () => {
    writeConfig(directory, 'profile: advisory\nprotect:\n  - ".env*"\n');
    const { ctx, captured } = stubContext();
    // The interactive TUI mounts user-approval with human answerers; the
    // guarded read succeeds, so the warn reaches the human as `ask`.
    // Either object- or function-shaped mounts count (services are
    // objects today; a callable mount must not silently degrade).
    for (const approval of [{}, () => {}]) {
      const withApproval = { ...ctx, approval };
      apply(withApproval as unknown as DshContext);
      const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
      const env = await captured.pre({ name: "write", arguments: { file_path: ".env" } }, next);
      expect(env.kind).toBe("ask");
      expect((env as { reason: string }).reason).toContain('matched ".env*"');
    }
  });

  it("never asks from child sessions: children report back, the parent decides", async () => {
    writeConfig(directory, 'profile: advisory\nprotect:\n  - ".env*"\n');
    const { ctx, captured } = stubContext();
    const withApproval = { ...ctx, approval: {} };
    apply(withApproval as unknown as DshContext);
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    const childAgent = {
      session: { header: { origin: "subagent", parentSession: "ses_parent" } },
    };
    const env = await captured.pre(
      { name: "write", arguments: { file_path: ".env" }, agent: childAgent },
      next,
    );
    expect(env).toEqual({ kind: "allow" });
  });

  it("guardErrorDecision fails closed except in advisory", () => {
    expect(guardErrorDecision("advisory")).toBe("allow");
    expect(guardErrorDecision("off")).toBe("allow");
    expect(guardErrorDecision("standard")).toBe("deny");
    expect(guardErrorDecision("strict")).toBe("deny");
  });

  it("enforces pre-flight tasks before guardrails", async () => {
    writeConfig(directory, 'profile: standard\npreflight:\n  - "Do the thing"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    const blocked = await captured.pre(
      { name: "write", arguments: { file_path: "work.ts" } },
      next,
    );
    expect(blocked.kind).toBe("deny");
    expect((blocked as { reason: string }).reason).toContain("pre-flight");
    expect((blocked as { info?: { name: string; code: string } }).info).toEqual({
      name: "opencode-dev-framework",
      code: "preflight-deny",
    });
    // The artifact itself stays writable so the session can comply —
    // through either home (old deployments comply via the legacy path).
    const artifactDecision = await captured.pre(
      {
        name: "write",
        arguments: { file_path: ".dev-framework/preflight.md" },
      },
      next,
    );
    expect(artifactDecision).toEqual({ kind: "allow" });
    // Completing the artifact stand downs the duty — in either home, with
    // the new one winning when both exist (mid-migration writes converge).
    mkdirSync(join(directory, ".dev-framework"), { recursive: true });
    writeFileSync(
      join(directory, ".dev-framework", "preflight.md"),
      "# Preflight\n\n- [x] Do the thing\n",
    );
    const allowed = await captured.pre(
      { name: "write", arguments: { file_path: "work.ts" } },
      next,
    );
    expect(allowed).toEqual({ kind: "allow" });
  });

  it("reads a legacy-home pre-flight artifact (existing deployments)", async () => {
    writeConfig(directory, 'profile: standard\npreflight:\n  - "Do the thing"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    const blocked = await captured.pre(
      { name: "write", arguments: { file_path: "work.ts" } },
      next,
    );
    expect(blocked.kind).toBe("deny");
    mkdirSync(join(directory, ".opencode", "opencode-dev-framework"), { recursive: true });
    writeFileSync(
      join(directory, ".opencode", "opencode-dev-framework", "preflight.md"),
      "# Preflight\n\n- [x] Do the thing\n",
    );
    const allowed = await captured.pre(
      { name: "write", arguments: { file_path: "work.ts" } },
      next,
    );
    expect(allowed).toEqual({ kind: "allow" });
  });

  it("enforces pre-flight on apply_patch envelopes too", async () => {
    writeConfig(directory, 'profile: standard\npreflight:\n  - "Do the thing"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    const blocked = await captured.pre(
      {
        name: "apply_patch",
        arguments: { input: "*** Update File: src/old.ts\n@@ -1 +1 @@\n-old\n+new\n" },
      },
      next,
    );
    expect(blocked.kind).toBe("deny");
    expect((blocked as { reason: string }).reason).toContain("pre-flight");
  });

  it("preflight reads the artifact at most once, and never for ineligible calls", async () => {
    writeConfig(directory, 'profile: standard\npreflight:\n  - "Do the thing"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    // Shell tools carry no file paths: no read, straight to the guards.
    artifactReadCounts.count = 0;
    const shell = await captured.pre({ name: "bash", arguments: { command: "echo hi" } }, next);
    expect(shell).toEqual({ kind: "allow" });
    expect(artifactReadCounts.count).toBe(0);
    // The artifact itself stays writable without reading the old artifact.
    artifactReadCounts.count = 0;
    const artifactDecision = await captured.pre(
      { name: "write", arguments: { file_path: ".dev-framework/preflight.md" } },
      next,
    );
    expect(artifactDecision).toEqual({ kind: "allow" });
    expect(artifactReadCounts.count).toBe(0);
    // A real edit reads once and denies while the artifact is missing —
    // multi-path calls still read only once.
    artifactReadCounts.count = 0;
    const blocked = await captured.pre(
      { name: "write", arguments: { file_path: "work.ts" } },
      next,
    );
    expect(blocked.kind).toBe("deny");
    expect(artifactReadCounts.count).toBe(1);
    // apply_patch normalization is preserved: a patch-envelope edit denies.
    artifactReadCounts.count = 0;
    const patched = await captured.pre(
      {
        name: "apply_patch",
        arguments: { input: "*** Update File: src/old.ts\n@@ -1 +1 @@\n-old\n+new\n" },
      },
      next,
    );
    expect(patched.kind).toBe("deny");
    expect(artifactReadCounts.count).toBe(1);
  });

  it("protect_off stands down guards but not lint or the gate", async () => {
    writeConfig(
      directory,
      'profile: standard\nprotect_off: true\nprotect:\n  - ".env*"\n' +
        'commands:\n  lint:\n    ".ts": "echo lint {file}"\n',
    );
    writeFileSync(join(directory, "work.ts"), "export const y = 2;\n");
    const { ctx, captured, spawned } = stubContext();
    apply(ctx);
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    // Guards stand down: protected write allowed.
    const allowed = await captured.pre({ name: "write", arguments: { file_path: ".env" } }, next);
    expect(allowed).toEqual({ kind: "allow" });
    // But per-edit lint still runs on the next write.
    const postNext = async () => ({ kind: "accept" as const });
    const decision = await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    expect(decision?.kind).toBe("accept");
    expect(spawned.length).toBeGreaterThan(0);
    // And the turn-stopping gate still fires (missing review blocks).
    const steered = { steer: vi.fn(), followup: vi.fn() };
    await captured.stopping?.({ agent: steered, turn: 1 });
    expect(steered.steer).toHaveBeenCalledTimes(1);
  });

  it("post-execute with no mutation paths returns before config reload (plan 33 WP-06.2)", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    // A read result carries no mutation paths: no reload, no tracking.
    vi.mocked(reloadConfigIfChanged).mockClear();
    const read = await captured.post?.(
      { name: "read", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    expect(read?.kind).toBe("accept");
    expect(vi.mocked(reloadConfigIfChanged).mock.calls.length).toBe(0);
    // The next path-bearing result still reloads and tracks as before.
    const edit = await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    expect(edit?.kind).toBe("accept");
    expect(vi.mocked(reloadConfigIfChanged).mock.calls.length).toBeGreaterThan(0);
  });

  it("mount plus first guard parses the config once (plan 33 WP-06.3)", async () => {
    writeConfig(directory, "profile: standard\n");
    configLoadCounts.count = 0;
    const { ctx, captured } = stubContext();
    apply(ctx);
    expect(configLoadCounts.count).toBe(1);
    // The first guard must not re-parse: the mount baseline (mtime plus a
    // current check timestamp) makes the throttled reload a no-op.
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    const allowed = await captured.pre(
      { name: "write", arguments: { file_path: "work.ts" } },
      next,
    );
    expect(allowed).toEqual({ kind: "allow" });
    expect(configLoadCounts.count).toBe(1);
  });

  it("a real config edit still reloads with live semantics (plan 33 WP-06.3)", async () => {
    writeConfig(directory, 'profile: standard\nprotect:\n  - ".env*"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    const denied = await captured.pre({ name: "write", arguments: { file_path: ".env" } }, next);
    expect(denied).not.toEqual({ kind: "allow" });
    // Outlast the 1s reload throttle, then switch to advisory: the next
    // guard must observe the edit and warn instead of denying.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    writeConfig(directory, 'profile: advisory\nprotect:\n  - ".env*"\n');
    configLoadCounts.count = 0;
    const warned = await captured.pre({ name: "write", arguments: { file_path: ".env" } }, next);
    expect(warned).toEqual({ kind: "allow" });
    expect(configLoadCounts.count).toBe(1);
  });

  it("concurrent post-executes share one pre-commit probe (plan 33 WP-07)", async () => {
    writeConfig(directory, "profile: standard\nprecommit: auto\n");
    writeFileSync(join(directory, "a.txt"), "a\n");
    writeFileSync(join(directory, "b.txt"), "b\n");
    let versionSpawns = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { ctx, captured, spawned } = stubContext(undefined, ["goal"], (argv) => {
      if (argv[0] === "pre-commit" && argv[1] === "--version") {
        versionSpawns += 1;
        return gate;
      }
      return undefined;
    });
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const first = captured.post?.(
      { name: "write", arguments: { file_path: "a.txt" } },
      { isError: false },
      postNext,
    );
    const second = captured.post?.(
      { name: "write", arguments: { file_path: "b.txt" } },
      { isError: false },
      postNext,
    );
    // Both are parked on the probe: only one --version operation exists.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(versionSpawns).toBe(1);
    release();
    expect((await first)?.kind).toBe("accept");
    expect((await second)?.kind).toBe("accept");
    expect(versionSpawns).toBe(1);
    // No waiter lint is dropped: each file still runs its own lint.
    const runs = spawned.filter((argv) => argv[1] === "run").map((argv) => argv[argv.length - 1]);
    expect(runs).toContain("a.txt");
    expect(runs).toContain("b.txt");
  });

  it("post-execute lints independent files concurrently in input order (plan 33 WP-10)", async () => {
    writeConfig(directory, 'profile: standard\ncommands:\n  lint: "node lint-stub {file}"\n');
    const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
    for (const file of files) {
      writeFileSync(join(directory, file), "export {};\n");
    }
    // Deferred lint runners: each parks until its release fires, tracking
    // concurrency like the WP-10 overlap contract.
    const releases = new Map<string, () => void>();
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;
    const { ctx, captured } = stubContext({ exitCode: 0, stdout: "" }, ["goal"], (argv) => {
      if (argv[0] === "node" && argv[1] === "lint-stub") {
        const file = argv[2] as string;
        started.push(file);
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise<void>((resolve) => {
          releases.set(file, () => {
            active -= 1;
            resolve();
          });
        });
      }
    });
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const input = files.map((file) => `*** Update File: ${file}`).join("\n");
    const pending = captured.post?.(
      { name: "apply_patch", arguments: { input } },
      { isError: false },
      postNext,
    );
    // Bounded: four lints in flight, the fifth waits for a free slot.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
    expect(maxActive).toBe(4);
    // Release slowest-first: completion order is d, e, c, b, a, but the
    // emitted feedback must still read in input order.
    for (const file of ["d.ts", "e.ts", "c.ts", "b.ts", "a.ts"]) {
      while (!releases.has(file)) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      releases.get(file)?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const decision = await pending;
    expect(decision?.kind).toBe("accept");
    expect(decision?.additionalContexts).toBeUndefined();
    const text = postContentText(decision);
    const positions = files.map((file) => text.indexOf(`lint passed for ${file}`));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((x, y) => x - y)).toEqual(positions);
    expect(maxActive).toBe(4);
    expect(active).toBe(0);
  });

  it("post-execute keeps formatter-bearing files sequential (plan 33 WP-10)", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint: "node lint-stub {file}"\n  format: "node format-stub {file}"\n',
    );
    for (const file of ["a.ts", "b.ts"]) {
      writeFileSync(join(directory, file), "export {};\n");
    }
    const started: string[][] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { ctx, captured } = stubContext({ exitCode: 0, stdout: "" }, ["goal"], (argv) => {
      started.push(argv);
      if (argv[0] === "node" && argv[1] === "format-stub") {
        return held;
      }
    });
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const pending = captured.post?.(
      {
        name: "apply_patch",
        arguments: { input: "*** Update File: a.ts\n*** Update File: b.ts" },
      },
      { isError: false },
      postNext,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Serial: the second file's format never starts while the first is held.
    expect(started.filter((argv) => argv[1] === "format-stub")).toHaveLength(1);
    release();
    const decision = await pending;
    expect(decision?.kind).toBe("accept");
    expect(decision?.additionalContexts).toBeUndefined();
    const text = postContentText(decision);
    expect(text.indexOf("a.ts") < text.indexOf("b.ts")).toBe(true);
  });

  it("post-execute keeps {dir} commands sequential (plan 33 WP-10)", async () => {
    writeConfig(directory, 'profile: standard\ncommands:\n  lint: "golangci-lint run {dir}"\n');
    for (const file of ["a.go", "b.go"]) {
      writeFileSync(join(directory, file), "package main\n");
    }
    const started: string[][] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { ctx, captured } = stubContext({ exitCode: 0, stdout: "" }, ["goal"], (argv) => {
      started.push(argv);
      if (argv[0] === "golangci-lint") {
        return held;
      }
    });
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const pending = captured.post?.(
      {
        name: "apply_patch",
        arguments: { input: "*** Update File: a.go\n*** Update File: b.go" },
      },
      { isError: false },
      postNext,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started.filter((argv) => argv[0] === "golangci-lint")).toHaveLength(1);
    release();
    expect((await pending)?.kind).toBe("accept");
    expect(started.filter((argv) => argv[0] === "golangci-lint")).toHaveLength(2);
  });

  it("post-execute keeps pre-commit runs sequential (plan 33 WP-10)", async () => {
    writeConfig(directory, "profile: standard\nprecommit: auto\n");
    for (const file of ["a.txt", "b.txt"]) {
      writeFileSync(join(directory, file), "x\n");
    }
    const started: string[][] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { ctx, captured } = stubContext({ exitCode: 0, stdout: "" }, ["goal"], (argv) => {
      started.push(argv);
      if (argv[0] === "pre-commit" && argv[1] === "run") {
        return held;
      }
    });
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const pending = captured.post?.(
      {
        name: "apply_patch",
        arguments: { input: "*** Update File: a.txt\n*** Update File: b.txt" },
      },
      { isError: false },
      postNext,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The --version probe passes through; the per-file runs serialize.
    expect(started.filter((argv) => argv[1] === "run")).toHaveLength(1);
    release();
    expect((await pending)?.kind).toBe("accept");
    expect(started.filter((argv) => argv[0] === "pre-commit" && argv[1] === "run")).toHaveLength(2);
  });

  it("post-execute surfaces a transport failure without hiding siblings (plan 33 WP-10)", async () => {
    writeConfig(directory, 'profile: standard\ncommands:\n  lint: "node lint-stub {file}"\n');
    for (const file of ["a.ts", "b.ts"]) {
      writeFileSync(join(directory, file), "export {};\n");
    }
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { ctx, captured, spawned } = stubContext(
      { exitCode: 0, stdout: "" },
      ["goal"],
      (argv) => {
        if (argv[0] === "node" && argv[1] === "lint-stub" && argv[2] === "b.ts") {
          throw new Error("transport boom");
        }
        if (argv[0] === "node" && argv[1] === "lint-stub") {
          return held;
        }
      },
    );
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const pending = captured.post?.(
      {
        name: "apply_patch",
        arguments: { input: "*** Update File: a.ts\n*** Update File: b.ts" },
      },
      { isError: false },
      postNext,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Both runners were attempted: the failure hid neither sibling.
    expect(spawned.map((argv) => argv[2]).sort()).toEqual(["a.ts", "b.ts"]);
    release();
    // The spawn transport converts the throw into an exit-127 outcome (not
    // a fault, not a block): the sibling's pass and the failure line both
    // surface in input order.
    const decision = await pending;
    expect(decision?.kind).toBe("accept");
    expect(decision?.additionalContexts).toBeUndefined();
    const text = postContentText(decision);
    expect(text).toContain("lint passed for a.ts");
    expect(text).toContain("lint failed for b.ts (exit 127)");
    expect(text.indexOf("a.ts") < text.indexOf("b.ts")).toBe(true);
  });

  it("isChildAgent reads the host header: subagent origin plus creator only", () => {
    expect(
      isChildAgent({ session: { header: { origin: "subagent", parentSession: "ses-parent" } } }),
    ).toBe(true);
    expect(isChildAgent({})).toBe(false);
    expect(isChildAgent(undefined)).toBe(false);
    // Historical ordinary forks may retain a creator id without the
    // subagent origin: those read as top-level (host classification).
    expect(isChildAgent({ session: { header: { parentSession: "ses-parent" } } })).toBe(false);
    expect(isChildAgent({ session: { header: { origin: "subagent" } } })).toBe(false);
    expect(isChildAgent({ session: { header: { origin: "subagent", parentSession: "" } } })).toBe(
      false,
    );
  });

  it("turn-stopping skips child sessions: no steer, no followup", async () => {
    writeConfig(directory, "profile: standard\n");
    writeFileSync(join(directory, "work.ts"), "export const y = 2;\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    // Seed gate duty: track an edit so the missing review blocks.
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    // Sanity: a top-level agent on the same dirty tree IS steered.
    const plain = { steer: vi.fn(), followup: vi.fn() };
    await captured.stopping?.({ agent: plain, turn: 2 });
    expect(plain.steer).toHaveBeenCalledTimes(1);
    const child = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { origin: "subagent", parentSession: "ses-parent" } },
    };
    await captured.stopping?.({ agent: child, turn: 1 });
    expect(child.steer).not.toHaveBeenCalled();
    expect(child.followup).not.toHaveBeenCalled();
  });

  it("pre-execute denies child review-artifact writes, allows the parent's", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    const artifact = ".opencode/opencode-dev-framework/review.md";
    const child = { session: { header: { origin: "subagent", parentSession: "ses-parent" } } };
    const denied = await captured.pre(
      { name: "write", arguments: { file_path: artifact }, agent: child },
      next,
    );
    expect(denied.kind).toBe("deny");
    expect((denied as { reason: string }).reason).toContain("child sessions never write");
    expect((denied as { info?: { code: string } }).info?.code).toBe("child-artifact-deny");
    // Top-level owes the duty: its own artifact write passes through.
    const parent = await captured.pre({ name: "write", arguments: { file_path: artifact } }, next);
    expect(parent).toEqual({ kind: "allow" });
    // A shell redirect to the artifact is a write too.
    const redirect = await captured.pre(
      { name: "bash", arguments: { command: `echo hi > ${artifact}` }, agent: child },
      next,
    );
    expect(redirect.kind).toBe("deny");
  });

  it("child artifact guard warns and continues in advisory", async () => {
    writeConfig(directory, "profile: advisory\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    const child = { session: { header: { origin: "subagent", parentSession: "ses-parent" } } };
    const decision = await captured.pre(
      {
        name: "write",
        arguments: { file_path: ".opencode/opencode-dev-framework/review.md" },
        agent: child,
      },
      next,
    );
    expect(decision).toEqual({ kind: "allow" });
    expect(captured.warns.some((w) => w.includes("child sessions never write"))).toBe(true);
  });

  it("pre-flight warns and continues in advisory", async () => {
    writeConfig(directory, 'profile: advisory\npreflight:\n  - "Do the thing"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    const decision = await captured.pre(
      { name: "write", arguments: { file_path: "work.ts" } },
      next,
    );
    expect(decision).toEqual({ kind: "allow" });
    expect(captured.warns.length).toBeGreaterThan(0);
  });

  it("apply with a broken config logs and registers nothing (never throws)", () => {
    writeFileSync(join(directory, ".opencode-dev-framework.yml"), "{{{{ not yaml }\n");
    const { ctx, captured } = stubContext();
    expect(() => apply(ctx)).not.toThrow();
    expect(captured.pre).toBeUndefined();
    expect(captured.post).toBeUndefined();
    expect(captured.stopping).toBeUndefined();
    // The df-status command below the early return never registers either.
    expect(captured.registered).toEqual([]);
  });

  it("registers agent tools with the service receiver preserved", () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    // The host implementation reads `this`: an unbound register call
    // throws and every tool silently never registers (live-proven S1
    // failure mode — gates fired, catalog empty). The stub enforces it.
    const toolsService = {
      register(this: unknown, def: { name: string }) {
        if (this !== toolsService) {
          throw new TypeError("register called without service receiver");
        }
        captured.tools.push(def as never);
      },
    };
    const bound = { ...ctx, tools: toolsService };
    expect(() => apply(bound as unknown as DshContext)).not.toThrow();
    expect(captured.tools.map((t) => t.name)).toEqual([
      "dev_framework_verify",
      "dev_framework_set_profile",
      "dev_framework_ignore",
      "dev_framework_status",
      "dev_framework_init",
      "dev_framework_update",
      "dev_framework_runtime",
    ]);
  });

  it("survives a host that throws on uninjected service reads", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    // The host throws on reading a non-injected service instead of
    // yielding undefined: the adapter must degrade to warn+skip, never
    // take the gates down with it.
    const hardened = new Proxy(ctx, {
      get: (target, prop) => {
        if (prop === "tools" || prop === "goals") {
          throw new Error(`cannot get property "${String(prop)}" without inject`);
        }
        return Reflect.get(target as object, prop);
      },
    });
    expect(() => apply(hardened as unknown as DshContext)).not.toThrow();
    expect(captured.registered.map((r) => r.name)).toContain("df-status");
    expect(captured.tools).toEqual([]);
    expect(captured.warns.some((w) => w.includes("tool service unavailable"))).toBe(true);
    // Gates still fire without the tool service.
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    const decision = await captured.pre({ name: "write", arguments: { file_path: ".env" } }, next);
    expect(decision.kind).toBe("deny");
    // And status reads the degraded mount as degraded.
    const status = captured.registered.find((r) => r.name === "df-status");
    const out = (await status?.handler()) as { kind: string; text: string };
    expect(out.text).toContain("tools: unavailable (commands only)");
    expect(out.text).toContain("goals: unavailable (df-goal degrades to error text)");
    expect(out.text).toContain("approval: unavailable (warns allow + log)");
  });

  it("no-ops every hook when the kill switch is set", async () => {
    writeConfig(directory, "profile: off\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async (): Promise<DshPreDecision> => ({ kind: "allow" });
    expect(
      await captured.pre({ name: "bash", arguments: { command: "rm -rf /tmp/x" } }, next),
    ).toEqual({
      kind: "allow",
    });
    const postNext = async () => ({ kind: "accept" as const });
    expect(
      await captured.post?.(
        { name: "write", arguments: { file_path: "a.ts" } },
        { isError: false },
        postNext,
      ),
    ).toEqual({ kind: "accept" });
  });

  it("format-then-lint reports inline on tool result content and tracks the file", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "echo lint {file}"\n  format:\n    ".ts": "echo format {file}"\non_edit:\n  format: true\n  lint: true\n',
    );
    writeFileSync(join(directory, "greet.ts"), "export const x = 1;\n");
    const { ctx, captured, spawned } = stubContext();
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const decision = (await captured.post?.(
      { name: "write", arguments: { file_path: "greet.ts" } },
      { isError: false, content: [{ type: "text", text: "Wrote greet.ts" }] },
      postNext,
    )) as DshPostDecision | undefined;
    expect(decision?.kind).toBe("accept");
    const accept = decision as Extract<DshPostDecision, { kind: "accept" }>;
    // Pass reports ride inside the edit's own tool result, never as extra
    // user-message contexts (which DSH batches and commits after step/end).
    expect(accept.additionalContexts).toBeUndefined();
    expect(accept.content).toHaveLength(1);
    expect(postContentText(decision)).toBe(
      "Wrote greet.ts\n\n[odf post-execute]\nformat passed for greet.ts\nlint passed for greet.ts",
    );
    // Format ran before lint (formatter rewrites must land first).
    expect(spawned[0].join(" ")).toContain("format");
    expect(spawned[1].join(" ")).toContain("lint");
    expect(getActiveState()?.tracker.getChangedFiles()).toContain("greet.ts");
  });

  it("post-execute preserves downstream accept content and contexts alongside reports", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "echo lint {file}"\n  format:\n    ".ts": "echo format {file}"\non_edit:\n  format: true\n  lint: true\n',
    );
    writeFileSync(join(directory, "greet.ts"), "export const x = 1;\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const downstreamNote = {
      role: "user",
      content: [{ type: "text", text: "downstream note" }],
      source: { kind: "repeat-tool-reminder" },
    };
    // Downstream replaced content (e.g. spill preview): reports append onto
    // its replacement, never fall back to pre-policy result.content.
    const downstreamContent = [{ type: "text", text: "downstream content" }];
    const next = vi.fn(async () => ({
      kind: "accept" as const,
      content: downstreamContent,
      additionalContexts: [downstreamNote],
    }));
    const decision = (await captured.post?.(
      { name: "write", arguments: { file_path: "greet.ts" } },
      { isError: false, content: [{ type: "text", text: "original tool output" }] },
      next,
    )) as DshPostDecision | undefined;
    expect(next).toHaveBeenCalledTimes(1);
    expect(decision?.kind).toBe("accept");
    const accept = decision as Extract<DshPostDecision, { kind: "accept" }>;
    expect(postContentText(accept)).toContain("downstream content");
    expect(postContentText(accept)).not.toContain("original tool output");
    expect(postContentText(accept)).toContain("[odf post-execute]\nformat passed for greet.ts");
    // Downstream contexts are preserved untouched, and ODF adds none.
    expect(accept.additionalContexts).toEqual([downstreamNote]);
  });

  it("post-execute leaves accept decision by reference when reports are empty (still tracks)", async () => {
    writeConfig(directory, "profile: standard\non_edit:\n  format: false\n  lint: false\n");
    writeFileSync(join(directory, "a.ts"), "export const x = 1;\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const downstream = {
      kind: "accept" as const,
      additionalContexts: [
        {
          role: "user",
          content: [{ type: "text", text: "downstream note" }],
          source: { kind: "other-policy" },
        },
      ],
    };
    const next = vi.fn(async () => downstream);
    const decision = await captured.post?.(
      { name: "write", arguments: { file_path: "a.ts" } },
      { isError: false, content: [{ type: "text", text: "original" }] },
      next,
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(decision).toBe(downstream);
    expect(getActiveState()?.tracker.getChangedFiles()).toContain("a.ts");
  });

  it("post-execute appends to empty downstream content [] without falling back to result.content", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "echo lint {file}"\non_edit:\n  format: false\n  lint: true\n',
    );
    writeFileSync(join(directory, "a.ts"), "export const x = 1;\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async () => ({ kind: "accept" as const, content: [] });
    const decision = await captured.post?.(
      { name: "write", arguments: { file_path: "a.ts" } },
      { isError: false, content: [{ type: "text", text: "original tool output" }] },
      next,
    );
    expect(decision?.content).toHaveLength(1);
    expect(postContentText(decision)).toBe("[odf post-execute]\nlint passed for a.ts");
  });

  it("post-execute does not mutate frozen result content blocks when appending reports", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "echo lint {file}"\non_edit:\n  format: false\n  lint: true\n',
    );
    writeFileSync(join(directory, "a.ts"), "export const x = 1;\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const block = Object.freeze({ type: "text", text: "Original output", extra: 7 });
    const frozenContent = Object.freeze([block]) as unknown as Array<{
      type: string;
      [key: string]: unknown;
    }>;
    const postNext = async () => ({ kind: "accept" as const });
    const decision = await captured.post?.(
      { name: "write", arguments: { file_path: "a.ts" } },
      { isError: false, content: frozenContent },
      postNext,
    );
    expect(block.text).toBe("Original output");
    expect(frozenContent).toHaveLength(1);
    expect(decision?.content).not.toBe(frozenContent);
    expect(postContentText(decision)).toContain(
      "Original output\n\n[odf post-execute]\nlint passed for a.ts",
    );
  });

  it("post-execute appends a separate text block when trailing result block is non-text", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "echo lint {file}"\non_edit:\n  format: false\n  lint: true\n',
    );
    writeFileSync(join(directory, "a.ts"), "export const x = 1;\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const image = { type: "image", source: "data:image/png;base64,AAAA" };
    const postNext = async () => ({ kind: "accept" as const });
    const decision = await captured.post?.(
      { name: "write", arguments: { file_path: "a.ts" } },
      { isError: false, content: [image] },
      postNext,
    );
    expect(decision?.content).toHaveLength(2);
    expect(decision?.content?.[0]).toEqual(image);
    expect(decision?.content?.[1]?.type).toBe("text");
    expect(postContentText(decision)).toContain("[odf post-execute]\nlint passed for a.ts");
  });

  it("post-execute leaves downstream value replacement decisions untouched (no content+value throw)", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "echo lint {file}"\non_edit:\n  format: false\n  lint: true\n',
    );
    writeFileSync(join(directory, "a.ts"), "export const x = 1;\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    // DSH postExecute throws TypeError when a decision has both own `content`
    // and own `value` — even when `value` is explicitly `undefined`.
    for (const downstream of [
      { kind: "accept" as const, value: { rewritten: true } },
      { kind: "accept" as const, value: undefined },
    ]) {
      const next = vi.fn(async () => downstream);
      const decision = (await captured.post?.(
        { name: "write", arguments: { file_path: "a.ts" } },
        { isError: false, content: [{ type: "text", text: "original" }] },
        next,
      )) as Record<string, unknown> | undefined;
      expect(decision).toEqual(downstream);
      expect(Object.hasOwn(decision ?? {}, "content")).toBe(false);
    }
  });

  it("post-execute leaves downstream block decisions untouched when routine reports pass", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "echo lint {file}"\non_edit:\n  format: false\n  lint: true\n',
    );
    writeFileSync(join(directory, "a.ts"), "export const x = 1;\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const downstream = {
      kind: "block" as const,
      feedback: [{ type: "text", text: "downstream policy block" }],
      additionalContexts: [
        {
          role: "user",
          content: [{ type: "text", text: "downstream note" }],
          source: { kind: "other-policy" },
        },
      ],
    };
    const next = vi.fn(async () => downstream);
    const decision = await captured.post?.(
      { name: "write", arguments: { file_path: "a.ts" } },
      { isError: false, content: [{ type: "text", text: "original" }] },
      next,
    );
    expect(decision).toEqual(downstream);
  });

  it("post-execute lint block preserves downstream additionalContexts", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "echo LINT-BROKEN {file}; exit 1"\non_edit:\n  format: false\n  lint: true\n',
    );
    writeFileSync(join(directory, "bad.ts"), "export const x: number = 'nope';\n");
    const { ctx, captured } = stubContext({ exitCode: 1, stdout: "LINT-BROKEN bad.ts" });
    apply(ctx);
    const downstreamNote = {
      role: "user",
      content: [{ type: "text", text: "downstream note" }],
      source: { kind: "repeat-tool-reminder" },
    };
    const next = vi.fn(async () => ({
      kind: "accept" as const,
      additionalContexts: [downstreamNote],
    }));
    const decision = (await captured.post?.(
      { name: "write", arguments: { file_path: "bad.ts" } },
      { isError: false },
      next,
    )) as DshPostDecision | undefined;
    expect(next).toHaveBeenCalledTimes(1);
    expect(decision?.kind).toBe("block");
    const blocked = decision as Extract<DshPostDecision, { kind: "block" }>;
    expect(blocked.feedback[0].text).toContain("LINT-BROKEN bad.ts");
    expect(blocked.additionalContexts).toEqual([downstreamNote]);
  });

  it("post-execute lint block merges a downstream block feedback", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "echo LINT-BROKEN {file}; exit 1"\non_edit:\n  format: false\n  lint: true\n',
    );
    writeFileSync(join(directory, "bad.ts"), "export const x: number = 'nope';\n");
    const { ctx, captured } = stubContext({ exitCode: 1, stdout: "LINT-BROKEN bad.ts" });
    apply(ctx);
    const downstreamNote = {
      role: "user",
      content: [{ type: "text", text: "downstream note" }],
      source: { kind: "repeat-tool-reminder" },
    };
    const next = vi.fn(async () => ({
      kind: "block" as const,
      feedback: [{ type: "text" as const, text: "downstream block" }],
      additionalContexts: [downstreamNote],
    }));
    const decision = (await captured.post?.(
      { name: "write", arguments: { file_path: "bad.ts" } },
      { isError: false },
      next,
    )) as DshPostDecision | undefined;
    expect(next).toHaveBeenCalledTimes(1);
    expect(decision?.kind).toBe("block");
    const blocked = decision as Extract<DshPostDecision, { kind: "block" }>;
    const text = blocked.feedback.map((block) => block.text).join("\n");
    expect(text).toContain("downstream block");
    expect(text).toContain("LINT-BROKEN bad.ts");
    expect(blocked.additionalContexts).toEqual([downstreamNote]);
  });

  it("computes each post-edit summary once per file (plan 33 WP-14)", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "echo LINT-BROKEN {file}; exit 1"\n  format:\n    ".ts": "echo FORMAT-BROKEN {file}; exit 1"\non_edit:\n  format: true\n  lint: true\n',
    );
    writeFileSync(join(directory, "bad.ts"), "export const x = 1;\n");
    const { ctx, captured } = stubContext({ exitCode: 1, stdout: "BROKEN bad.ts" });
    apply(ctx);
    summaryCounts.format = 0;
    summaryCounts.lint = 0;
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: "bad.ts" } },
      { isError: false },
      postNext,
    );
    // Failing format and lint each feed a report and a fault log from the
    // same text: one construction per file, not one per use.
    expect(summaryCounts.format).toBe(1);
    expect(summaryCounts.lint).toBe(1);
  });

  it("blocks the tool call on lint findings in standard (model-facing feedback)", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "echo LINT-BROKEN {file}; exit 1"\non_edit:\n  format: false\n  lint: true\n',
    );
    writeFileSync(join(directory, "bad.ts"), "export const x: number = 'nope';\n");
    const { ctx, captured } = stubContext({ exitCode: 1, stdout: "LINT-BROKEN bad.ts" });
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const decision = (await captured.post?.(
      { name: "write", arguments: { file_path: "bad.ts" } },
      { isError: false },
      postNext,
    )) as DshPostDecision | undefined;
    expect(decision?.kind).toBe("block");
    const blocked = decision as Extract<DshPostDecision, { kind: "block" }>;
    expect(blocked.feedback[0].text).toContain("LINT-BROKEN bad.ts");
    expect(blocked.feedback[0].text).toContain("bad.ts");
    expect(blocked.info).toEqual({ name: "opencode-dev-framework", code: "lint-block" });
    // The file is still tracked: the gate sees the edit even though the
    // tool call failed, so the agent cannot sail past via the block itself.
    const steered = { steer: vi.fn(), followup: vi.fn() };
    await captured.stopping?.({ agent: steered, turn: 1 });
    expect(steered.steer).toHaveBeenCalledTimes(1);
  });

  it("never blocks post-execute in advisory (accepts with inline content report)", async () => {
    writeConfig(
      directory,
      'profile: advisory\ncommands:\n  lint:\n    ".ts": "echo LINT-BROKEN {file}; exit 1"\non_edit:\n  format: false\n  lint: true\n',
    );
    writeFileSync(join(directory, "bad.ts"), "export const x = 1;\n");
    const { ctx, captured } = stubContext({ exitCode: 1, stdout: "LINT-BROKEN bad.ts" });
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const decision = await captured.post?.(
      { name: "write", arguments: { file_path: "bad.ts" } },
      { isError: false },
      postNext,
    );
    expect(decision?.kind).toBe("accept");
    expect(decision?.additionalContexts).toBeUndefined();
    expect(postContentText(decision)).toContain("lint failed for bad.ts");
    expect(captured.warns.length).toBe(0);
  });

  it("drains a trailing lint when a second same-file edit lands mid-lint", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "lint-stub {file}"\n  format:\n    ".ts": "format-stub {file}"\non_edit:\n  format: true\n  lint: true\n',
    );
    writeFileSync(join(directory, "a.ts"), "v1\n");
    // Rendezvous: the first lint waits until the sibling post-execute has
    // arrived, forcing the interleaving the final-content drain exists
    // for. Every lint spawn records the live file bytes it observes.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lintCalls = 0;
    const observed: string[] = [];
    const { ctx, captured, spawned } = stubContext(undefined, undefined, async (argv) => {
      if (argv[0] === "lint-stub") {
        observed.push(readFileSync(join(directory, "a.ts"), "utf8"));
        if (lintCalls++ === 0) {
          await gate;
        }
      }
    });
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const exec = { name: "write", arguments: { file_path: "a.ts" } };
    const firstP = captured.post?.(exec, { isError: false }, postNext);
    for (let i = 0; i < 500 && !spawned.some((argv) => argv[0] === "lint-stub"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    writeFileSync(join(directory, "a.ts"), "v2\n");
    // Parked, not awaited: awaiting the coalesced handler before release
    // would deadlock by construction (quiescence needs the release).
    const secondP = captured.post?.(exec, { isError: false }, postNext);
    release();
    const [first, second] = await Promise.all([firstP, secondP]);
    // Initial cycle plus one trailing cycle: the final bytes are linted,
    // and both same-turn surfaces report the final outcome.
    expect(spawned.filter((argv) => argv[0] === "lint-stub")).toHaveLength(2);
    expect(observed).toEqual(["v1\n", "v2\n"]);
    for (const decision of [first, second]) {
      expect(decision?.kind).toBe("accept");
      expect(decision?.additionalContexts).toBeUndefined();
      expect(postContentText(decision)).toContain("lint passed for a.ts");
    }
  });

  it("coalesces a third edit during the trailing lint instead of cutting off", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "lint-stub {file}"\n  format:\n    ".ts": "format-stub {file}"\non_edit:\n  format: true\n  lint: true\n',
    );
    writeFileSync(join(directory, "a.ts"), "v1\n");
    const gates: Array<() => void> = [];
    let lintCalls = 0;
    const observed: string[] = [];
    const { ctx, captured, spawned } = stubContext(undefined, undefined, async (argv) => {
      if (argv[0] === "lint-stub") {
        observed.push(readFileSync(join(directory, "a.ts"), "utf8"));
        const call = lintCalls++;
        if (call < 2) {
          await new Promise<void>((resolve) => {
            gates.push(resolve);
          });
        }
      }
    });
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const exec = { name: "write", arguments: { file_path: "a.ts" } };
    const firstP = captured.post?.(exec, { isError: false }, postNext);
    for (let i = 0; i < 500 && !spawned.some((argv) => argv[0] === "lint-stub"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    writeFileSync(join(directory, "a.ts"), "v2\n");
    const secondP = captured.post?.(exec, { isError: false }, postNext);
    // Let the first cycle finish so the trailing cycle starts and gates on
    // its own lint; the third edit must land while THAT lint is active.
    gates[0]?.();
    for (let i = 0; i < 500 && spawned.filter((a) => a[0] === "lint-stub").length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Third edit lands while the trailing cycle is still gated: the drain
    // must re-arm, not stop after one retry.
    writeFileSync(join(directory, "a.ts"), "v3\n");
    const thirdP = captured.post?.(exec, { isError: false }, postNext);
    gates[1]?.();
    const decisions = await Promise.all([firstP, secondP, thirdP]);
    expect(spawned.filter((argv) => argv[0] === "lint-stub")).toHaveLength(3);
    expect(observed).toEqual(["v1\n", "v2\n", "v3\n"]);
    for (const decision of decisions) {
      expect(decision?.kind).toBe("accept");
    }
  });

  it("treats path aliases as one drain slot, not duplicate work", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "lint-stub {file}"\n  format:\n    ".ts": "format-stub {file}"\non_edit:\n  format: true\n  lint: true\n',
    );
    writeFileSync(join(directory, "a.ts"), "v1\n");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lintCalls = 0;
    const { ctx, captured, spawned } = stubContext(undefined, undefined, async (argv) => {
      if (argv[0] === "lint-stub" && lintCalls++ === 0) {
        await gate;
      }
    });
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const firstP = captured.post?.(
      { name: "write", arguments: { file_path: "a.ts" } },
      { isError: false },
      postNext,
    );
    for (let i = 0; i < 500 && !spawned.some((argv) => argv[0] === "lint-stub"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Same file, different spelling: must coalesce into the active slot,
    // never occupy a second one while the first lint is still running.
    const secondP = captured.post?.(
      { name: "write", arguments: { file_path: "./a.ts" } },
      { isError: false },
      postNext,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(spawned.filter((argv) => argv[0] === "format-stub")).toHaveLength(1);
    expect(spawned.filter((argv) => argv[0] === "lint-stub")).toHaveLength(1);
    release();
    const [first, second] = await Promise.all([firstP, secondP]);
    expect(spawned.filter((argv) => argv[0] === "lint-stub")).toHaveLength(2);
    expect(first?.kind).toBe("accept");
    expect(second?.kind).toBe("accept");
  });

  it("ends a deletion mid-drain in a ghost skip, not a stale block", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "lint-stub {file}"\n  format:\n    ".ts": "format-stub {file}"\non_edit:\n  format: true\n  lint: true\n',
    );
    writeFileSync(join(directory, "a.ts"), "v1\n");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lintCalls = 0;
    // Every lint reports a model fault while the file exists: only the
    // trailing ghost skip may suppress the block, never a stale result.
    const { ctx, captured, spawned } = stubContext(
      { exitCode: 1, stdout: "finding: bad" },
      undefined,
      async (argv) => {
        if (argv[0] === "lint-stub" && lintCalls++ === 0) {
          await gate;
        }
      },
    );
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const exec = { name: "write", arguments: { file_path: "a.ts" } };
    const firstP = captured.post?.(exec, { isError: false }, postNext);
    for (let i = 0; i < 500 && !spawned.some((argv) => argv[0] === "lint-stub"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    rmSync(join(directory, "a.ts"), { force: true });
    const secondP = captured.post?.(exec, { isError: false }, postNext);
    release();
    const [first, second] = await Promise.all([firstP, secondP]);
    // The superseded fault is discarded; the trailing cycle sees the
    // deletion and skips, so neither surface blocks on stale bytes. Both
    // fall through to `next()`: a bare accept with no lint evidence —
    // never a block, never a stale finding. Tracking survives: the gate
    // still sees the (deleted) edit.
    expect(first).toEqual({ kind: "accept" });
    expect(second).toEqual({ kind: "accept" });
    expect(getActiveState()?.tracker.getChangedFiles()).toContain("a.ts");
  });

  it("lintBlockLines blames findings, excuses timeouts/skips/infra", () => {
    const finding: LintOutcome = {
      skipped: false,
      filePath: "a.ts",
      command: ["eslint", "a.ts"],
      result: { stdout: "no-unused-vars", stderr: "", exitCode: 1, timedOut: false },
    };
    const lines = lintBlockLines([finding]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("lint failed for a.ts (exit 1)");
    expect(lines[0]).toContain("no-unused-vars");
    // Timeouts are infra unknowns, not model faults — never block lines.
    expect(
      lintBlockLines([
        {
          skipped: false,
          filePath: "b.ts",
          result: { stdout: "", stderr: "", exitCode: 1, timedOut: true },
        },
      ]),
    ).toEqual([]);
    // Skips, passes, timeouts, 127s, and silent nonzero exits stay silent:
    // timeouts are infra unknowns; 127 is the command-not-found convention
    // (the linter never ran); a nonzero exit with no output anywhere is
    // infra noise, not evidence of findings.
    expect(lintBlockLines([{ skipped: true, filePath: "c.ts", reason: "ghost" }])).toEqual([]);
    expect(
      lintBlockLines([
        {
          skipped: false,
          filePath: "d.ts",
          result: { stdout: "", stderr: "", exitCode: 0, timedOut: false },
        },
      ]),
    ).toEqual([]);
    expect(
      lintBlockLines([
        {
          skipped: false,
          filePath: "e.ts",
          result: { stdout: "", stderr: "", exitCode: 2, timedOut: false },
        },
      ]),
    ).toEqual([]);
    expect(
      lintBlockLines([
        {
          skipped: false,
          filePath: "missing.ts",
          result: { stdout: "", stderr: "spawn eslint ENOENT", exitCode: 127, timedOut: false },
        },
      ]),
    ).toEqual([]);
    // Long linter output is capped, not dumped unbounded into context.
    const long = lintBlockLines([
      {
        skipped: false,
        filePath: "f.ts",
        result: { stdout: "x".repeat(5000), stderr: "", exitCode: 1, timedOut: false },
      },
    ]);
    expect(long).toHaveLength(1);
    expect(long[0]).toContain("(truncated)");
    expect(long[0].length).toBeLessThan(5000);
    // More faults than the cap: first lines plus an omission tail naming
    // the remainder, so one bad multi-file edit cannot flood context.
    const many = Array.from({ length: 7 }, (_, i) => ({
      skipped: false,
      filePath: `m${i}.ts`,
      result: { stdout: `err${i}`, stderr: "", exitCode: 1, timedOut: false },
    }));
    const capped = lintBlockLines(many);
    expect(capped).toHaveLength(6);
    expect(capped[0]).toContain("err0");
    expect(capped[4]).toContain("err4");
    expect(capped[5]).toContain("2 more files: m5.ts, m6.ts");
  });

  it("accepts when the linter itself cannot run (infra stays accept)", async () => {
    writeConfig(
      directory,
      'profile: standard\ncommands:\n  lint:\n    ".ts": "eslint {file}"\non_edit:\n  format: false\n  lint: true\n',
    );
    writeFileSync(join(directory, "tool.ts"), "export const x = 1;\n");
    // Missing binary: the shell reports 127 with spawn text, no findings.
    const { ctx, captured } = stubContext({ exitCode: 127, stderr: "spawn eslint ENOENT" });
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const decision = await captured.post?.(
      { name: "write", arguments: { file_path: "tool.ts" } },
      { isError: false },
      postNext,
    );
    // Not a model fault: accept (the error is logged, the file is tracked,
    // and the gate re-checks) instead of blaming the edit.
    expect(decision?.kind).toBe("accept");
    expect(decision?.additionalContexts).toBeUndefined();
    expect(postContentText(decision)).toContain("lint failed for tool.ts");
  });

  it("turn-stopping inherits same-file review freshness", async () => {
    writeConfig(directory, "profile: standard\n");
    writeFileSync(join(directory, "work.ts"), "export const edited = true;\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    await captured.post?.(
      { name: "write", arguments: { filePath: join(directory, "work.ts") } },
      { isError: false },
      async () => ({ kind: "accept" }),
    );

    const artifact = join(directory, ".dev-framework", "review.md");
    mkdirSync(dirname(artifact), { recursive: true });
    const reviewBody =
      "Scope: work.ts was edited for the DSH review-freshness regression test. " +
      "Findings: pattern-guardian found no duplicated abstractions, style-enforcer found no " +
      "style violations, code-reviewer found no correctness defects, and the lead checked " +
      "the relevant evidence. Resolutions: no blocking findings remained after the review. " +
      "Verification: the focused test and shared completion suite were examined together.";
    writeFileSync(artifact, reviewBody);
    const old = new Date("2026-01-01T00:00:00Z");
    const recent = new Date("2026-01-02T00:00:00Z");
    utimesSync(artifact, old, old);
    utimesSync(join(directory, "work.ts"), recent, recent);

    const nextStep: unknown[] = [];
    const blocked = {
      steer: vi.fn((message: unknown) => nextStep.push(message)),
      followup: vi.fn(),
    };
    await captured.stopping?.({ agent: blocked, turn: 1 });
    expect(nextStep).toHaveLength(1);
    const blockedText = (nextStep[0] as { content: Array<{ text: string }> }).content
      .map((part) => part.text)
      .join("\n");
    expect(blockedText).toContain("stale");
    expect(blockedText).toContain("not written after");

    writeFileSync(artifact, `${reviewBody}\nFresh review written after the final edit.\n`);
    const fresh = { steer: vi.fn(), followup: vi.fn() };
    await captured.stopping?.({ agent: fresh, turn: 1 });
    expect(fresh.steer).not.toHaveBeenCalled();
    expect(fresh.followup).not.toHaveBeenCalled();
  });

  describe("continuity probe (plan 27)", () => {
    const continuityAgent = () => ({
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { id: "ses-continuity-1" } },
    });

    const turnEvent = (seq: number, kind: string) => ({
      type: "turn/end",
      seq,
      time: 1700000000000 + seq,
      data: { turn: 1, reason: { kind } },
    });

    function withSessionQuery(
      ctx: DshContext,
      events: Array<Record<string, unknown>> | Error,
      onCall?: () => void,
    ): DshContext {
      const query = {
        readSession:
          events instanceof Error
            ? async () => {
                throw events;
              }
            : async () => {
                onCall?.();
                return { events: events.map((event) => ({ ...event })) };
              },
      };
      return {
        ...ctx,
        get: (name: string) => (name === "sessionQuery" ? query : undefined),
      } as unknown as DshContext;
    }

    async function statusText(captured: Captured, agent: unknown): Promise<string> {
      const status = captured.registered.find((r) => r.name === "df-status");
      const out = (await status?.handler({ agent, rawInput: "" })) as {
        kind: string;
        text: string;
      };
      return out.text;
    }

    it("reports resumed-interrupted for a log with an interrupted tail", async () => {
      writeConfig(directory, "profile: standard\n");
      const { ctx, captured } = stubContext();
      apply(
        withSessionQuery(ctx, [
          { type: "turn/start", seq: 1, time: 1700000000000, data: { turn: 1 } },
          turnEvent(2, "interrupted"),
        ]),
      );
      const agent = continuityAgent();
      await captured.stopping?.({ agent, turn: 1 });
      // No verdict delta: clean tree still passes with no steer.
      expect(agent.steer).not.toHaveBeenCalled();
      expect(await statusText(captured, agent)).toContain(
        "Continuity (this session): resumed after interruption",
      );
    });

    it("reports clean for a balanced log", async () => {
      writeConfig(directory, "profile: standard\n");
      const { ctx, captured } = stubContext();
      apply(
        withSessionQuery(ctx, [
          { type: "turn/start", seq: 1, time: 1700000000000, data: { turn: 1 } },
          turnEvent(2, "completed"),
        ]),
      );
      const agent = continuityAgent();
      await captured.stopping?.({ agent, turn: 1 });
      expect(await statusText(captured, agent)).toContain("Continuity (this session): clean");
    });

    it("reports unknown without querying for fallback turn identities", async () => {
      writeConfig(directory, "profile: standard\n");
      const { ctx, captured } = stubContext();
      const onCall = vi.fn();
      apply(withSessionQuery(ctx, [turnEvent(1, "interrupted")], onCall));
      const agent = { steer: vi.fn(), followup: vi.fn() };
      await captured.stopping?.({ agent, turn: 1 });
      expect(onCall).not.toHaveBeenCalled();
      expect(await statusText(captured, agent)).toContain("Continuity (this session): unknown");
    });

    it("reports unknown when the seam is absent and marks it unavailable", async () => {
      writeConfig(directory, "profile: standard\n");
      const { ctx, captured } = stubContext();
      apply(ctx);
      const agent = continuityAgent();
      await captured.stopping?.({ agent, turn: 1 });
      const text = await statusText(captured, agent);
      expect(text).toContain("Continuity (this session): unknown");
      expect(text).toContain("sessionQuery: unavailable");
    });

    it("reports unknown when the query throws and the gate still passes", async () => {
      writeConfig(directory, "profile: standard\n");
      const { ctx, captured } = stubContext();
      apply(withSessionQuery(ctx, new Error("corpus boom")));
      const agent = continuityAgent();
      await captured.stopping?.({ agent, turn: 1 });
      expect(agent.steer).not.toHaveBeenCalled();
      expect(await statusText(captured, agent)).toContain("Continuity (this session): unknown");
    });

    it("shares one query across concurrent stopping and status callers", async () => {
      writeConfig(directory, "profile: standard\n");
      const { ctx, captured } = stubContext();
      const onCall = vi.fn();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const query = {
        readSession: async () => {
          onCall();
          await gate;
          return { events: [] };
        },
      };
      apply({
        ...ctx,
        get: (name: string) => (name === "sessionQuery" ? query : undefined),
      } as unknown as DshContext);
      const agent = continuityAgent();
      const status = captured.registered.find((r) => r.name === "df-status");
      const racing = Promise.all([
        captured.stopping?.({ agent, turn: 1 }),
        status?.handler({ agent, rawInput: "" }),
      ]);
      await Promise.resolve();
      release();
      await racing;
      expect(onCall).toHaveBeenCalledTimes(1);
    });

    it("reports clean for an empty log and resolves via the direct property", async () => {
      writeConfig(directory, "profile: standard\n");
      const { ctx, captured } = stubContext();
      const query = { readSession: async () => ({ events: [] }) };
      apply({ ...ctx, sessionQuery: query } as unknown as DshContext);
      const agent = continuityAgent();
      await captured.stopping?.({ agent, turn: 1 });
      expect(agent.steer).not.toHaveBeenCalled();
      expect(await statusText(captured, agent)).toContain("Continuity (this session): clean");
    });

    it("reports unknown for an unreadable log shape and for a missing invocation", async () => {
      writeConfig(directory, "profile: standard\n");
      const { ctx, captured } = stubContext();
      const query = { readSession: async () => ({ events: "torn" }) };
      apply({
        ...ctx,
        get: () => {
          throw new Error("no facade get");
        },
        sessionQuery: query,
      } as unknown as DshContext);
      const agent = continuityAgent();
      await captured.stopping?.({ agent, turn: 1 });
      expect(await statusText(captured, agent)).toContain("Continuity (this session): unknown");
      const status = captured.registered.find((r) => r.name === "df-status");
      const out = (await status?.handler()) as { kind: string; text: string };
      expect(out.text).toContain("Continuity (this session): unknown");
    });

    it("marks sessionQuery available in the seams snapshot when mounted", async () => {
      writeConfig(directory, "profile: standard\n");
      const { ctx, captured } = stubContext();
      apply(withSessionQuery(ctx, []));
      const status = captured.registered.find((r) => r.name === "df-status");
      const out = (await status?.handler()) as { kind: string; text: string };
      expect(out.text).toContain("sessionQuery: available");
    });
  });

  it("pre-aborted turn-stopping performs no work or state mutation (plan 33 WP-08)", async () => {
    writeConfig(directory, "profile: standard\n");
    writeFileSync(join(directory, "work.ts"), "export const y = 2;\n");
    const { ctx, captured, spawned } = stubContext();
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    expect(spawned).toEqual([]);
    const runtimeRel = join(".dev-framework", "runtime-status.json");
    // The mount stamp is fire-and-forget: wait for its content to land
    // (under full-suite load the async drift scan can lag the file).
    let armedSnapshot = "";
    const deadline = Date.now() + 15000;
    while (!armedSnapshot.includes("armed") && Date.now() < deadline) {
      try {
        armedSnapshot = readFileSync(join(directory, runtimeRel), "utf8");
      } catch {
        // Not written yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(armedSnapshot).toContain("armed");
    // Gate blocks (missing review) but the turn is dead: no gate spawn,
    // no block accounting, no stamp, and no steer/followup that would
    // wake a *new* turn with stale feedback.
    const dead = { steer: vi.fn(), followup: vi.fn() };
    await captured.stopping?.({ agent: dead, turn: 1, signal: AbortSignal.abort() });
    expect(dead.steer).not.toHaveBeenCalled();
    expect(dead.followup).not.toHaveBeenCalled();
    expect(spawned).toEqual([]);
    expect(readFileSync(join(directory, runtimeRel), "utf8")).toBe(armedSnapshot);
    // The dead turn recorded nothing: the next live turn blocks as the
    // first block, not the second.
    const live = { steer: vi.fn(), followup: vi.fn() };
    await captured.stopping?.({ agent: live, turn: 2 });
    expect(live.steer).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(live.steer.mock.calls[0]?.[0] ?? "")).toContain("block 1/3");
  });

  it("an abort mid-git terminates the parked subprocess and records nothing (plan 33 WP-13)", async () => {
    writeConfig(directory, "profile: standard\n");
    writeFileSync(join(directory, "work.ts"), "export const y = 2;\n");
    const controller = new AbortController();
    const { ctx, captured, spawned } = stubContext(undefined, ["goal"], (argv) => {
      if (argv[0] === "git" && !controller.signal.aborted) {
        // Park discovery until the abort lands, like a real child killed
        // mid-command. Later turns (already aborted) run through.
        return new Promise<void>((resolve) => {
          controller.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return undefined;
    });
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    const dead = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { id: "ses-abort" } },
    };
    const pending = captured.stopping?.({ agent: dead, turn: 1, signal: controller.signal });
    for (let i = 0; i < 500 && !spawned.some((argv) => argv[0] === "git"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(spawned.some((argv) => argv[0] === "git")).toBe(true);
    controller.abort();
    await pending;
    // The killed discovery ends the evaluation: no verdict, no steer,
    // no followup — and nothing recorded against the session.
    expect(dead.steer).not.toHaveBeenCalled();
    expect(dead.followup).not.toHaveBeenCalled();
    expect(spawned.every((argv) => argv[0] === "git")).toBe(true);
    const live = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { id: "ses-abort" } },
    };
    await captured.stopping?.({ agent: live, turn: 2 });
    expect(live.steer).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(live.steer.mock.calls[0]?.[0] ?? "")).toContain("block 1/3");
  });

  it("abort landing mid-gate skips stamp, specialists, and steer (plan 33 WP-08)", async () => {
    writeConfig(directory, "profile: standard\n");
    writeFileSync(join(directory, "work.ts"), "export const y = 2;\n");
    const activations: unknown[] = [];
    const controller = new AbortController();
    const { ctx, captured } = stubContext(undefined, ["goal"], (argv) => {
      // Abort as soon as gate work spawns: the entry check sees a live
      // turn, the post-await check must see the dead one.
      if (argv[0] === "git") {
        controller.abort();
      }
      return undefined;
    });
    apply({
      ...ctx,
      subagents: {
        getProvider: () => ({ capabilities: { outputSchema: true } }),
        startActivation: async (request: unknown) => {
          activations.push(request);
          return { name: "spec-review-1" };
        },
      },
    } as unknown as DshContext);
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    const runtimeRel = join(".dev-framework", "runtime-status.json");
    let armedSnapshot = "";
    const deadline = Date.now() + 15000;
    while (!armedSnapshot.includes("armed") && Date.now() < deadline) {
      try {
        armedSnapshot = readFileSync(join(directory, runtimeRel), "utf8");
      } catch {
        // Not written yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const agent = { steer: vi.fn(), followup: vi.fn() };
    await captured.stopping?.({ agent, turn: 1, signal: controller.signal });
    expect(agent.steer).not.toHaveBeenCalled();
    expect(agent.followup).not.toHaveBeenCalled();
    expect(activations).toEqual([]);
    expect(readFileSync(join(directory, runtimeRel), "utf8")).toBe(armedSnapshot);
  });

  it("turn-stopping blocks termination on red and stays silent on pass", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    // No changed files: gate skips, verdict passes, and the host may stop.
    const quiet = { steer: vi.fn(), followup: vi.fn() };
    await captured.stopping?.({ agent: quiet, turn: 1 });
    expect(quiet.steer).not.toHaveBeenCalled();
    expect(quiet.followup).not.toHaveBeenCalled();
    // Track a file via post-execute (no review artifact on disk): the review
    // requirement blocks and steer enqueues the failure as same-turn work.
    writeFileSync(join(directory, "work.ts"), "export const y = 2;\n");
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    const nextStep: unknown[] = [];
    const blocked = {
      steer: vi.fn((message: unknown) => {
        nextStep.push(message);
      }),
      followup: vi.fn(),
    };
    await captured.stopping?.({ agent: blocked, turn: 1 });
    expect(blocked.steer).toHaveBeenCalledTimes(1);
    expect(blocked.followup).not.toHaveBeenCalled();
    // The host awaits turn-stopping listeners and breaks only when nextStep
    // is empty. This non-empty queue is the behavioral completion block.
    expect(nextStep).toHaveLength(1);
    // Resume-shaping: every host-committed message event needs a non-empty
    // data.id, so the blocking message carries one.
    const blockedMsg = nextStep[0] as { id?: unknown };
    expect(typeof blockedMsg.id).toBe("string");
    expect((blockedMsg.id as string).length).toBeGreaterThan(0);
  });

  it("turn-stopping defers gate commands on a missing review (Plan 31 Proposal B)", async () => {
    // Gate commands would fail if they ran (exit 1 stub): the missing
    // review must block first, before any spawn.
    writeConfig(directory, 'profile: standard\ncommands:\n  typecheck: "false"\n');
    const { ctx, captured, spawned } = stubContext({ exitCode: 1 });
    apply(ctx);
    writeFileSync(join(directory, "work.ts"), "export const y = 2;\n");
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    const beforeStopping = spawned.length;
    const nextStep: unknown[] = [];
    const blocked = {
      steer: vi.fn((message: unknown) => nextStep.push(message)),
      followup: vi.fn(),
    };
    await captured.stopping?.({ agent: blocked, turn: 1 });
    expect(blocked.steer).toHaveBeenCalledTimes(1);
    expect(blocked.followup).not.toHaveBeenCalled();
    const blockedText = (nextStep[0] as { content: Array<{ text: string }> }).content
      .map((part) => part.text)
      .join("\n");
    expect(blockedText).toContain("peer-review loop has not run");
    expect(blockedText).toContain("deferred");
    expect(blockedText).toContain("unknown");
    // Proposal A prefill rides the deferred block too.
    expect(blockedText).toContain("Suggested review skeleton");
    // No gate command ran after the track: only git probes (which fail
    // closed → no repo under the exit-1 stub).
    expect(spawned.slice(beforeStopping).filter((argv) => argv[0] !== "git")).toEqual([]);
  });

  it("df-verify still runs commands when review is unmet (Plan 31 Proposal B)", async () => {
    writeConfig(directory, 'profile: standard\ncommands:\n  typecheck: "false"\n');
    const { ctx, captured, spawned } = stubContext({ exitCode: 1 });
    apply(ctx);
    writeFileSync(join(directory, "work.ts"), "export const y = 2;\n");
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    const verify = captured.registered.find((r) => r.name === "df-verify");
    const decision = (await verify?.handler({ agent: {}, rawInput: "" })) as {
      kind: string;
      text: string;
    };
    expect(decision.kind).toBe("success");
    expect(decision.text).toContain("DEV_FRAMEWORK_VERDICT: FAIL");
    // Manual verification is not review-first: the failing command ran.
    expect(spawned.filter((argv) => argv[0] !== "git")).toContainEqual(["false"]);
  });

  it("stamps a unique id on every gate message (resume-shaping)", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    // Block the gate: tracked file, no review artifact.
    writeFileSync(join(directory, "work.ts"), "export const y = 2;\n");
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    const agent = { steer: vi.fn(), followup: vi.fn() };
    await captured.stopping?.({ agent, turn: 1 });
    const ids = agent.followup.mock.calls
      .concat(agent.steer.mock.calls)
      .map((call) => (call[0] as { id?: unknown }).id);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(typeof id).toBe("string");
      expect((id as string).length).toBeGreaterThan(0);
    }
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("gate steer carries the framework-owned notice source kind", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    writeFileSync(join(directory, "work.ts"), "export const y = 2;\n");
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    const agent = { steer: vi.fn(), followup: vi.fn() };
    await captured.stopping?.({ agent, turn: 1 });
    const message = agent.steer.mock.calls[0]?.[0] as {
      content: Array<{ text: string }>;
      source: { kind: string; form?: string; summary?: string };
    };
    expect(message.source.kind).toBe("opencode-dev-framework");
    expect(message.source.form).toBe("notice");
    expect(message.source.summary).toBe("Completion gate blocked (block 1/3)");
    expect(message.content[0].text).toContain("opencode-dev-framework completion gate");
    // No steer seam: the followup fallback carries the same message source.
    const fallback = { followup: vi.fn() };
    await captured.stopping?.({ agent: fallback, turn: 1 });
    const delivered = fallback.followup.mock.calls[0]?.[0] as {
      source: { kind: string; form?: string };
    };
    expect(delivered.source.kind).toBe("opencode-dev-framework");
    expect(delivered.source.form).toBe("notice");
  });

  it("failed writes still track (gate sees partial applies)", async () => {
    writeConfig(directory, "profile: standard\n");
    writeFileSync(join(directory, "half.ts"), "export const z = 3;\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    // Error status: no format/lint, no contexts — but the file is tracked,
    // so the next turn-stopping gate blocks on the missing review.
    const decision = await captured.post?.(
      { name: "write", arguments: { file_path: "half.ts" } },
      { isError: true },
      postNext,
    );
    expect(decision).toEqual({ kind: "accept" });
    const steered = { steer: vi.fn(), followup: vi.fn() };
    await captured.stopping?.({ agent: steered, turn: 1 });
    expect(steered.steer).toHaveBeenCalledTimes(1);
  });

  it("unconfigured file types pass through silently (no skip-noise)", async () => {
    writeConfig(directory, "profile: standard\n");
    writeFileSync(join(directory, "notes.txt"), "plain text\n");
    const { ctx, captured, spawned } = stubContext();
    apply(ctx);
    const postNext = async () => ({ kind: "accept" as const });
    const decision = await captured.post?.(
      { name: "write", arguments: { file_path: "notes.txt" } },
      { isError: false },
      postNext,
    );
    // No lint/format command for .txt: clean passthrough, no subprocess,
    // no agent-visible contexts.
    expect(decision).toEqual({ kind: "accept" });
    expect(spawned).toEqual([]);
  });

  it("turn-stopping stays silent when the kill switch is set", async () => {
    writeConfig(directory, "profile: off\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const agent = { steer: vi.fn(), followup: vi.fn() };
    await captured.stopping?.({ agent, turn: 1 });
    expect(agent.steer).not.toHaveBeenCalled();
    expect(agent.followup).not.toHaveBeenCalled();
  });

  it("registers df-status via dsh-commands", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    expect(captured.registered.map((r) => r.name)).toContain("df-status");
  });

  it("df-status names the adapter formatter and reports seam availability", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const status = captured.registered.find((r) => r.name === "df-status");
    const out = (await status?.handler()) as { kind: string; text: string };
    expect(out.text).toContain("format-then-lint in post-execute");
    expect(out.text).not.toContain("OpenCode core's job");
    // Stub mounts tools + goals, not approval: degraded reads degraded.
    expect(out.text).toContain("tools: available (agent tools live)");
    expect(out.text).toContain("goals: available");
    expect(out.text).toContain("approval: unavailable (warns allow + log)");
  });

  it("df-status reports the approval seam when the host mounts it", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply({ ...ctx, approval: {} } as unknown as DshContext);
    const status = captured.registered.find((r) => r.name === "df-status");
    const out = (await status?.handler()) as { kind: string; text: string };
    expect(out.text).toContain("approval: available (warns ask the human)");
  });

  it("pre-step prepends the constitution on the first step of a session", async () => {
    writeFileSync(join(directory, "TEAM.md"), "# Team Rules\nDo the thing.");
    writeConfig(directory, 'profile: standard\nrules:\n  - "TEAM.md"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const passthrough = { kind: "enter", messages: [userMessage] };
    const next = async () => passthrough;
    const decision = (await captured.preStep?.(
      { agent: {}, messages: [userMessage], turn: 1 },
      next,
    )) as {
      kind: string;
      messages: Array<{ content: Array<{ text: string }> }>;
    };
    expect(decision?.kind).toBe("enter");
    expect(decision.messages[0].content[0].text).toContain("Team Rules");
    expect(decision.messages[decision.messages.length - 1]).toEqual(userMessage);
  });

  it("pre-step composes its prepend with downstream listeners via next()", async () => {
    writeFileSync(join(directory, "TEAM.md"), "# Team Rules\nDo the thing.");
    writeConfig(directory, 'profile: standard\nrules:\n  - "TEAM.md"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const downstreamMessage = {
      role: "user",
      content: [{ type: "text", text: "AGENTS.md instructions" }],
      source: { kind: "user" },
    };
    const next = vi.fn(async () => ({
      kind: "enter" as const,
      messages: [userMessage, downstreamMessage],
    }));
    const decision = (await captured.preStep?.(
      { agent: {}, messages: [userMessage], turn: 1 },
      next,
    )) as {
      kind: string;
      messages: Array<{ content: Array<{ text: string }> }>;
    };
    // Downstream listeners must run and their messages must survive the
    // prepend merge (0.3.0 mounts agent-instructions/tool-skill downstream).
    expect(next).toHaveBeenCalledTimes(1);
    expect(decision.kind).toBe("enter");
    const texts = decision.messages.map((message) => message.content[0].text);
    expect(texts.some((text) => text.includes("Team Rules"))).toBe(true);
    expect(texts).toContain("AGENTS.md instructions");
    expect(decision.messages[decision.messages.length - 1]).toEqual(downstreamMessage);
  });

  it("pre-step honors a downstream reject without prepending", async () => {
    writeFileSync(join(directory, "TEAM.md"), "# Team Rules\nDo the thing.");
    writeConfig(directory, 'profile: standard\nrules:\n  - "TEAM.md"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const rejected = { kind: "reject" as const };
    const next = vi.fn(async () => rejected);
    const decision = await captured.preStep?.(
      { agent: {}, messages: [userMessage], turn: 1 },
      next,
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(decision).toBe(rejected);
  });

  it("prepends the constitution as plain text (no markup wrapper)", async () => {
    writeFileSync(join(directory, "TEAM.md"), "# Team Rules\nDo the thing.");
    writeConfig(directory, 'profile: standard\nrules:\n  - "TEAM.md"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async () => ({ kind: "enter", messages: [userMessage] });
    const decision = (await captured.preStep?.(
      { agent: {}, messages: [userMessage], turn: 1 },
      next,
    )) as {
      kind: string;
      messages: Array<{ content: Array<{ text: string }>; source: { kind: string } }>;
    };
    const first = decision.messages[0].content[0].text;
    // Full rules text, no HTML wrapper: DSH renders raw HTML literally.
    expect(first).toContain("Team Rules");
    expect(first).not.toContain("<details>");
    expect(first).not.toContain("</details>");
    // Durable instructions keep the default "user" kind so they survive
    // compaction — injected once per session, never re-injected.
    for (const message of decision.messages.slice(0, -1)) {
      expect(message.source.kind).toBe("user");
    }
  });

  it("registers the constitution as a hidden system-prompt section (plan 34)", async () => {
    writeFileSync(join(directory, "TEAM.md"), "# Team Rules\nDo the thing.");
    writeConfig(directory, 'profile: standard\nrules:\n  - "TEAM.md"\n');
    const { ctx, captured } = stubContext(undefined, undefined, undefined, { systemPrompt: true });
    // Mount templates current so no drift noise leaks into assertions.
    const { installTemplates } = await import("../src/core/installer.js");
    await installTemplates(directory, { skipExisting: true });
    apply(ctx);
    expect(captured.sections.length).toBe(1);
    const { definition } = captured.sections[0];
    expect(definition.name).toBe("odf-constitution");
    expect(typeof definition.order).toBe("number");
    // Literal text: rule bodies with {{...}} must never hit the host's
    // strict variable interpolation.
    expect(definition.interpolate).toBe(false);
    expect(typeof definition.text).toBe("function");
    // Drive one pre-step: the section path loads the constitution into
    // state (self-heal) and the provider serves it — no transcript message.
    await captured.preStep?.({ agent: {}, messages: [userMessage], turn: 1 }, async () => ({
      kind: "enter",
      messages: [userMessage],
    }));
    expect((definition.text as () => string)()).toContain("Team Rules");
  });

  it("pre-step prepends nothing visible when the hidden section is live (plan 34)", async () => {
    writeFileSync(join(directory, "TEAM.md"), "# Team Rules\nDo the thing.");
    writeConfig(directory, 'profile: standard\nrules:\n  - "TEAM.md"\n');
    const { installTemplates } = await import("../src/core/installer.js");
    await installTemplates(directory, { skipExisting: true });
    const { ctx, captured } = stubContext(undefined, undefined, undefined, { systemPrompt: true });
    const dispose = apply(ctx);
    const passthrough = { kind: "enter", messages: [userMessage] };
    const next = async () => passthrough;
    const decision = (await captured.preStep?.(
      { agent: {}, messages: [userMessage], turn: 1 },
      next,
    )) as {
      kind: string;
      messages: Array<{ content: Array<{ text: string }> }>;
    };
    // Display-wise nothing: no constitution bubble for the user to scroll
    // past — the model reads it from the system prompt instead.
    expect(JSON.stringify(decision.messages)).not.toContain("Team Rules");
    expect(decision).toBe(passthrough);
    dispose();
    expect(captured.sections[0].disposed).toBe(true);
  });

  it("pre-step falls back to the visible prepend without the system-prompt seam (plan 34)", async () => {
    writeFileSync(join(directory, "TEAM.md"), "# Team Rules\nDo the thing.");
    writeConfig(directory, 'profile: standard\nrules:\n  - "TEAM.md"\n');
    // No systemPrompt on the stub: the old visible fallback still serves
    // the constitution so the model never works without rules.
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async () => ({ kind: "enter", messages: [userMessage] });
    const decision = (await captured.preStep?.(
      { agent: {}, messages: [userMessage], turn: 1 },
      next,
    )) as {
      kind: string;
      messages: Array<{ content: Array<{ text: string }> }>;
    };
    expect(decision?.kind).toBe("enter");
    expect(JSON.stringify(decision.messages)).toContain("Team Rules");
  });

  it("pre-step passes through once the session already received it", async () => {
    writeFileSync(join(directory, "TEAM.md"), "# Team Rules\nDo the thing.");
    writeConfig(directory, 'profile: standard\nrules:\n  - "TEAM.md"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const passthrough = { kind: "enter", messages: [userMessage] };
    const next = async () => passthrough;
    await captured.preStep?.({ agent: {}, messages: [userMessage], turn: 1 }, next);
    const second = await captured.preStep?.({ agent: {}, messages: [userMessage], turn: 1 }, next);
    expect(second).toBe(passthrough);
  });

  it("pre-step injects again for a new session", async () => {
    writeFileSync(join(directory, "TEAM.md"), "# Team Rules\nDo the thing.");
    writeConfig(directory, 'profile: standard\nrules:\n  - "TEAM.md"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async () => ({ kind: "enter", messages: [userMessage] });
    const first = (await captured.preStep?.(
      { agent: {}, messages: [userMessage], turn: 1 },
      next,
    )) as {
      kind: string;
    };
    const second = (await captured.preStep?.(
      { agent: {}, messages: [userMessage], turn: 2 },
      next,
    )) as {
      kind: string;
    };
    expect(first?.kind).toBe("enter");
    expect(second?.kind).toBe("enter");
  });

  it("config-triggered reinjection does not repeat the startup drift mention (plan 33 WP-09.4)", async () => {
    writeConfig(directory, "profile: standard\n");
    const { installTemplates } = await import("../src/core/installer.js");
    const installed = await installTemplates(directory, { skipExisting: true });
    const first = installed.created[0] as string;
    writeFileSync(join(directory, first), "customized", "utf8");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const agent = { session: { header: { id: "ses-drift" } } };
    const next = async () => ({ kind: "enter", messages: [userMessage] });
    const startup = (await captured.preStep?.(
      { agent, messages: [userMessage], turn: 1 },
      next,
    )) as {
      kind: string;
      messages: Array<{ content: Array<{ text: string }> }>;
    };
    expect(startup?.kind).toBe("enter");
    expect(JSON.stringify(startup.messages)).toContain("have drifted");
    // Outlast the 1s reload throttle, then touch the config: the next
    // pre-step reinjects the constitution but must not mention drift
    // a second time.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    writeConfig(directory, "profile: standard\n# touch\n");
    const reinjected = (await captured.preStep?.(
      { agent, messages: [userMessage], turn: 2 },
      next,
    )) as {
      kind: string;
      messages: Array<{ content: Array<{ text: string }> }>;
    };
    expect(reinjected?.kind).toBe("enter");
    expect(reinjected.messages.length).toBeGreaterThan(1);
    expect(JSON.stringify(reinjected.messages)).not.toContain("have drifted");
  });

  it("pre-step passes through untouched when the kill switch is set", async () => {
    writeConfig(directory, "profile: off\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const passthrough = { kind: "enter", messages: [userMessage] };
    const next = async () => passthrough;
    const decision = await captured.preStep?.(
      { agent: {}, messages: [userMessage], turn: 1 },
      next,
    );
    expect(decision).toBe(passthrough);
  });

  it("df-goal creates a verified host goal", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const goal = captured.registered.find((r) => r.name === "df-goal");
    expect(goal).toBeDefined();
    const decision = (await goal?.handler({ agent: {}, rawInput: "Ship the thing" })) as {
      kind: string;
      text: string;
    };
    expect(decision.kind).toBe("success");
    expect(captured.goalsCreated).toHaveLength(1);
    expect(captured.goalsCreated[0]?.objective).toContain("Ship the thing");
    expect(captured.goalsCreated[0]?.objective).toContain("dev_framework_verify");
  });

  it("df-goal rejects an empty objective without touching the host", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const goal = captured.registered.find((r) => r.name === "df-goal");
    const decision = (await goal?.handler({ agent: {}, rawInput: "   " })) as {
      kind: string;
      text: string;
    };
    expect(decision.kind).toBe("error");
    expect(decision.text).toMatch(/objective/i);
    expect(captured.goalsCreated).toHaveLength(0);
  });

  it("df-goal fails closed when native /goal is missing", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext(undefined, []);
    apply(ctx);
    const goal = captured.registered.find((r) => r.name === "df-goal");
    const decision = (await goal?.handler({ agent: {}, rawInput: "Ship the thing" })) as {
      kind: string;
      text: string;
    };
    expect(decision.kind).toBe("error");
    expect(decision.text).toContain("native /goal");
    expect(captured.goalsCreated).toHaveLength(0);
  });

  it("df-verify reports the gate summary", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const verify = captured.registered.find((r) => r.name === "df-verify");
    const decision = (await verify?.handler({ agent: {}, rawInput: "" })) as {
      kind: string;
      text: string;
    };
    expect(decision.kind).toBe("success");
    expect(decision.text).toContain("DEV_FRAMEWORK_VERDICT");
  });

  it("a child killed by a signal is reported as such, not as a failing run", async () => {
    // Review duty off: this test is about the step's wording, not the block
    // that would otherwise dominate the summary.
    writeConfig(
      directory,
      'profile: standard\ngate:\n  require_review: false\ncommands:\n  typecheck: "sleep 999"\n',
    );
    // The host reports the killing signal and no exit code; the adapter must
    // carry both through, so the block says the run never finished instead of
    // claiming a failure with a synthesized exit code.
    const { ctx, captured } = stubContext({ exitCode: null, signal: "SIGTERM" });
    apply(ctx);
    // The gate skips unchanged trees: a tracked edit makes the command run.
    writeFileSync(join(directory, "work.ts"), "export const y = 2;\n");
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      async () => ({ kind: "accept" as const }),
    );
    const verify = captured.registered.find((r) => r.name === "df-verify");
    const decision = (await verify?.handler({ agent: {}, rawInput: "" })) as {
      kind: string;
      text: string;
    };
    expect(decision.text).toContain("typecheck: failed (killed by SIGTERM — no completed run)");
  });

  it("df-verify with an aborted invocation signal reports FAIL without running gate commands", async () => {
    writeConfig(directory, 'profile: standard\ncommands:\n  typecheck: "false"\n');
    const { ctx, captured, spawned } = stubContext({ exitCode: 1 });
    apply(ctx);
    const verify = captured.registered.find((r) => r.name === "df-verify");
    const controller = new AbortController();
    controller.abort();
    const decision = (await verify?.handler({
      agent: {},
      rawInput: "",
      signal: controller.signal,
    })) as {
      kind: string;
      text: string;
    };
    expect(decision.kind).toBe("success");
    expect(decision.text.startsWith("DEV_FRAMEWORK_VERDICT: FAIL")).toBe(true);
    // Pre-aborted: no gate command spawned (git probes filtered, as elsewhere).
    expect(spawned.filter((argv) => argv[0] !== "git")).toEqual([]);
  });

  it("dev_framework_verify tool forwards a host-attached execution signal", async () => {
    writeConfig(directory, 'profile: standard\ncommands:\n  typecheck: "false"\n');
    const { ctx, captured, spawned } = stubContext({ exitCode: 1 });
    apply(ctx);
    const find = (name: string) => captured.tools.find((t) => t.name === name);
    const controller = new AbortController();
    controller.abort();
    const out = (await find("dev_framework_verify")?.execute(
      {},
      { signal: controller.signal },
    )) as string;
    expect(out.startsWith("DEV_FRAMEWORK_VERDICT: FAIL")).toBe(true);
    expect(spawned.filter((argv) => argv[0] !== "git")).toEqual([]);
  });

  it("df-profile switches profile and rejects unknown names", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const profile = captured.registered.find((r) => r.name === "df-profile");
    const ok = (await profile?.handler({ agent: {}, rawInput: "advisory" })) as {
      kind: string;
      text: string;
    };
    expect(ok.kind).toBe("success");
    expect(ok.text).toContain("advisory");
    const bad = (await profile?.handler({ agent: {}, rawInput: "bogus" })) as {
      kind: string;
      text: string;
    };
    expect(bad.kind).toBe("error");
    expect(bad.text).toContain("Unknown profile");
  });

  it("df-init scaffolds an empty project and hands the brief via followup", async () => {
    const { ctx, captured } = stubContext();
    apply(ctx);
    const init = captured.registered.find((r) => r.name === "df-init");
    const followupImpl = vi.fn();
    // Receiver-enforcing: the handoff must keep the host method's
    // receiver (same class as the tools.register fix).
    const agent: { followup(this: unknown, m: unknown): void } = {
      followup(this: unknown) {
        if (this !== agent) {
          throw new TypeError("followup called without agent receiver");
        }
        followupImpl();
      },
    };
    const decision = (await init?.handler({ agent, rawInput: "" })) as {
      kind: string;
      text: string;
    };
    expect(decision.kind).toBe("success");
    expect(followupImpl).toHaveBeenCalledTimes(1);
    expect(existsSync(join(directory, ".dev-framework.yml"))).toBe(true);
    expect(existsSync(join(directory, ".opencode-dev-framework.yml"))).toBe(false);
  });

  it("df-init-semgrep is registered and hands the precondition report off", async () => {
    registerStubInitFlows();
    const { ctx, captured } = stubContext();
    apply(ctx);
    const wiring = captured.registered.find((r) => r.name === "df-init-semgrep");
    expect(wiring).toBeDefined();
    const followupImpl = vi.fn();
    const decision = (await wiring?.handler({
      agent: { followup: followupImpl },
      rawInput: "",
    })) as { kind: string; text: string };
    expect(decision.kind).toBe("success");
    // No translator is loaded in this environment, so the flow reports
    // its install guidance through the handoff instead of staying silent.
    expect(followupImpl).toHaveBeenCalledTimes(1);
    expect(decision.text).toContain("setup report handed to the session");
  });

  it("df-init-semgrep --refresh parses through and --bogus is rejected", async () => {
    registerStubInitFlows();
    const { ctx, captured } = stubContext();
    apply(ctx);
    const wiring = captured.registered.find((r) => r.name === "df-init-semgrep");
    expect(wiring).toBeDefined();
    const followupImpl = vi.fn();
    const refreshed = (await wiring?.handler({
      agent: { followup: followupImpl },
      rawInput: "--refresh",
    })) as { kind: string; text: string };
    expect(refreshed.kind).toBe("success");
    const bogus = (await wiring?.handler({
      agent: { followup: vi.fn() },
      rawInput: "--bogus",
    })) as { kind: string; text: string };
    expect(bogus.kind).toBe("error");
    expect(bogus.text).toContain("Unexpected /df-init-semgrep argument");
  });

  it("df-init-tsc is registered and hands the precondition report off", async () => {
    registerStubInitFlows();
    const { ctx, captured } = stubContext();
    apply(ctx);
    const wiring = captured.registered.find((r) => r.name === "df-init-tsc");
    expect(wiring).toBeDefined();
    const followupImpl = vi.fn();
    const decision = (await wiring?.handler({
      agent: { followup: followupImpl },
      rawInput: "",
    })) as { kind: string; text: string };
    expect(decision.kind).toBe("success");
    // No translator is loaded in this environment, so the flow reports
    // its install guidance through the handoff instead of staying silent.
    expect(followupImpl).toHaveBeenCalledTimes(1);
    expect(decision.text).toContain("setup report handed to the session");
  });

  it("df-init-tsc --refresh parses through and --bogus is rejected", async () => {
    registerStubInitFlows();
    const { ctx, captured } = stubContext();
    apply(ctx);
    const wiring = captured.registered.find((r) => r.name === "df-init-tsc");
    expect(wiring).toBeDefined();
    const followupImpl = vi.fn();
    const refreshed = (await wiring?.handler({
      agent: { followup: followupImpl },
      rawInput: "--refresh",
    })) as { kind: string; text: string };
    expect(refreshed.kind).toBe("success");
    const bogus = (await wiring?.handler({
      agent: { followup: vi.fn() },
      rawInput: "--bogus",
    })) as { kind: string; text: string };
    expect(bogus.kind).toBe("error");
    expect(bogus.text).toContain("Unexpected /df-init-tsc argument");
  });

  it("df-init-eslint is registered and hands the precondition report off", async () => {
    registerStubInitFlows();
    const { ctx, captured } = stubContext();
    apply(ctx);
    const wiring = captured.registered.find((r) => r.name === "df-init-eslint");
    expect(wiring).toBeDefined();
    const followupImpl = vi.fn();
    const decision = (await wiring?.handler({
      agent: { followup: followupImpl },
      rawInput: "",
    })) as { kind: string; text: string };
    expect(decision.kind).toBe("success");
    // No translator is loaded in this environment, so the flow reports
    // its install guidance through the handoff instead of staying silent.
    expect(followupImpl).toHaveBeenCalledTimes(1);
    expect(decision.text).toContain("setup report handed to the session");
  });

  it("df-init-eslint --refresh parses through and --bogus is rejected", async () => {
    registerStubInitFlows();
    const { ctx, captured } = stubContext();
    apply(ctx);
    const wiring = captured.registered.find((r) => r.name === "df-init-eslint");
    expect(wiring).toBeDefined();
    const followupImpl = vi.fn();
    const refreshed = (await wiring?.handler({
      agent: { followup: followupImpl },
      rawInput: "--refresh",
    })) as { kind: string; text: string };
    expect(refreshed.kind).toBe("success");
    const bogus = (await wiring?.handler({
      agent: { followup: vi.fn() },
      rawInput: "--bogus",
    })) as { kind: string; text: string };
    expect(bogus.kind).toBe("error");
    expect(bogus.text).toContain("Unexpected /df-init-eslint argument");
  });

  it("df-init-manual is registered and threads the declared quadruple into the flow deps", async () => {
    registerStubInitFlows();
    const { ctx, captured } = stubContext();
    apply(ctx);
    const wiring = captured.registered.find((r) => r.name === "df-init-manual");
    expect(wiring).toBeDefined();
    const followupImpl = vi.fn();
    const decision = (await wiring?.handler({
      agent: { followup: followupImpl },
      rawInput:
        '--check "make check" --producer "make findings" --format odf-test-manual --scope sub',
    })) as { kind: string; text: string };
    expect(decision.kind).toBe("success");
    expect(followupImpl).toHaveBeenCalledTimes(1);
    const handedOff = JSON.stringify(followupImpl.mock.calls).replace(/\\/g, "");
    expect(handedOff).toContain('"check":"make check"');
    expect(handedOff).toContain('"format":"odf-test-manual"');
    expect(handedOff).toContain('"scope":"sub"');
  });

  it("pre-step keys injection by session identity, not just turn", async () => {
    writeFileSync(join(directory, "TEAM.md"), "# Team Rules\nDo the thing.");
    writeConfig(directory, 'profile: standard\nrules:\n  - "TEAM.md"\n');
    const { ctx, captured } = stubContext();
    apply(ctx);
    const next = async () => ({ kind: "enter", messages: [userMessage] });
    const sessionA = { session: { header: { id: "session-A" } } };
    const sessionB = { session: { header: { id: "session-B" } } };
    const first = (await captured.preStep?.(
      { agent: sessionA, messages: [userMessage], turn: 1 },
      next,
    )) as { kind: string; messages: unknown[] };
    // Same session id, later turn: pass through (already injected).
    const again = await captured.preStep?.(
      { agent: sessionA, messages: [userMessage], turn: 2 },
      next,
    );
    // Different session id: inject again.
    const other = (await captured.preStep?.(
      { agent: sessionB, messages: [userMessage], turn: 1 },
      next,
    )) as { kind: string; messages: unknown[] };
    expect(first?.kind).toBe("enter");
    expect(first.messages.length).toBeGreaterThan(1);
    expect((again as { messages: unknown[] }).messages).toHaveLength(1);
    expect(other?.kind).toBe("enter");
    expect(other.messages.length).toBeGreaterThan(1);
  });

  it("df-init reports an error when the agent has no followup seam", async () => {
    const { ctx, captured } = stubContext();
    apply(ctx);
    const init = captured.registered.find((r) => r.name === "df-init");
    const decision = (await init?.handler({ agent: {}, rawInput: "" })) as {
      kind: string;
      text: string;
    };
    // Scaffold may succeed, but the brief is lost without a handoff —
    // that must be an error, never a false success claim.
    expect(decision.kind).toBe("error");
    expect(decision.text).toMatch(/followup|handoff/i);
  });

  it("df-update reports current templates without a handoff", async () => {
    const { ctx, captured } = stubContext();
    apply(ctx);
    // First scaffold so there is something current to check.
    const init = captured.registered.find((r) => r.name === "df-init");
    const followup = vi.fn();
    await init?.handler({ agent: { followup }, rawInput: "" });
    followup.mockClear();
    const update = captured.registered.find((r) => r.name === "df-update");
    const decision = (await update?.handler({ agent: { followup }, rawInput: "" })) as {
      kind: string;
      text: string;
    };
    expect(decision.kind).toBe("success");
    expect(decision.text).toMatch(/current|nothing to do/i);
    expect(followup).not.toHaveBeenCalled();
  });

  it("df-runtime reports no snapshot before the first stamp, then live state", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    // The apply-time stamp is fire-and-forget: wait for it to land, then
    // remove it, so the null branch below is deterministic (no further
    // stamp fires on this path — stamps happen at apply + turn-stopping).
    const snapshotPath = join(directory, ".dev-framework", "runtime-status.json");
    const deadline = Date.now() + 5000;
    while (!existsSync(snapshotPath) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    rmSync(snapshotPath, { force: true });
    const runtime = captured.registered.find((r) => r.name === "df-runtime");
    const empty = (await runtime?.handler({ agent: {}, rawInput: "" })) as {
      kind: string;
      text: string;
    };
    expect(empty.kind).toBe("success");
    expect(empty.text).toContain("No runtime snapshot");
    const { writeRuntimeStatus } = await import("../src/core/runtime-status.js");
    await writeRuntimeStatus(directory, {
      idleHookVia: "turn-stopping",
      continuation: "armed",
      templates: undefined,
    });
    const live = (await runtime?.handler({ agent: {}, rawInput: "" })) as {
      kind: string;
      text: string;
    };
    expect(live.kind).toBe("success");
    expect(live.text).toContain("Turn-stopping hook");
    expect(live.text).toContain("standard/strict red gates block stopping");
  });

  it("agent tools verify, profile, status, and init over core", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const names = captured.tools.map((t) => t.name);
    expect(names).toEqual([
      "dev_framework_verify",
      "dev_framework_set_profile",
      "dev_framework_ignore",
      "dev_framework_status",
      "dev_framework_init",
      "dev_framework_update",
      "dev_framework_runtime",
    ]);
    const find = (name: string) => captured.tools.find((t) => t.name === name);
    const verify = (await find("dev_framework_verify")?.execute({}, {})) as string;
    expect(verify).toContain("DEV_FRAMEWORK_VERDICT");
    const switched = (await find("dev_framework_set_profile")?.execute(
      { profile: "advisory" },
      {},
    )) as string;
    expect(switched).toContain("advisory");
    const rejected = (await find("dev_framework_set_profile")?.execute(
      { profile: "bogus" },
      {},
    )) as string;
    expect(rejected).toContain("Invalid profile");
    const status = (await find("dev_framework_status")?.execute({}, {})) as string;
    expect(status).toMatch(/profile/i);
    const inited = (await find("dev_framework_init")?.execute({}, {})) as string;
    expect(inited.length).toBeGreaterThan(0);
    // The legacy config already governs this deployment: init leaves it
    // alone instead of writing a new-named file that would shadow it.
    expect(existsSync(join(directory, ".dev-framework.yml"))).toBe(false);
    expect(existsSync(join(directory, ".opencode-dev-framework.yml"))).toBe(true);
    // The agent path kick-starts like the command: skills land where the
    // host `skill` tool scans, not only under `.opencode/skills`.
    expect(existsSync(join(directory, ".dsh/skills/peer-review/SKILL.md"))).toBe(true);
    const updated = (await find("dev_framework_update")?.execute({}, {})) as string;
    expect(updated).toContain("templates current");
    const runtime = (await find("dev_framework_runtime")?.execute({}, {})) as string;
    expect(runtime.length).toBeGreaterThan(0);
    const ignored = (await find("dev_framework_ignore")?.execute(
      { patterns: ["scratch/**"] },
      {},
    )) as string;
    expect(ignored).toContain("scratch/**");
    expect(ignored).toContain("Session-scoped only");
  });

  it("agent ignore tool returns readable validation errors for malformed input", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const tool = captured.tools.find((t) => t.name === "dev_framework_ignore");
    expect(tool).toBeDefined();
    const malformed = [
      null,
      { patterns: "scratch/**" },
      { store: "yes" },
      { list: 1 },
      { remove: ["valid/**", 42] },
      { directory: 42 },
      { extra: true },
    ];
    for (const input of malformed) {
      const result = await tool?.execute(input, {});
      expect(result).toContain("Invalid dev_framework_ignore input");
    }
  });

  it("agent update tool installs missing templates in one call", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const find = (name: string) =>
      captured.tools.find((t) => t.name === name) as unknown as {
        execute: (args: unknown, exec: unknown) => Promise<string>;
      };
    const updated = (await find("dev_framework_update")?.execute({}, {})) as string;
    // Fresh temp dir: every template missing, so the call installs them.
    expect(updated).toContain("Applied");
    expect(updated).toContain("templates current");
    const { listTemplateFiles } = await import("../src/core/installer");
    for (const name of await listTemplateFiles()) {
      expect(existsSync(join(directory, name))).toBe(true);
    }
  });

  it("agent update tool applies all drift with one backup", async () => {
    writeConfig(directory, "profile: standard\n");
    const { installTemplates, listTemplateFiles, mirrorSkillsToDsh } = await import(
      "../src/core/installer"
    );
    await installTemplates(directory, { overwriteExisting: true });
    await mirrorSkillsToDsh(directory, ".dsh/skills", { overwriteExisting: true });
    const { ctx, captured } = stubContext();
    apply(ctx);
    const find = (name: string) =>
      captured.tools.find((t) => t.name === name) as unknown as {
        execute: (args: unknown, exec: unknown) => Promise<string>;
      };
    const all = await listTemplateFiles();
    const first = all[0] as string;
    writeFileSync(join(directory, first), "customized", "utf8");
    const applied = (await find("dev_framework_update")?.execute({}, {})) as string;
    expect(applied).toContain("Applied 1 file");
    expect(applied).toContain(".dev-framework/backup/");
    expect(applied).toContain("templates current");
    expect(readFileSync(join(directory, first), "utf8")).not.toBe("customized");
    expect(readFileSync(join(directory, ".dev-framework/backup", first), "utf8")).toBe(
      "customized",
    );
    // A second call finds nothing to do and keeps the single backup.
    const again = (await find("dev_framework_update")?.execute({}, {})) as string;
    expect(again).toContain("Applied 0 file(s)");
    expect(again).toContain("templates current");
  });

  it("agent update tool honors update.exclude from config", async () => {
    writeConfig(directory, "profile: standard\nupdate:\n  exclude:\n    - .opencode/agents/**\n");
    const { installTemplates, listTemplateFiles } = await import("../src/core/installer");
    await installTemplates(directory, { overwriteExisting: true });
    const { ctx, captured } = stubContext();
    apply(ctx);
    const find = (name: string) =>
      captured.tools.find((t) => t.name === name) as unknown as {
        execute: (args: unknown, exec: unknown) => Promise<string>;
      };
    const all = await listTemplateFiles();
    const agentFile = all.find((name) => name.startsWith(".opencode/agents/"));
    expect(agentFile).toBeDefined();
    writeFileSync(join(directory, agentFile as string), "customized", "utf8");
    const updated = (await find("dev_framework_update")?.execute({}, {})) as string;
    expect(updated).toContain("update.exclude");
    expect(readFileSync(join(directory, agentFile as string), "utf8")).toBe("customized");
  });

  it("registers df-help with the command list", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const help = captured.registered.find((r) => r.name === "df-help");
    expect(help?.description).toContain("commands");
    const out = (await help?.handler()) as { kind: string; text: string };
    expect(out.kind).toBe("success");
    expect(out.text).toContain("/df-status");
    expect(out.text).toContain("/df-update");
  });

  it("df-update applies drift and hands the report via followup", async () => {
    const { ctx, captured } = stubContext();
    apply(ctx);
    const init = captured.registered.find((r) => r.name === "df-init");
    const followupImpl = vi.fn();
    // Receiver-enforcing: the handoff must keep the host method's
    // receiver (same class as the tools.register fix).
    const agent: { followup(this: unknown, m: unknown): void } = {
      followup(this: unknown) {
        if (this !== agent) {
          throw new TypeError("followup called without agent receiver");
        }
        followupImpl();
      },
    };
    await init?.handler({ agent, rawInput: "" });
    // Corrupt a deployed template file so drift is detected.
    const deployed = join(directory, ".opencode", "opencode-dev-framework", "review.md");
    if (existsSync(deployed)) {
      writeFileSync(deployed, "drifted content");
    } else {
      rmSync(join(directory, ".opencode"), { recursive: true, force: true });
    }
    followupImpl.mockClear();
    const update = captured.registered.find((r) => r.name === "df-update");
    const decision = (await update?.handler({ agent, rawInput: "" })) as {
      kind: string;
      text: string;
    };
    expect(decision.kind).toBe("success");
    expect(followupImpl).toHaveBeenCalledTimes(1);
    expect(decision.text).toMatch(/applied|report/i);
  });
});

describe("specialist spawn (plan 26 slice 26.2)", () => {
  let directory: string;
  let savedEnv: string | undefined;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "odf-spec-"));
    savedEnv = process.env.ODF_WORKDIR;
    process.env.ODF_WORKDIR = directory;
  });

  afterEach(async () => {
    if (savedEnv === undefined) {
      delete process.env.ODF_WORKDIR;
    } else {
      process.env.ODF_WORKDIR = savedEnv;
    }
    clearConfigCache();
    await drainRuntimeStatusWrites();
    rmSync(directory, { recursive: true, force: true });
  });

  function withSubagents(
    ctx: DshContext,
    opts: {
      capabilities?: {
        agentOptions?: boolean;
        agentPreset?: boolean;
        outputSchema?: boolean;
        depthLimit?: boolean;
      };
      outputFor?: (request: Record<string, unknown>, callIndex: number) => string;
    } = {},
  ): Array<Record<string, unknown>> {
    const started: Array<Record<string, unknown>> = [];
    (ctx as unknown as Record<string, unknown>).subagents = {
      getProvider: (name: string) =>
        opts.capabilities === undefined ? { name } : { name, capabilities: opts.capabilities },
      resolveMaxDepth: () => undefined,
      startActivation: async (request: Record<string, unknown>) => {
        const callIndex = started.length;
        started.push(request);
        const body = opts.outputFor?.(request, callIndex) ?? `CLEAN-${String(request.label)}`;
        return {
          name: request.name,
          result: Promise.resolve({
            output: body === "" ? [] : [{ type: "text", text: body }],
            stopReason: "completed",
          }),
          dispose: async () => undefined,
        };
      },
    };
    return started;
  }

  const capableOpts = {
    capabilities: {
      agentOptions: true,
      agentPreset: true,
      outputSchema: true,
      depthLimit: true,
    },
  };

  function withPresets(
    ctx: DshContext,
    mode: "ok" | "duplicate" | "fail" = "ok",
  ): { definitions: Array<Record<string, unknown>> } {
    const definitions: Array<Record<string, unknown>> = [];
    (ctx as unknown as Record<string, unknown>).agentPresets = {
      register: async (definition: Record<string, unknown>) => {
        if (mode === "duplicate") {
          throw new Error(`Duplicate agent preset: ${definition.id}`);
        }
        if (mode === "fail") {
          throw new Error("registry unavailable");
        }
        definitions.push(definition);
        return () => undefined;
      },
    };
    return { definitions };
  }

  async function flushPresetRegistration(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  function steerText(agent: { steer: { mock: { calls: unknown[][] } } }): string {
    const message = agent.steer.mock.calls[0]?.[0] as {
      content: Array<{ text: string }>;
    };
    return message.content.map((part) => part.text).join("\n");
  }

  async function blockOnce(
    captured: Captured,
    file = "work.ts",
  ): Promise<{ steer: ReturnType<typeof vi.fn>; followup: ReturnType<typeof vi.fn> }> {
    writeFileSync(join(directory, file), "export const x = 1;\n");
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: file } },
      { isError: false },
      postNext,
    );
    // Stable session id (production shape): pre-step and turn-stopping
    // key the same session across turns; turn numbers alone would not.
    const agent = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { id: "ses-spec" } },
    };
    await captured.stopping?.({ agent, turn: 1 });
    expect(agent.steer).toHaveBeenCalledTimes(1);
    return agent;
  }

  it("spawns all three reviewer kinds on a review block", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx);
    apply(ctx);
    const agent = await blockOnce(captured);
    expect(started).toHaveLength(3);
    const byKind = new Map(
      (started as Array<Record<string, unknown>>).map((request) => [
        (request.label as string).replace("odf specialist review (", "").replace(")", ""),
        request,
      ]),
    );
    expect([...byKind.keys()].sort()).toEqual([
      "code-reviewer",
      "pattern-guardian",
      "style-enforcer",
    ]);
    for (const [kind, request] of byKind) {
      const typed = request as Record<string, unknown>;
      expect(typed.provider).toBe("spawn");
      expect(typed.delivery).toBe("caller");
      expect(typed.name).toMatch(new RegExp(`^odf-${kind}-\\d+$`));
      const prompt = (typed.prompt as Array<{ text: string }>).map((part) => part.text).join("\n");
      expect(prompt).toContain(kind);
      expect(prompt).toContain("work.ts");
      // Compact reviewer brief (plan 33 WP-12.2): diagnostics travel,
      // the lead-facing skeleton prefill does not.
      expect(prompt).not.toContain("Suggested review skeleton");
    }
    const text = steerText(agent);
    for (const request of started) {
      expect(text).toContain(`CLEAN-${String(request.label)}`);
    }
    expect(text).not.toContain("completion notices");
  });

  it("degrades to the inline steer when the seam is absent", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const agent = await blockOnce(captured);
    expect(steerText(agent)).not.toContain("Specialist review dispatched");
  });

  it("steers the full gate text as plain visible text", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const agent = await blockOnce(captured);
    const text = steerText(agent);
    // No markup wrapper: DSH renders raw HTML literally, so `<details>`
    // would show as tag litter. The steer is plain visible text.
    expect(text.startsWith("opencode-dev-framework completion gate blocked you")).toBe(true);
    expect(text).toContain("Suggested review skeleton");
    expect(text).not.toContain("<details>");
    expect(text).not.toContain("</details>");
  });

  it("never spawns in advisory, even with the seam present", async () => {
    writeConfig(directory, "profile: advisory\n");
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx);
    apply(ctx);
    writeFileSync(join(directory, "work.ts"), "export const x = 1;\n");
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    const agent = { steer: vi.fn(), followup: vi.fn() };
    await captured.stopping?.({ agent, turn: 1 });
    expect(started).toHaveLength(0);
  });

  it("delivers each round's findings in its own steer without repeating stale copies", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx, {
      outputFor: (_request, index) => `ROUND-FINDING-${index}`,
    });
    apply(ctx);
    const first = await blockOnce(captured);
    expect(started).toHaveLength(3);
    expect(steerText(first)).toContain("ROUND-FINDING-0");
    // New work between blocks: the gate skips unchanged trees, so track
    // a fresh edit before each re-block.
    const track = async (file: string) => {
      writeFileSync(join(directory, file), "export const x = 1;\n");
      await captured.post?.(
        { name: "write", arguments: { file_path: file } },
        { isError: false },
        async () => ({ kind: "accept" as const }),
      );
    };
    await track("more.ts");
    const second = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { id: "ses-spec" } },
    };
    await captured.stopping?.({ agent: second, turn: 2 });
    expect(second.steer).toHaveBeenCalledTimes(1);
    expect(steerText(second)).toContain("ROUND-FINDING-3");
    expect(steerText(second)).not.toContain("ROUND-FINDING-0");
    // New scope bytes run all three reviewers fresh (no per-kind pending slots).
    expect(started).toHaveLength(6);
    // Adding extra.ts changes scope bytes and the file set, so all three
    // run fresh again and steer that round's new findings.
    await track("extra.ts");
    const third = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { id: "ses-spec" } },
    };
    await captured.stopping?.({ agent: third, turn: 3 });
    expect(third.steer).toHaveBeenCalledTimes(1);
    expect(steerText(third)).toContain("ROUND-FINDING-6");
    expect(started).toHaveLength(9);
  });

  it("treats a silent child as not clean and re-runs the full battery next block", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx, {
      outputFor: (_request, index) => (index === 0 ? "" : "OK-NONEMPTY"),
    });
    apply(ctx);
    const first = await blockOnce(captured);
    expect(steerText(first)).toContain("no closing output");
    // Silence pins no clean-round reuse key: next review-block runs all three fresh.
    writeFileSync(join(directory, "more.ts"), "export const x = 1;\n");
    await captured.post?.(
      { name: "write", arguments: { file_path: "more.ts" } },
      { isError: false },
      async () => ({ kind: "accept" as const }),
    );
    const second = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { id: "ses-spec" } },
    };
    await captured.stopping?.({ agent: second, turn: 2 });
    expect(started).toHaveLength(6);
    expect(steerText(second)).toContain("OK-NONEMPTY");
  });

  it("dispatches nothing on gate-blocks: reviewers never review a red tree", async () => {
    writeConfig(directory, 'profile: standard\ncommands:\n  test: "exit 1"\n');
    // The stub ignores argv, so force the failure at the transport.
    const { ctx, captured } = stubContext({ exitCode: 1 });
    const started = withSubagents(ctx);
    apply(ctx);
    // A genuine gate block needs a satisfied review duty: with the review
    // present the commands run and fail, so the verdict is gate, not
    // review. Under review-first deferral a missing review reports review
    // first (with dispatch — specialists are exactly the unmet duty), so
    // only a present review plus a red tree proves the gate-block path.
    writeFileSync(join(directory, "work.ts"), "export const x = 1;\n");
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    const artifact = join(directory, ".dev-framework", "review.md");
    mkdirSync(dirname(artifact), { recursive: true });
    writeFileSync(
      artifact,
      "Scope: work.ts was edited for the red-tree specialist test. " +
        "Findings: pattern-guardian found no duplicated abstractions, style-enforcer found no " +
        "style violations, code-reviewer found no correctness defects, and the lead checked " +
        "the relevant evidence. Resolutions: no blocking findings remained after the review. " +
        "Verification: the failing gate command was observed failing with exit 1.",
    );
    const agent = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { id: "ses-spec" } },
    };
    await captured.stopping?.({ agent, turn: 1 });
    expect(agent.steer).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(0);
    expect(steerText(agent)).not.toContain("Specialist review dispatched");
  });

  it("registers the read-only reviewer preset and selects it on spawn", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx);
    const { definitions } = withPresets(ctx);
    apply(ctx);
    await flushPresetRegistration();
    expect(definitions).toHaveLength(1);
    const definition = definitions[0] as Record<string, unknown>;
    expect(definition.id).toBe("odf-reviewer");
    const plugins = definition.plugins as Array<Record<string, unknown>>;
    const fs = plugins.find((plugin) => plugin.name === "@deepseek-ai/dsh-tool-fs");
    expect(fs?.config).toMatchObject({
      read: true,
      write: false,
      edit: false,
      applyPatch: false,
    });
    expect(plugins.some((plugin) => (plugin.name as string).includes("bash"))).toBe(false);
    await blockOnce(captured);
    expect(started).toHaveLength(3);
    for (const request of started) {
      expect(request.agentPreset).toBe("odf-reviewer");
    }
  });

  it("duplicate preset counts as ready: re-apply never throws", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx);
    withPresets(ctx, "duplicate");
    apply(ctx);
    await flushPresetRegistration();
    await blockOnce(captured);
    expect(started).toHaveLength(3);
    for (const request of started) {
      expect(request.agentPreset).toBe("odf-reviewer");
    }
  });

  it("preset failure degrades to preset-less spawn, never to no spawn", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx);
    withPresets(ctx, "fail");
    apply(ctx);
    await flushPresetRegistration();
    const agent = await blockOnce(captured);
    expect(started).toHaveLength(3);
    for (const request of started) {
      expect(request).not.toHaveProperty("agentPreset");
    }
    expect(steerText(agent)).toContain("Specialist review (read-only");
  });

  it("prefers the neutral brief over the OpenCode home", async () => {
    writeConfig(directory, "profile: standard\n");
    mkdirSync(join(directory, ".dev-framework", "agents"), { recursive: true });
    writeFileSync(
      join(directory, ".dev-framework", "agents", "pattern-guardian.md"),
      "NEUTRAL-BRIEF-MARKER\n",
    );
    mkdirSync(join(directory, ".opencode", "agents"), { recursive: true });
    writeFileSync(
      join(directory, ".opencode", "agents", "pattern-guardian.md"),
      "OPENCODE-BRIEF-MARKER\n",
    );
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx);
    apply(ctx);
    await blockOnce(captured);
    const prompt = (started[0].prompt as Array<{ text: string }>)
      .map((part) => part.text)
      .join("\n");
    expect(prompt).toContain("NEUTRAL-BRIEF-MARKER");
    expect(prompt).not.toContain("OPENCODE-BRIEF-MARKER");
  });

  it("falls back to the OpenCode home when no neutral brief exists", async () => {
    writeConfig(directory, "profile: standard\n");
    mkdirSync(join(directory, ".opencode", "agents"), { recursive: true });
    writeFileSync(
      join(directory, ".opencode", "agents", "pattern-guardian.md"),
      "OPENCODE-BRIEF-MARKER\n",
    );
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx);
    apply(ctx);
    await blockOnce(captured);
    const prompt = (started[0].prompt as Array<{ text: string }>)
      .map((part) => part.text)
      .join("\n");
    expect(prompt).toContain("OPENCODE-BRIEF-MARKER");
  });

  it("never spawns for child sessions", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx);
    apply(ctx);
    writeFileSync(join(directory, "work.ts"), "export const x = 1;\n");
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      postNext,
    );
    const child = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { origin: "subagent", parentSession: "ses-parent" } },
    };
    await captured.stopping?.({ agent: child, turn: 1 });
    expect(started).toHaveLength(0);
    expect(child.steer).not.toHaveBeenCalled();
  });

  it("passes outputSchema when the provider supports it", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx, capableOpts);
    apply(ctx);
    await blockOnce(captured);
    expect(started).toHaveLength(3);
    for (const request of started) {
      expect(request.outputSchema).toMatchObject({
        type: "object",
        required: ["summary", "findings"],
      });
      const prompt = (request.prompt as Array<{ text: string }>)
        .map((part) => part.text)
        .join("\n");
      expect(prompt).toContain("structured-output tool");
    }
  });

  it("omits outputSchema when the provider does not advertise it", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx);
    apply(ctx);
    await blockOnce(captured);
    expect(started).toHaveLength(3);
    for (const request of started) {
      expect(request).not.toHaveProperty("outputSchema");
      const prompt = (request.prompt as Array<{ text: string }>)
        .map((part) => part.text)
        .join("\n");
      expect(prompt).not.toContain("structured-output tool");
    }
  });

  it("folds structured findings with the marker, preferring them over closing prose", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const structured = {
      summary: "STRUCTURED-SUMMARY",
      findings: [
        { file: "work.ts", line: 3, issue: "STRUCTURED-ISSUE", severity: "blocking" },
        { file: "other.ts", issue: "SECOND-ISSUE", severity: "note" },
      ],
    };
    withSubagents(ctx, {
      ...capableOpts,
      outputFor: (request) =>
        String(request.label).includes("pattern-guardian")
          ? `CLOSING-PROSE\nStructured result: ${JSON.stringify(structured)}`
          : "PLAIN-CLOSING",
    });
    apply(ctx);
    const first = await blockOnce(captured);
    const text = steerText(first);
    expect(text).toContain("(structured)");
    expect(text).toContain("STRUCTURED-SUMMARY");
    expect(text).toContain("[work.ts:3] STRUCTURED-ISSUE (blocking)");
    expect(text).toContain("[other.ts] SECOND-ISSUE (note)");
    expect(text).toContain("PLAIN-CLOSING");
  });

  it("malformed structured block falls back to the closing text", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    withSubagents(ctx, {
      ...capableOpts,
      outputFor: () => "FALLBACK-PROSE\nStructured result: {not json",
    });
    apply(ctx);
    const first = await blockOnce(captured);
    expect(steerText(first)).toContain("FALLBACK-PROSE");
    expect(steerText(first)).not.toContain("(structured)");
  });

  it("reuses delivered findings on an identical repeat block without respawning (plan 33 WP-12)", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx);
    apply(ctx);
    await blockOnce(captured);
    expect(started).toHaveLength(3);
    const stopAgain = async (turn: number) => {
      const agent = {
        steer: vi.fn(),
        followup: vi.fn(),
        session: { header: { id: "ses-spec" } },
      };
      await captured.stopping?.({ agent, turn });
      expect(agent.steer).toHaveBeenCalledTimes(1);
      return agent;
    };
    // Identical live signature on a stable session identity suppresses a
    // second fan-out: the prior steer's findings already covered these bytes.
    const second = await stopAgain(2);
    expect(steerText(second)).toContain("preceding review-block");
    expect(started).toHaveLength(3);
    // A new file changes both scope bytes and the changed-file list (so
    // no-progress stand-down does not trigger), dispatching all three fresh.
    writeFileSync(join(directory, "more.ts"), "export const x = 1;\n");
    const postNext = async () => ({ kind: "accept" as const });
    await captured.post?.(
      { name: "write", arguments: { file_path: "more.ts" } },
      { isError: false },
      postNext,
    );
    await stopAgain(3);
    expect(started).toHaveLength(6);
  });

  it("changed bytes dispatch fresh reviewers, never reused findings (plan 33 WP-12)", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx);
    apply(ctx);
    await blockOnce(captured);
    expect(started).toHaveLength(3);
    writeFileSync(join(directory, "work.ts"), "export const x = 2; // changed\n");
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      async () => ({ kind: "accept" as const }),
    );
    const second = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { id: "ses-spec" } },
    };
    await captured.stopping?.({ agent: second, turn: 2 });
    expect(second.steer).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(6);
  });

  it("a partial dispatch never records the reuse key (plan 33 WP-12)", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started: Array<Record<string, unknown>> = [];
    (ctx as unknown as Record<string, unknown>).subagents = {
      getProvider: (name: string) => ({ name }),
      startActivation: async (request: Record<string, unknown>) => {
        started.push(request);
        if ((request.label as string).includes("style-enforcer")) {
          throw new Error("spawn exploded");
        }
        return {
          name: request.name,
          result: Promise.resolve({
            output: [{ type: "text", text: "PARTIAL-ROUND-OK" }],
            stopReason: "completed",
          }),
          dispose: async () => undefined,
        };
      },
    };
    apply(ctx);
    const first = await blockOnce(captured);
    expect(steerText(first)).toContain("PARTIAL-ROUND-OK");
    // One kind failed to start: the 3/3 clean round was not earned, so no
    // reuse key pins — an identical repeat runs all three fresh rather than
    // leaving two stale slots around.
    expect(started).toHaveLength(3);
    const second = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { id: "ses-spec" } },
    };
    await captured.stopping?.({ agent: second, turn: 2 });
    expect(second.steer).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(6);
  });

  it("probes the provider once per dispatch, not once per child (plan 33 WP-12)", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    let probes = 0;
    (ctx as unknown as Record<string, unknown>).subagents = {
      getProvider: (name: string) => {
        probes += 1;
        return { name };
      },
      startActivation: async (request: Record<string, unknown>) => ({
        name: request.name,
      }),
    };
    apply(ctx);
    await blockOnce(captured);
    expect(probes).toBe(1);
  });

  it("degraded turn-unknown identity never reuses across turns (plan 33 review hardening)", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx);
    apply(ctx);
    writeFileSync(join(directory, "work.ts"), "export const x = 1;\n");
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      async () => ({ kind: "accept" as const }),
    );
    // No session header and no turn number: degraded `turn-` identity is
    // stable across calls, so it must never prove a past dispatch's round.
    const noIdentity = () => ({ steer: vi.fn(), followup: vi.fn() });
    const first = noIdentity();
    await captured.stopping?.({ agent: first });
    expect(first.steer).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(3);
    const second = noIdentity();
    await captured.stopping?.({ agent: second });
    expect(second.steer).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(6);
  });

  it("a pass clears the reuse key so identical bytes dispatch fresh (plan 33 review hardening)", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started = withSubagents(ctx);
    apply(ctx);
    await blockOnce(captured);
    expect(started).toHaveLength(3);
    const artifact = join(directory, ".dev-framework", "review.md");
    mkdirSync(dirname(artifact), { recursive: true });
    writeFileSync(
      artifact,
      "Scope: work.ts was edited for the pass-clears-key test. " +
        "Findings: pattern-guardian found no duplicated abstractions, style-enforcer found no " +
        "style violations, code-reviewer found no correctness defects, and the lead checked " +
        "the relevant evidence. Resolutions: no blocking findings remained after the review. " +
        "Verification: the gate commands were observed passing with exit 0.",
    );
    const passing = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { id: "ses-spec" } },
    };
    await captured.stopping?.({ agent: passing, turn: 2 });
    expect(passing.steer).not.toHaveBeenCalled();
    // Re-break after a passing round: consumed reuse key was cleared, so
    // fresh reviewers dispatch.
    rmSync(artifact);
    writeFileSync(join(directory, "work.ts"), "export const x = 1;\n");
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      async () => ({ kind: "accept" as const }),
    );
    const rebroke = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { id: "ses-spec" } },
    };
    await captured.stopping?.({ agent: rebroke, turn: 3 });
    expect(rebroke.steer).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(6);
  });

  it("an aborted round records no reuse key (plan 33 review hardening)", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    const started: Array<Record<string, unknown>> = [];
    let markParked!: () => void;
    const parked = new Promise<void>((resolve) => {
      markParked = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstSpawn = true;
    (ctx as unknown as Record<string, unknown>).subagents = {
      getProvider: (name: string) => ({ name }),
      startActivation: async (request: Record<string, unknown>) => {
        started.push(request);
        if (firstSpawn) {
          firstSpawn = false;
          markParked();
        }
        return {
          name: request.name,
          result: gate.then(() => ({
            output: [{ type: "text", text: `FINDING-${String(request.name)}` }],
            stopReason: "completed",
          })),
          dispose: async () => undefined,
        };
      },
    };
    apply(ctx);
    writeFileSync(join(directory, "work.ts"), "export const x = 1;\n");
    await captured.post?.(
      { name: "write", arguments: { file_path: "work.ts" } },
      { isError: false },
      async () => ({ kind: "accept" as const }),
    );
    const controller = new AbortController();
    const first = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { id: "ses-spec" } },
    };
    const pending = captured.stopping?.({ agent: first, turn: 2, signal: controller.signal });
    await parked;
    // Abort while child result promises are still parked: aborts the batch
    // immediately, pins no reuse key, and steers nothing.
    controller.abort();
    release();
    await pending;
    expect(first.steer).not.toHaveBeenCalled();
    expect(first.followup).not.toHaveBeenCalled();
    expect(started).toHaveLength(3);
    const second = {
      steer: vi.fn(),
      followup: vi.fn(),
      session: { header: { id: "ses-spec" } },
    };
    await captured.stopping?.({ agent: second, turn: 3, signal: new AbortController().signal });
    expect(second.steer).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(6);
  });
});

describe("specialist synchronous fold (plan 56)", () => {
  let directory: string;
  let savedEnv: string | undefined;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "odf-specsync-"));
    savedEnv = process.env.ODF_WORKDIR;
    process.env.ODF_WORKDIR = directory;
    writeConfig(directory, "profile: standard\n");
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (savedEnv === undefined) {
      delete process.env.ODF_WORKDIR;
    } else {
      process.env.ODF_WORKDIR = savedEnv;
    }
    clearConfigCache();
    await drainRuntimeStatusWrites();
    rmSync(directory, { recursive: true, force: true });
  });

  interface FakeReceipt {
    name: unknown;
    childId?: string;
    result?: Promise<{ output: Array<{ type: string; text: string }>; stopReason: string }>;
    dispose: ReturnType<typeof vi.fn>;
  }

  function withReceipts(
    ctx: DshContext,
    makeReceipt: (
      request: Record<string, unknown>,
      index: number,
    ) => FakeReceipt | Promise<FakeReceipt>,
  ): Array<Record<string, unknown>> {
    const started: Array<Record<string, unknown>> = [];
    (ctx as unknown as Record<string, unknown>).subagents = {
      getProvider: (name: string) => ({ name }),
      resolveMaxDepth: () => undefined,
      startActivation: async (request: Record<string, unknown>) => {
        started.push(request);
        return makeReceipt(request, started.length - 1);
      },
    };
    return started;
  }

  function textReceipt(
    request: Record<string, unknown>,
    body: string,
    stopReason = "completed",
  ): FakeReceipt {
    return {
      name: request.name,
      result: Promise.resolve({
        output: [{ type: "text", text: body }],
        stopReason,
      }),
      dispose: vi.fn(async () => undefined),
    };
  }

  async function trackEdit(captured: Captured, file: string, content = "export const x = 1;\n") {
    writeFileSync(join(directory, file), content);
    await captured.post?.(
      { name: "write", arguments: { file_path: file } },
      { isError: false },
      async () => ({ kind: "accept" as const }),
    );
  }

  function makeAgent(id = "ses-spec-sync") {
    return { steer: vi.fn(), followup: vi.fn(), session: { header: { id } } };
  }

  function textOf(agent: { steer: ReturnType<typeof vi.fn> }): string {
    const message = agent.steer.mock.calls[0]?.[0] as { content: Array<{ text: string }> };
    return message.content.map((part) => part.text).join("\n");
  }

  it("uses a role-specific fallback brief per kind when no brief files exist on disk", async () => {
    const { ctx, captured } = stubContext();
    const started = withReceipts(ctx, (request) =>
      textReceipt(request, `ROLE-OK-${String(request.name)}`),
    );
    apply(ctx);
    await trackEdit(captured, "work.ts");
    const agent = makeAgent();
    await captured.stopping?.({ agent, turn: 1 });
    expect(started).toHaveLength(3);
    const byKind = new Map<string, string>();
    for (const request of started) {
      const label = String(request.label);
      const kind = label.match(/odf specialist review \(([^)]+)\)/)?.[1] ?? "";
      byKind.set(kind, (request.prompt as Array<{ text: string }>)[0]?.text ?? "");
    }
    expect(byKind.get("pattern-guardian")).toContain("You are the pattern-guardian:");
    expect(byKind.get("style-enforcer")).toContain("You are the style-enforcer:");
    expect(byKind.get("code-reviewer")).toContain("You are the code-reviewer:");
    for (const kind of ["style-enforcer", "code-reviewer"]) {
      expect(byKind.get(kind)).not.toContain("You are the pattern-guardian:");
    }
  });

  it("folded lines include the child session id in clean passes", async () => {
    const { ctx, captured } = stubContext();
    withReceipts(ctx, (request, index) => ({
      ...textReceipt(request, `SESSION-BODY-${index}`),
      childId: `child-session-${index}`,
    }));
    apply(ctx);
    await trackEdit(captured, "work.ts");
    const agent = makeAgent();
    await captured.stopping?.({ agent, turn: 1 });
    const text = textOf(agent);
    expect(text).toContain(`- [pattern-guardian] (session child-session-0) SESSION-BODY-0`);
    expect(text).toContain(`- [code-reviewer] (session child-session-2) SESSION-BODY-2`);
  });

  it("delivers all three reviewers' findings in the first review-block steer with delivery caller", async () => {
    const { ctx, captured } = stubContext();
    const started = withReceipts(ctx, (request) =>
      textReceipt(request, `FIRST-STEER-${String(request.label)}-BODY`),
    );
    apply(ctx);
    await trackEdit(captured, "work.ts");
    const agent = makeAgent();
    await captured.stopping?.({ agent, turn: 1 });
    expect(agent.steer).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(3);
    for (const request of started) {
      expect(request.delivery).toBe("caller");
      expect(textOf(agent)).toContain(`FIRST-STEER-${String(request.label)}-BODY`);
    }
    expect(textOf(agent)).not.toContain("completion notices");
  });

  it("starts all three children concurrently before any result resolves", async () => {
    const { ctx, captured } = stubContext();
    const deferreds: Array<() => void> = [];
    const started = withReceipts(ctx, (request) => {
      let release!: () => void;
      const result = new Promise<{
        output: Array<{ type: string; text: string }>;
        stopReason: string;
      }>((resolve) => {
        release = () =>
          resolve({
            output: [{ type: "text", text: `PARALLEL-${String(request.name)}` }],
            stopReason: "completed",
          });
      });
      deferreds.push(release);
      return { name: request.name, result, dispose: vi.fn(async () => undefined) };
    });
    apply(ctx);
    await trackEdit(captured, "work.ts");
    const agent = makeAgent();
    const pending = captured.stopping?.({ agent, turn: 1 });
    const deadline = Date.now() + 10_000;
    while (started.length < 3 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // Before any child has resolved, all three must already be launched.
    expect(started).toHaveLength(3);
    expect(agent.steer).not.toHaveBeenCalled();
    for (const release of deferreds) release();
    await pending;
    expect(agent.steer).toHaveBeenCalledTimes(1);
    expect(textOf(agent)).toContain("PARALLEL-");
  });

  it("reports non-completed and missing-result specialists honestly and never pins their reuse key", async () => {
    const { ctx, captured } = stubContext();
    const started = withReceipts(ctx, (request) => {
      const label = String(request.label);
      if (label.includes("pattern-guardian")) {
        return textReceipt(request, "", "max-tokens");
      }
      if (label.includes("style-enforcer")) {
        return { name: request.name, dispose: vi.fn(async () => undefined) };
      }
      return textReceipt(request, "OK-CORRECTNESS-FINDING");
    });
    apply(ctx);
    await trackEdit(captured, "work.ts");
    const first = makeAgent();
    await captured.stopping?.({ agent: first, turn: 1 });
    expect(first.steer).toHaveBeenCalledTimes(1);
    const firstText = textOf(first);
    expect(firstText).toContain("OK-CORRECTNESS-FINDING");
    expect(firstText).toContain("max-tokens");
    expect(firstText).toContain("pattern-guardian");
    expect(firstText).toContain("style-enforcer");
    // Incomplete round pins no reuse key: an identical second review-block
    // must retry dispatch rather than skip spawning on a clean-round key.
    const second = makeAgent();
    await captured.stopping?.({ agent: second, turn: 2 });
    expect(second.steer).toHaveBeenCalledTimes(1);
    expect(started.length).toBeGreaterThan(3);
  });

  it("bounds a hung specialist by the batch budget, disposes it, and never counts it clean", async () => {
    vi.useFakeTimers();
    try {
      const { ctx, captured } = stubContext();
      const hungDispose = vi.fn(async () => undefined);
      const started = withReceipts(ctx, (request) => {
        if (String(request.label).includes("code-reviewer")) {
          return {
            name: request.name,
            result: new Promise<{
              output: Array<{ type: string; text: string }>;
              stopReason: string;
            }>(() => undefined),
            dispose: hungDispose,
          };
        }
        return textReceipt(request, "FAST-SPECIALIST-OK");
      });
      apply(ctx);
      await trackEdit(captured, "work.ts");
      const agent = makeAgent();
      const pending = captured.stopping?.({ agent, turn: 1 });
      // Pre-dispatch gate evaluation and brief loading do real fs I/O, which fake
      // timer turns do not pace: 20 quick virtual advances can elapse in a few real
      // ms on a loaded CPU before libuv callbacks finish. Poll until all three
      // specialists start, bounded by real wall time (getRealSystemTime is unfaked);
      // 1ms virtual steps keep total virtual advance far below the 10m budget.
      const realDeadline = vi.getRealSystemTime() + 10_000;
      while (started.length < 3 && vi.getRealSystemTime() < realDeadline) {
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(started).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(600_100);
      await pending;
      expect(agent.steer).toHaveBeenCalledTimes(1);
      const text = textOf(agent);
      expect(text).toContain("FAST-SPECIALIST-OK");
      expect(text).toContain("code-reviewer");
      expect(text).toMatch(/budget|timed out|timeout/i);
      expect(hungDispose).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("disposes running children and never steers when the turn aborts mid-wait", async () => {
    const { ctx, captured } = stubContext();
    const disposers: Array<ReturnType<typeof vi.fn>> = [];
    const started = withReceipts(ctx, (request) => {
      const dispose = vi.fn(async () => undefined);
      disposers.push(dispose);
      return {
        name: request.name,
        result: new Promise<{ output: Array<{ type: string; text: string }>; stopReason: string }>(
          () => undefined,
        ),
        dispose,
      };
    });
    apply(ctx);
    await trackEdit(captured, "work.ts");
    const controller = new AbortController();
    const agent = makeAgent();
    const pending = captured.stopping?.({ agent, turn: 1, signal: controller.signal });
    const deadline = Date.now() + 10_000;
    while (started.length < 3 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(started).toHaveLength(3);
    controller.abort();
    await pending;
    expect(agent.steer).not.toHaveBeenCalled();
    expect(agent.followup).not.toHaveBeenCalled();
    for (const dispose of disposers) {
      expect(dispose).toHaveBeenCalled();
    }
  });

  it("pins reuse only on a clean 3/3 round: identical repeat skips spawn, drift respawns", async () => {
    const { ctx, captured } = stubContext();
    const started = withReceipts(ctx, (request) =>
      textReceipt(request, `CLEAN-${String(request.name)}`),
    );
    apply(ctx);
    await trackEdit(captured, "work.ts");
    const first = makeAgent();
    await captured.stopping?.({ agent: first, turn: 1 });
    expect(started).toHaveLength(3);

    const repeat = makeAgent();
    await captured.stopping?.({ agent: repeat, turn: 2 });
    expect(repeat.steer).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(3);

    await trackEdit(captured, "more.ts", "export const y = 2;\n");
    const drifted = makeAgent();
    await captured.stopping?.({ agent: drifted, turn: 3 });
    expect(drifted.steer).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(6);
  });

  it("disposes late-arriving startActivation receipts after abort and swallows late start rejections", async () => {
    const { ctx, captured } = stubContext();
    const lateDispose = vi.fn(async () => undefined);
    let resolveLate!: (receipt: unknown) => void;
    let rejectLate!: (error: Error) => void;
    const lateReceipt = new Promise<unknown>((resolve) => {
      resolveLate = resolve;
    });
    const lateFailure = new Promise<unknown>((_resolve, reject) => {
      rejectLate = reject;
    });
    const started = withReceipts(ctx, (request) => {
      const label = String(request.label);
      if (label.includes("pattern-guardian")) return lateReceipt as never;
      if (label.includes("style-enforcer")) return lateFailure as never;
      return {
        name: request.name,
        result: new Promise<{ output: Array<{ type: string; text: string }>; stopReason: string }>(
          () => undefined,
        ),
        dispose: vi.fn(async () => undefined),
      };
    });
    apply(ctx);
    await trackEdit(captured, "work.ts");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const controller = new AbortController();
      const agent = makeAgent();
      const pending = captured.stopping?.({ agent, turn: 1, signal: controller.signal });
      const deadline = Date.now() + 10_000;
      while (started.length < 3 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(started).toHaveLength(3);
      controller.abort();
      await pending;
      expect(agent.steer).not.toHaveBeenCalled();
      // Late host settlements after the batch already aborted must not leak
      // a running child or surface as unhandled rejections.
      resolveLate({ name: "late-pg", result: new Promise(() => undefined), dispose: lateDispose });
      rejectLate(new Error("late-start-failure-after-abort"));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(lateDispose).toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("never reuses a clean K1 key after an intervening incomplete round on revert to K1", async () => {
    let incompleteRound = false;
    let roundCounter = 0;
    const { ctx, captured } = stubContext();
    const started = withReceipts(ctx, (request) => {
      const round = roundCounter;
      const label = String(request.label);
      if (label.includes("pattern-guardian")) roundCounter += 1;
      if (incompleteRound && label.includes("style-enforcer")) {
        return textReceipt(request, "R2-PARTIAL", "error");
      }
      return textReceipt(request, `REVERT-FRESH-${round}-${label}`);
    });
    apply(ctx);
    const b1 = "export const x = 1;\n";
    await trackEdit(captured, "work.ts", b1);
    // R1 (turn 1): clean 3/3 on K1 pins K1.
    const r1 = makeAgent();
    await captured.stopping?.({ agent: r1, turn: 1 });
    expect(r1.steer).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(3);
    expect(textOf(r1)).toContain("REVERT-FRESH-0-");

    // R2 (turn 2): drift bytes, specialist returns non-completed stopReason.
    incompleteRound = true;
    await trackEdit(captured, "work.ts", "export const x = 2;\n");
    const r2 = makeAgent();
    await captured.stopping?.({ agent: r2, turn: 2 });
    expect(r2.steer).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(6);
    expect(textOf(r2)).toContain("stopReason: error");
    const r2FirstFinding = (textOf(r2).match(/REVERT-FRESH-\d+-[^\s]+/) ?? [""])[0];

    // Revert exact K1 bytes; write a thin review.md so reviewState (and thus
    // failureSignature / no-progress repeats) changes from missing to thin,
    // while specialist scope signature stays identical to K1.
    incompleteRound = false;
    const artifact = join(directory, ".dev-framework", "review.md");
    mkdirSync(dirname(artifact), { recursive: true });
    writeFileSync(artifact, "Too short to pass review substance.\n");
    await trackEdit(captured, "work.ts", b1);
    const r3 = makeAgent();
    await captured.stopping?.({ agent: r3, turn: 3 });
    expect(r3.steer).toHaveBeenCalledTimes(1);
    expect(started).toHaveLength(9);
    expect(textOf(r3)).not.toContain("preceding review-block");
    expect(textOf(r3)).not.toContain("REVERT-FRESH-0-");
    expect(textOf(r3)).not.toContain(r2FirstFinding);
  });
});

describe("extractStructuredFindings (plan 27)", () => {
  const valid = {
    summary: "SUM",
    findings: [{ file: "a.ts", line: 1, issue: "ISS", severity: "blocking" }],
  };

  it("returns null without the prefix", () => {
    expect(extractStructuredFindings("Background subagent x finished.")).toBeNull();
  });

  it("returns null on malformed JSON", () => {
    expect(extractStructuredFindings("Structured result: {oops")).toBeNull();
  });

  it("returns null on the wrong shape", () => {
    expect(extractStructuredFindings("Structured result: [1,2]")).toBeNull();
    expect(extractStructuredFindings('Structured result: {"summary":"s"}')).toBeNull();
    expect(
      extractStructuredFindings('Structured result: {"summary":"s","findings":[]}'),
    ).toBeNull();
  });

  it("renders summary plus one line per finding", () => {
    expect(extractStructuredFindings(`Structured result: ${JSON.stringify(valid)}`)).toEqual([
      "SUM",
      "- [a.ts:1] ISS (blocking)",
    ]);
  });

  it("skips unusable entries, coerces unknown severities to note", () => {
    const mixed = {
      summary: "SUM",
      findings: [
        { file: "", issue: "empty file", severity: "blocking" },
        { file: "b.ts", issue: "", severity: "blocking" },
        { file: "c.ts", issue: "KEPT-AS-NOTE", severity: "critical" },
        { file: "d.ts", issue: "KEPT", severity: "should-fix" },
        { file: "e.ts", issue: "KEPT-NOLINE", severity: "note", line: 1.5 },
        { file: "f.ts", issue: "KEPT-NOSUFFIX", severity: "blocking", line: 0 },
        { file: "g.ts", issue: "KEPT-NOSUFFIX", severity: "blocking", line: -3 },
      ],
    };
    expect(extractStructuredFindings(`Structured result: ${JSON.stringify(mixed)}`)).toEqual([
      "SUM",
      "- [c.ts] KEPT-AS-NOTE (note)",
      "- [d.ts] KEPT (should-fix)",
      "- [e.ts] KEPT-NOLINE (note)",
      "- [f.ts] KEPT-NOSUFFIX (blocking)",
      "- [g.ts] KEPT-NOSUFFIX (blocking)",
    ]);
    const allBad = { summary: "SUM", findings: [{ file: "", issue: "", severity: "x" }] };
    expect(extractStructuredFindings(`Structured result: ${JSON.stringify(allBad)}`)).toBeNull();
  });

  it("defaults an empty summary instead of rendering a blank line", () => {
    const empty = {
      summary: "   ",
      findings: [{ file: "a.ts", issue: "ISS", severity: "blocking" }],
    };
    expect(extractStructuredFindings(`Structured result: ${JSON.stringify(empty)}`)).toEqual([
      "(no summary)",
      "- [a.ts] ISS (blocking)",
    ]);
  });

  it("caps folded findings and truncates long summaries", () => {
    const many = {
      summary: "S",
      findings: Array.from({ length: 25 }, (_, i) => ({
        file: `f${i}.ts`,
        issue: `ISSUE-${i}`,
        severity: "note",
      })),
    };
    const folded = extractStructuredFindings(`Structured result: ${JSON.stringify(many)}`);
    expect(folded?.length).toBe(22);
    expect(folded?.[1]).toBe("- [f0.ts] ISSUE-0 (note)");
    expect(folded?.[20]).toBe("- [f19.ts] ISSUE-19 (note)");
    expect(folded?.[21]).toBe("(findings omitted for 5 more entries)");
    const long = {
      summary: `x${"y".repeat(3000)}`,
      findings: [{ file: "a.ts", issue: "ISS", severity: "blocking" }],
    };
    const truncated = extractStructuredFindings(`Structured result: ${JSON.stringify(long)}`);
    expect(truncated?.[0].length).toBe(2000);
  });

  it("keeps the schema inside the host subset (object root, closed, minimal keywords)", () => {
    const allowed = new Set([
      "type",
      "properties",
      "required",
      "additionalProperties",
      "items",
      "enum",
    ]);
    const violations: string[] = [];
    const walk = (node: unknown, path: string): void => {
      if (typeof node !== "object" || node === null) {
        violations.push(`${path} must be an object`);
        return;
      }
      for (const key of Object.keys(node)) {
        if (!allowed.has(key)) {
          violations.push(`${path}.${key} not in host subset`);
        }
      }
      const record = node as Record<string, unknown>;
      if (typeof record.properties === "object" && record.properties !== null) {
        for (const [name, child] of Object.entries(record.properties)) {
          walk(child, `${path}.${name}`);
        }
      }
      if (typeof record.items === "object" && record.items !== null) {
        walk(record.items, `${path}[]`);
      }
    };
    walk(SPECIALIST_FINDINGS_SCHEMA, "schema");
    expect(violations).toEqual([]);
    expect(SPECIALIST_FINDINGS_SCHEMA.type).toBe("object");
    expect(SPECIALIST_FINDINGS_SCHEMA.additionalProperties).toBe(false);
  });
});

describe("child tool guard (hardening: investigation-only by construction)", () => {
  const directory = mkdtempSync(join(tmpdir(), "odf-child-guard-"));
  let savedEnv: string | undefined;

  beforeEach(() => {
    savedEnv = process.env.ODF_WORKDIR;
    process.env.ODF_WORKDIR = directory;
  });

  afterEach(() => {
    if (savedEnv === undefined) {
      delete process.env.ODF_WORKDIR;
    } else {
      process.env.ODF_WORKDIR = savedEnv;
    }
  });

  afterAll(async () => {
    await drainRuntimeStatusWrites(directory);
    rmSync(directory, { recursive: true, force: true });
  });

  function childExec() {
    return {
      agent: {
        session: {
          header: { id: "ses-child", origin: "subagent", parentSession: "ses-parent" },
        },
      },
    };
  }

  it("denies every gate tool to child sessions with the redirect", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    expect(captured.tools).toHaveLength(7);
    for (const tool of captured.tools) {
      const out = (await tool.execute({}, childExec())) as string;
      expect(out).toContain("Child sessions may not invoke");
      expect(out).toContain(tool.name);
    }
  });

  it("leaves top-level tool calls untouched", async () => {
    writeConfig(directory, "profile: standard\n");
    const { ctx, captured } = stubContext();
    apply(ctx);
    const status = captured.tools.find((t) => t.name === "dev_framework_status");
    const out = (await status?.execute({}, { agent: {} })) as string;
    expect(out).toContain("Profile:");
    expect(out).not.toContain("Child sessions may not invoke");
  });
});
