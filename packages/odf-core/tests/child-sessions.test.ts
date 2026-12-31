import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../src/adapters/opencode/index";
import { clearConfigCache } from "../src/core/config";
import { isReviewArtifact } from "../src/core/harness";
import {
  clearSessionDirectory,
  primeChildSessionDutyExempt,
  resetRegistry,
  resolveChildSession,
  resolveIsChildSession,
  resolveSessionDepth,
} from "../src/core/registry";
import { stampRuntimeStatus } from "../src/core/run-hooks";
import { drainRuntimeStatusWrites, snapshotPath } from "../src/core/runtime-status";

const redirectParseCounts = vi.hoisted(() => ({ count: 0 }));

// Counts redirect-target parses (plan 33 WP-15): passthrough, so verdicts
// are unchanged; the parse-once tests assert one tokenization per hook
// instead of one per enforcement layer.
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

const REVIEW = ".opencode/opencode-dev-framework/review.md";

describe("resolveIsChildSession", () => {
  beforeEach(() => {
    resetRegistry();
  });

  afterEach(() => {
    resetRegistry();
    vi.restoreAllMocks();
  });

  it("is true when the session has a parent", async () => {
    const getSession = vi.fn(async (_id: string) => ({ parentID: "ses_parent" }));
    await expect(resolveIsChildSession("ses_child", getSession)).resolves.toBe(true);
  });

  it("is false for a top-level session (null, missing, or empty parent)", async () => {
    const nullParent = vi.fn(async (_id: string) => ({ parentID: null }));
    await expect(resolveIsChildSession("ses_top", nullParent)).resolves.toBe(false);
    const missingParent = vi.fn(async (_id: string) => ({}));
    await expect(resolveIsChildSession("ses_top2", missingParent)).resolves.toBe(false);
    const emptyParent = vi.fn(async (_id: string) => ({ parentID: "" }));
    await expect(resolveIsChildSession("ses_top3", emptyParent)).resolves.toBe(false);
  });

  it("is false without a session getter (older core) and without a session", async () => {
    await expect(resolveIsChildSession("ses_x", undefined)).resolves.toBe(false);
    const getSession = vi.fn(async (_id: string) => ({ parentID: "ses_parent" }));
    await expect(resolveIsChildSession("", getSession)).resolves.toBe(false);
    expect(getSession).not.toHaveBeenCalled();
  });

  it("fails closed to top-level when the lookup throws", async () => {
    const getSession = vi.fn(async (_id: string) => {
      throw new Error("gone");
    });
    await expect(resolveIsChildSession("ses_x", getSession)).resolves.toBe(false);
  });

  it("caches the verdict per session", async () => {
    const getSession = vi.fn(async (id: string) => ({
      parentID: id === "ses_cached" ? "ses_parent" : null,
    }));
    await resolveIsChildSession("ses_cached", getSession);
    await resolveIsChildSession("ses_cached", getSession);
    // One walk (child + parent), then a cache hit.
    expect(getSession).toHaveBeenCalledTimes(2);
  });

  it("does not cache lookup failures or unknown sessions (never sticky fail-open)", async () => {
    const failing = vi.fn(async (_id: string) => {
      throw new Error("transient");
    });
    await resolveIsChildSession("ses_flaky", failing);
    await resolveIsChildSession("ses_flaky", failing);
    expect(failing).toHaveBeenCalledTimes(2);
    const unknown = vi.fn(async (_id: string) => null);
    await resolveIsChildSession("ses_ghost", unknown);
    await resolveIsChildSession("ses_ghost", unknown);
    expect(unknown).toHaveBeenCalledTimes(2);
  });

  it("evicts the cached verdict when the session is deleted", async () => {
    const child = vi.fn(async (id: string) => ({
      parentID: id === "ses_gone" ? "ses_parent" : null,
    }));
    await expect(resolveIsChildSession("ses_gone", child)).resolves.toBe(true);
    clearSessionDirectory("ses_gone");
    const top = vi.fn(async (_id: string) => ({ parentID: null }));
    await expect(resolveIsChildSession("ses_gone", top)).resolves.toBe(false);
    // Single walk before eviction (child + terminating parent lookup).
    expect(child).toHaveBeenCalledTimes(2);
    expect(top).toHaveBeenCalledTimes(1);
  });
});

describe("resolveSessionDepth", () => {
  beforeEach(() => {
    resetRegistry();
  });

  afterEach(() => {
    resetRegistry();
  });

  function chain(parents: Record<string, string | null>) {
    return vi.fn(async (id: string) => ({ parentID: parents[id] ?? null }));
  }

  it("is 0 for a top-level session", async () => {
    await expect(resolveSessionDepth("ses_top", chain({ ses_top: null }))).resolves.toBe(0);
    await expect(resolveSessionDepth("ses_top2", chain({}))).resolves.toBe(0);
  });

  it("counts parentID hops to the root", async () => {
    const getSession = chain({ ses_a: "ses_b", ses_b: "ses_top", ses_top: null });
    await expect(resolveSessionDepth("ses_a", getSession)).resolves.toBe(2);
    await expect(resolveSessionDepth("ses_b", getSession)).resolves.toBe(1);
  });

  it("is null without a session, without a getter, or when a lookup fails", async () => {
    const getSession = chain({ ses_a: "ses_b" });
    await expect(resolveSessionDepth("", getSession)).resolves.toBeNull();
    await expect(resolveSessionDepth("ses_a", undefined)).resolves.toBeNull();
    const failing = vi.fn(async (_id: string) => {
      throw new Error("transient");
    });
    await expect(resolveSessionDepth("ses_a", failing)).resolves.toBeNull();
    const flaky = vi.fn(async (id: string) => {
      if (id === "ses_mid") throw new Error("transient");
      return { parentID: "ses_mid" as string | null };
    });
    await expect(resolveSessionDepth("ses_a", flaky)).resolves.toBeNull();
  });

  it("terminates on a parent cycle instead of looping", async () => {
    const getSession = chain({ ses_a: "ses_b", ses_b: "ses_a" });
    await expect(resolveSessionDepth("ses_a", getSession)).resolves.toBe(1);
  });
});

describe("resolveChildSession", () => {
  beforeEach(() => {
    resetRegistry();
  });

  afterEach(() => {
    resetRegistry();
  });

  it("resolves verdict and depth in a single walk (no double-fetch)", async () => {
    const getSession = vi.fn(async (id: string) => ({
      parentID: { ses_a: "ses_b", ses_b: "ses_top", ses_top: null }[id] ?? null,
    }));
    await expect(resolveChildSession("ses_a", getSession)).resolves.toEqual({
      isChild: true,
      depth: 2,
    });
    // One walk: ses_a → ses_b → ses_top. The second call is a cache hit.
    expect(getSession).toHaveBeenCalledTimes(3);
    await expect(resolveChildSession("ses_a", getSession)).resolves.toEqual({
      isChild: true,
      depth: 2,
    });
    expect(getSession).toHaveBeenCalledTimes(3);
  });

  it("keeps the duty verdict when deeper ancestry fails, without caching", async () => {
    const getSession = vi.fn(async (id: string) => {
      if (id === "ses_mid") throw new Error("transient");
      return { parentID: "ses_mid" as string | null };
    });
    await expect(resolveChildSession("ses_a", getSession)).resolves.toEqual({
      isChild: true,
      depth: null,
    });
    await expect(resolveChildSession("ses_a", getSession)).resolves.toEqual({
      isChild: true,
      depth: null,
    });
    expect(getSession).toHaveBeenCalledTimes(4);
  });

  it("never caches an unknown first hop", async () => {
    const unknown = vi.fn(async (_id: string) => null);
    await expect(resolveChildSession("ses_ghost", unknown)).resolves.toEqual({
      isChild: false,
      depth: null,
    });
    await expect(resolveChildSession("ses_ghost", unknown)).resolves.toEqual({
      isChild: false,
      depth: null,
    });
    expect(unknown).toHaveBeenCalledTimes(2);
  });

  it("primeChildSessionDutyExempt caches a duty-free verdict synchronously without host lookups", async () => {
    primeChildSessionDutyExempt("ses_prime_basic");
    const getSession = vi.fn(async () => ({ parentID: null }));
    await expect(resolveChildSession("ses_prime_basic", getSession)).resolves.toEqual({
      isChild: true,
      depth: 1,
    });
    await expect(resolveChildSession("ses_prime_basic", getSession)).resolves.toEqual({
      isChild: true,
      depth: 1,
    });
    expect(getSession).not.toHaveBeenCalled();
  });

  it("primeChildSessionDutyExempt overwrites a cached top-level negative without re-walking", async () => {
    const getSession = vi.fn(async () => ({ parentID: null }));
    await expect(resolveChildSession("ses_prime_overwrite", getSession)).resolves.toEqual({
      isChild: false,
      depth: 0,
    });
    primeChildSessionDutyExempt("ses_prime_overwrite");
    await expect(resolveChildSession("ses_prime_overwrite", getSession)).resolves.toEqual({
      isChild: true,
      depth: 1,
    });
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it("primeChildSessionDutyExempt never joins an in-flight walk and blocks its stale commit", async () => {
    let releaseLookup!: (info: { parentID: null }) => void;
    const lookupGate = new Promise<{ parentID: null }>((resolve) => {
      releaseLookup = resolve;
    });
    const getSession = vi.fn(async () => {
      await lookupGate;
      return { parentID: null };
    });
    const prePrimingWalk = resolveChildSession("ses_prime_race", getSession);
    expect(getSession).toHaveBeenCalledTimes(1);
    try {
      primeChildSessionDutyExempt("ses_prime_race");
      // Resolves from cache without waiting for the still-parked host lookup.
      await expect(
        Promise.race([
          resolveChildSession("ses_prime_race", getSession),
          new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 250)),
        ]),
      ).resolves.toEqual({ isChild: true, depth: 1 });
    } finally {
      releaseLookup({ parentID: null });
    }
    // The pre-priming walk resolves for its own caller, but must not commit over the primed entry.
    await expect(prePrimingWalk).resolves.toEqual({ isChild: false, depth: 0 });
    await expect(resolveChildSession("ses_prime_race", getSession)).resolves.toEqual({
      isChild: true,
      depth: 1,
    });
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it("primeChildSessionDutyExempt isolates session IDs sharing prefixes", async () => {
    primeChildSessionDutyExempt("ses_prime_iso_a");
    const getSession = vi.fn(async () => ({ parentID: null }));
    await expect(resolveChildSession("ses_prime_iso_b", getSession)).resolves.toEqual({
      isChild: false,
      depth: 0,
    });
    expect(getSession).toHaveBeenCalledTimes(1);
    await expect(resolveChildSession("ses_prime_iso_a", getSession)).resolves.toEqual({
      isChild: true,
      depth: 1,
    });
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it("clearSessionDirectory evicts a primed duty-exempt verdict", async () => {
    primeChildSessionDutyExempt("ses_prime_evict");
    clearSessionDirectory("ses_prime_evict");
    const getSession = vi.fn(async () => ({ parentID: null }));
    await expect(resolveChildSession("ses_prime_evict", getSession)).resolves.toEqual({
      isChild: false,
      depth: 0,
    });
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it("primeChildSessionDutyExempt preserves an existing child depth and ignores empty IDs", async () => {
    const parents: Record<string, string | null> = {
      ses_prime_gc: "ses_prime_c",
      ses_prime_c: "ses_prime_top",
      ses_prime_top: null,
    };
    const getSession = vi.fn(async (id: string) => ({ parentID: parents[id] ?? null }));
    await expect(resolveChildSession("ses_prime_gc", getSession)).resolves.toEqual({
      isChild: true,
      depth: 2,
    });
    primeChildSessionDutyExempt("ses_prime_gc");
    await expect(resolveChildSession("ses_prime_gc", getSession)).resolves.toEqual({
      isChild: true,
      depth: 2,
    });
    primeChildSessionDutyExempt("");
    await expect(resolveChildSession("", getSession)).resolves.toEqual({
      isChild: false,
      depth: null,
    });
  });
});

describe("isReviewArtifact", () => {
  it("matches the project-relative artifact path", () => {
    expect(isReviewArtifact(REVIEW)).toBe(true);
    expect(isReviewArtifact(`./${REVIEW}`)).toBe(true);
  });

  it("matches the neutral-home artifact path", () => {
    expect(isReviewArtifact(".dev-framework/review.md")).toBe(true);
    expect(isReviewArtifact(join("/proj", ".dev-framework/review.md"), "/proj")).toBe(true);
  });

  it("matches absolute paths under the project directory", () => {
    expect(isReviewArtifact(join("/proj", REVIEW), "/proj")).toBe(true);
  });

  it("rejects anything else", () => {
    expect(isReviewArtifact("src/index.ts")).toBe(false);
    expect(isReviewArtifact(".opencode/opencode-dev-framework/review.d/ses_abc.md")).toBe(false);
    expect(isReviewArtifact(join("/other", REVIEW), "/proj")).toBe(false);
    expect(isReviewArtifact("review.md")).toBe(false);
  });

  it("resolves non-canonical spellings to the same artifact", () => {
    expect(
      isReviewArtifact(".opencode/opencode-dev-framework/../opencode-dev-framework/review.md"),
    ).toBe(true);
    expect(isReviewArtifact("././.opencode/opencode-dev-framework/review.md")).toBe(true);
  });
});

describe("child sessions never touch the parent review artifact", () => {
  let directory: string;
  let logDir: string;
  let logFile: string;
  let priorLogFile: string | undefined;

  beforeEach(() => {
    clearConfigCache();
    resetRegistry();
    directory = mkdtempSync(join(tmpdir(), "df-child-"));
    writeFileSync(join(directory, ".opencode-dev-framework.yml"), "profile: standard\n");
    logDir = mkdtempSync(join(tmpdir(), "df-child-log-"));
    logFile = join(logDir, "test.log");
    priorLogFile = process.env.OPENCODE_DEV_FRAMEWORK_LOG_FILE;
    process.env.OPENCODE_DEV_FRAMEWORK_LOG_FILE = logFile;
  });

  afterEach(async () => {
    clearConfigCache();
    resetRegistry();
    await drainRuntimeStatusWrites();
    rmSync(directory, { recursive: true, force: true });
    rmSync(logDir, { recursive: true, force: true });
    if (priorLogFile === undefined) {
      delete process.env.OPENCODE_DEV_FRAMEWORK_LOG_FILE;
    } else {
      process.env.OPENCODE_DEV_FRAMEWORK_LOG_FILE = priorLogFile;
    }
    vi.restoreAllMocks();
  });

  function createMockCtx(
    sessionGet: (id: string) => Promise<{ parentID?: string | null }>,
    location: { directory: string; project?: string } = { directory },
  ) {
    const sessionHooks = new Map<string, (event: never) => Promise<void> | void>();
    const toolHooks = new Map<string, (event: never) => Promise<void> | void>();
    const permissionHooks = new Map<string, (event: never) => Promise<void> | void>();
    const makeRegistration = () => ({ dispose: vi.fn(async () => {}) });
    const ctx = {
      location: {
        directory: location.directory,
        ...(location.project !== undefined ? { project: { directory: location.project } } : {}),
      },
      session: {
        hook: vi.fn(async (name: string, callback: (event: never) => Promise<void> | void) => {
          sessionHooks.set(name, callback);
          return makeRegistration();
        }),
        prompt: vi.fn(),
        synthetic: vi.fn(),
        get: vi.fn(async (input: { sessionID: string }) => sessionGet(input.sessionID)),
      },
      permission: {
        hook: vi.fn(async (name: string, callback: (event: never) => Promise<void> | void) => {
          permissionHooks.set(name, callback);
          return makeRegistration();
        }),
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
      app: { version: "2.0.0" },
    };
    return { ctx, sessionHooks, toolHooks, permissionHooks };
  }

  async function setupWith(
    parents: Record<string, string | null>,
    profile = "standard",
    location: { directory: string; project?: string } = { directory },
    configBody?: string,
  ) {
    writeFileSync(
      join(directory, ".opencode-dev-framework.yml"),
      configBody ?? `profile: ${profile}\n`,
    );
    const { ctx, sessionHooks, toolHooks, permissionHooks } = createMockCtx(
      async (id) => ({
        parentID: parents[id] ?? null,
      }),
      location,
    );
    const mod = plugin as unknown as { setup: (c: unknown) => Promise<unknown> };
    const result = await mod.setup(ctx);
    return {
      dispose: result as (() => Promise<void> | void) | undefined,
      sessionHooks,
      toolHooks,
      permissionHooks,
      sessionGet: ctx.session.get,
      synthetic: ctx.session.synthetic,
    };
  }

  function logText(): string {
    try {
      return readFileSync(logFile, "utf8");
    } catch {
      return "";
    }
  }

  it("skips the idle gate for a child session (no continuation, skip logged)", async () => {
    const h = await setupWith({ ses_child: "ses_parent" });
    try {
      const idle = h.sessionHooks.get("experimental.idle");
      expect(idle).toBeDefined();
      await idle?.({ sessionID: "ses_child" } as never);
      expect(h.synthetic).not.toHaveBeenCalled();
      expect(logText()).toContain("child session owes no review duty");
    } finally {
      if (typeof h.dispose === "function") await h.dispose();
    }
  });

  it("logs the chain depth on the child skip (plan-24 tripwire)", async () => {
    const h = await setupWith({ ses_child: "ses_mid", ses_mid: "ses_top" });
    try {
      const idle = h.sessionHooks.get("experimental.idle");
      await idle?.({ sessionID: "ses_child" } as never);
      expect(h.synthetic).not.toHaveBeenCalled();
      expect(logText()).toContain("child session owes no review duty");
      expect(logText()).toContain('"depth":2');
    } finally {
      if (typeof h.dispose === "function") await h.dispose();
    }
  });

  it("still gates a top-level session and never consults the parent twice", async () => {
    const h = await setupWith({ ses_top: null });
    try {
      const idle = h.sessionHooks.get("experimental.idle");
      await idle?.({ sessionID: "ses_top" } as never);
      await idle?.({ sessionID: "ses_top" } as never);
      expect(h.synthetic).not.toHaveBeenCalled();
      expect(logText()).not.toContain("child session owes no review duty");
      expect(h.sessionGet).toHaveBeenCalledTimes(1);
    } finally {
      if (typeof h.dispose === "function") await h.dispose();
    }
  });

  it("denies child writes to review.md, allows top-level and unrelated child edits", async () => {
    const h = await setupWith({ ses_child: "ses_parent", ses_top: null });
    try {
      const executeBefore = h.toolHooks.get("execute.before");
      expect(executeBefore).toBeDefined();
      const reviewInput = { filePath: REVIEW };
      await expect(
        executeBefore?.({ tool: "edit", sessionID: "ses_child", input: reviewInput } as never),
      ).rejects.toThrow(/child sessions never write/i);
      await expect(
        executeBefore?.({ tool: "edit", sessionID: "ses_top", input: reviewInput } as never),
      ).resolves.toBeUndefined();
      await expect(
        executeBefore?.({
          tool: "edit",
          sessionID: "ses_child",
          input: { filePath: "src/index.ts" },
        } as never),
      ).resolves.toBeUndefined();
      // Unrelated child edits never consult the parent lookup (zero hot-path impact).
      // Artifact checks cost one cached walk each: the child boolean + 2-hop
      // depth walk share a single resolution (2 lookups), plus the
      // top-level boolean (1 lookup).
      expect(h.sessionGet).toHaveBeenCalledTimes(3);
    } finally {
      if (typeof h.dispose === "function") await h.dispose();
    }
  });

  it("denies child shell-redirect writes, allows reads and top-level redirects", async () => {
    const h = await setupWith({ ses_child: "ses_parent", ses_top: null });
    try {
      const executeBefore = h.toolHooks.get("execute.before");
      await expect(
        executeBefore?.({
          tool: "bash",
          sessionID: "ses_child",
          input: { command: `cat > ${REVIEW} <<'EOF'\nhi\nEOF` },
        } as never),
      ).rejects.toThrow(/child sessions never write/i);
      await expect(
        executeBefore?.({
          tool: "bash",
          sessionID: "ses_child",
          input: { command: "echo hi | tee a.md b.md" },
        } as never),
      ).resolves.toBeUndefined();
      // Bare mentions are reads, not writes — allowed.
      await expect(
        executeBefore?.({
          tool: "bash",
          sessionID: "ses_child",
          input: { command: `grep review ${REVIEW}` },
        } as never),
      ).resolves.toBeUndefined();
      // Wrapper-prefixed tee and argv writers are writes — denied.
      await expect(
        executeBefore?.({
          tool: "bash",
          sessionID: "ses_child",
          input: { command: `echo hi | sudo tee ${REVIEW}` },
        } as never),
      ).rejects.toThrow(/child sessions never write/i);
      await expect(
        executeBefore?.({
          tool: "bash",
          sessionID: "ses_child",
          input: { command: `cp a.md ${REVIEW}` },
        } as never),
      ).rejects.toThrow(/child sessions never write/i);
      await expect(
        executeBefore?.({
          tool: "bash",
          sessionID: "ses_top",
          input: { command: `echo hi > ${REVIEW}` },
        } as never),
      ).resolves.toBeUndefined();
    } finally {
      if (typeof h.dispose === "function") await h.dispose();
    }
  });

  it("denies child review.md edits at the permission layer, leaves the rest untouched", async () => {
    const h = await setupWith({ ses_child: "ses_parent", ses_top: null });
    try {
      const permissionEvaluate = h.permissionHooks.get("evaluate");
      expect(permissionEvaluate).toBeDefined();
      const childEvent = {
        action: "edit",
        resources: [REVIEW],
        effect: "allow",
        sessionID: "ses_child",
      };
      await permissionEvaluate?.(childEvent as never);
      expect(childEvent.effect).toBe("deny");
      const topEvent = {
        action: "edit",
        resources: [REVIEW],
        effect: "allow",
        sessionID: "ses_top",
      };
      await permissionEvaluate?.(topEvent as never);
      expect(topEvent.effect).toBe("allow");
      const otherEvent = {
        action: "edit",
        resources: ["src/index.ts"],
        effect: "allow",
        sessionID: "ses_child",
      };
      await permissionEvaluate?.(otherEvent as never);
      expect(otherEvent.effect).toBe("allow");
    } finally {
      if (typeof h.dispose === "function") await h.dispose();
    }
  });

  it("never consults the parent lookup for non-artifact permission checks", async () => {
    const h = await setupWith({ ses_child: "ses_parent" });
    try {
      const callsBefore = (h.sessionGet as unknown as { mock: { calls: unknown[] } }).mock.calls
        .length;
      const permissionEvaluate = h.permissionHooks.get("evaluate");
      await permissionEvaluate?.({
        action: "edit",
        resources: ["src/index.ts"],
        effect: "allow",
        sessionID: "ses_child",
      } as never);
      await permissionEvaluate?.({
        action: "shell",
        resources: ["grep review.md src/"],
        effect: "allow",
        sessionID: "ses_child",
      } as never);
      const callsAfter = (h.sessionGet as unknown as { mock: { calls: unknown[] } }).mock.calls
        .length;
      expect(callsAfter).toBe(callsBefore);
    } finally {
      if (typeof h.dispose === "function") await h.dispose();
    }
  });

  it("parses shell redirect targets once per execute.before call (plan 33 WP-15)", async () => {
    const h = await setupWith({ ses_top: null });
    try {
      const executeBefore = h.toolHooks.get("execute.before");
      redirectParseCounts.count = 0;
      // Pin: the hook body tokenizes the command exactly once. The guard
      // seam reuses these targets via `preparsed` (proven in
      // protect.test.ts) instead of parsing again — module-internal
      // re-parses are invisible to this counter by design.
      await expect(
        executeBefore?.({
          tool: "bash",
          sessionID: "ses_top",
          input: { command: "echo hi > out.txt" },
        } as never),
      ).resolves.toBeUndefined();
      expect(redirectParseCounts.count).toBe(1);
    } finally {
      if (typeof h.dispose === "function") await h.dispose();
    }
  });

  it("parses shell redirect targets once per permission.evaluate call (plan 33 WP-15)", async () => {
    const h = await setupWith({ ses_top: null });
    try {
      const permissionEvaluate = h.permissionHooks.get("evaluate");
      redirectParseCounts.count = 0;
      await permissionEvaluate?.({
        action: "shell",
        resources: ["echo hi > out.txt"],
        effect: "allow",
        sessionID: "ses_top",
      } as never);
      expect(redirectParseCounts.count).toBe(1);
    } finally {
      if (typeof h.dispose === "function") await h.dispose();
    }
  });

  it("dispose drains the armed runtime snapshot write (teardown/rmSync race)", async () => {
    const h = await setupWith({ ses_top: null });
    if (typeof h.dispose === "function") await h.dispose();
    // Without the teardown drain this is racy: the fire-and-forget
    // "armed" stamp may still be scanning when the caller removes the
    // project directory, and a landing write mid-removal surfaces as
    // ENOTEMPTY on recursive remove.
    expect(existsSync(snapshotPath(directory))).toBe(true);
  });

  it("drain covers the stamp scan window, not just the write", async () => {
    // A drain issued before the scan finishes must still block until the
    // resulting write lands: tracking starts at claim time, so the pending
    // set is never empty-observable mid-stamp.
    stampRuntimeStatus(directory, "experimental.idle", "armed");
    await drainRuntimeStatusWrites(directory);
    expect(existsSync(snapshotPath(directory))).toBe(true);
  });

  it("denies child shell-redirect writes at the permission layer across all resources", async () => {
    const h = await setupWith({ ses_child: "ses_parent" });
    try {
      const permissionEvaluate = h.permissionHooks.get("evaluate");
      const redirectEvent = {
        action: "shell",
        resources: [`printf x > ${REVIEW}`],
        effect: "allow",
        sessionID: "ses_child",
      };
      await permissionEvaluate?.(redirectEvent as never);
      expect(redirectEvent.effect).toBe("deny");
      // Edit events name every resource, not just the first.
      const multiEvent = {
        action: "edit",
        resources: ["src/index.ts", REVIEW],
        effect: "allow",
        sessionID: "ses_child",
      };
      await permissionEvaluate?.(multiEvent as never);
      expect(multiEvent.effect).toBe("deny");
    } finally {
      if (typeof h.dispose === "function") await h.dispose();
    }
  });

  it("warns instead of denying child artifact writes in advisory profile", async () => {
    const h = await setupWith({ ses_child: "ses_parent" }, "advisory");
    try {
      const executeBefore = h.toolHooks.get("execute.before");
      await expect(
        executeBefore?.({
          tool: "edit",
          sessionID: "ses_child",
          input: { filePath: REVIEW },
        } as never),
      ).resolves.toBeUndefined();
      await expect(
        executeBefore?.({
          tool: "bash",
          sessionID: "ses_child",
          input: { command: `echo hi > ${REVIEW}` },
        } as never),
      ).resolves.toBeUndefined();
      const permissionEvaluate = h.permissionHooks.get("evaluate");
      const childEvent = {
        action: "edit",
        resources: [REVIEW],
        effect: "allow",
        sessionID: "ses_child",
      };
      await permissionEvaluate?.(childEvent as never);
      expect(childEvent.effect).toBe("allow");
      expect(logText()).toContain("child sessions never write");
    } finally {
      if (typeof h.dispose === "function") await h.dispose();
    }
  });

  it("denies child artifact writes before preflight in permission.evaluate", async () => {
    const h = await setupWith(
      { ses_child: "ses_parent", ses_top: null },
      "standard",
      { directory },
      'profile: standard\npreflight:\n  - "Check the diff"\n',
    );
    try {
      const permissionEvaluate = h.permissionHooks.get("evaluate");
      const childEvent = {
        action: "edit",
        resources: [REVIEW, "src/a.ts"],
        effect: "allow",
        sessionID: "ses_child",
      };
      await permissionEvaluate?.(childEvent as never);
      expect(childEvent.effect).toBe("deny");
      expect(childEvent.message).toContain("child sessions never write");
      expect(childEvent.message).not.toContain("pre-flight");

      const topEvent = {
        action: "edit",
        resources: [REVIEW, "src/a.ts"],
        effect: "allow",
        sessionID: "ses_top",
      };
      await permissionEvaluate?.(topEvent as never);
      expect(topEvent.effect).toBe("deny");
      expect(topEvent.message).toContain("pre-flight");
    } finally {
      if (typeof h.dispose === "function") await h.dispose();
    }
  });

  it("denies child shell redirects to the root review artifact from a subdirectory Location", async () => {
    const subDir = join(directory, "packages", "sub");
    mkdirSync(subDir, { recursive: true });
    const h = await setupWith({ ses_child: "ses_parent" }, "standard", {
      directory: subDir,
      project: directory,
    });
    try {
      const executeBefore = h.toolHooks.get("execute.before");
      await expect(
        executeBefore?.({
          tool: "bash",
          sessionID: "ses_child",
          input: { command: "echo hi > ../../.dev-framework/review.md" },
        } as never),
      ).rejects.toThrow(/child sessions never write/i);
      const permissionEvaluate = h.permissionHooks.get("evaluate");
      const redirectEvent = {
        action: "shell",
        resources: ["echo hi > ../../.dev-framework/review.md"],
        effect: "allow",
        sessionID: "ses_child",
      };
      await permissionEvaluate?.(redirectEvent as never);
      expect(redirectEvent.effect).toBe("deny");
    } finally {
      if (typeof h.dispose === "function") await h.dispose();
    }
  });
});
