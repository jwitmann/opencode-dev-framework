/**
 * Pi adapter (plan 29 slices 1–4: lifecycle, constitution, duties,
 * pre-flight, guardrails, post-edit feedback, settlement gate).
 *
 * One logic, three wirings: every verdict, reason string, and gate
 * evaluation comes from core. This module is only wiring: Pi event
 * registration, `ctx.exec` transport, and structured-prompt section
 * injection. It must not import OpenCode or DSH adapter code.
 *
 * Seams touched: events (`session_start`, `session_shutdown`,
 * `before_agent_start`, `tool_call`, `tool_result`,
 * `agent_before_settle`). Later slices add tools and commands.
 *
 * Directory: `ctx.cwd` of the starting session. An empty `cwd` stays
 * dormant (fail closed): enforcing under an unknown project directory
 * is worse than standing down. The resolved directory is the config
 * source and the `cwd` for every subprocess.
 *
 * State is memory-only: Pi exposes no storage seam, so per-session
 * scopes live in a map pruned on `session_shutdown` and block /
 * no-progress stores reset on directory rebuild (documented reset,
 * matching the plan's temporary-memory acceptance).
 *
 * Logging: Pi exposes no extension logger, so the adapter writes
 * structured `[odf]` lines to stderr (never stdout, so print-mode
 * results stay clean) and additionally surfaces warn/error through
 * `ctx.ui.notify` when a UI exists.
 */

import { createBlockStore, createStuckSnapshotStore } from "../../core/block-store.js";
import { loadConfig } from "../../core/config.js";
import { createChangedFileTracker } from "../../core/gate.js";
import {
  artifactStateFirst,
  childArtifactDenial,
  createPassCache,
  isReviewArtifact,
  preflightBlockReason,
} from "../../core/harness.js";
import {
  createLintLimiter,
  detectPreCommitAvailability,
  formatFile,
  isFormatFailure,
  isLintFailure,
  type LintOutcome,
  lintFile,
  summarizeFormat,
  summarizeLint,
} from "../../core/lint.js";
import { PREFLIGHT_RELS } from "../../core/paths.js";
import { decideFileGuard, decideShellGuard, type GuardResult } from "../../core/protect.js";
import { renderDutyRoster } from "../../core/roster.js";
import { loadConstitution } from "../../core/rules.js";
import {
  actOnVerdict,
  type HookState,
  reloadConfigIfChanged,
  runCompletion,
  safeLog,
  setActiveState,
  setFallbackLog,
  stampRuntimeStatus,
} from "../../core/run-hooks.js";
import type { Profile, ResolvedConfig } from "../../core/types.js";
import { checkTemplateUpdates, driftMentionLine } from "../../core/update.js";
import { snapshotEnforceable } from "../../core/weakening.js";
import {
  buildPiSections,
  extractPiCommand,
  extractPiPaths,
  extractPiShellTargets,
  hasParentToolCall,
  isPiChildProcess,
  sessionIdOf,
} from "./extract.js";

// ---------------------------------------------------------------------------
// Minimal structural Pi types (no Pi host imports — the adapter stays
// dependency-free; shapes verified against the installed Pi 1.7.0
// `dist/core/extensions/types.d.ts` during the slice-0 spike).
// ---------------------------------------------------------------------------

/** Print/interactive mode. Informational and reserved: later slices
 * branch print-vs-interactive display (status text, handoff) on it. */
export type PiMode = "tui" | "rpc" | "json" | "print";

export interface PiExecResult {
  stdout: string;
  stderr: string;
  /** Exit code, or 128 + signal number when a signal ended the command. */
  code: number;
  /** Terminated by Pi: timeout, abort, or output over `maxBuffer`. */
  killed: boolean;
}

export interface PiExtensionContext {
  readonly cwd: string;
  readonly mode: PiMode;
  readonly hasUI: boolean;
  readonly sessionManager: {
    getSessionId(): string;
  };
  readonly ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
  exec(
    command: string,
    args: string[],
    options?: { cwd?: string; timeout?: number; signal?: AbortSignal },
  ): Promise<PiExecResult>;
}

export interface PiSessionStartEvent {
  readonly type: "session_start";
  readonly reason: "startup" | "reload" | "new" | "resume" | "fork";
  readonly previousSessionFile?: string;
}

export interface PiSessionShutdownEvent {
  readonly type: "session_shutdown";
  readonly reason: "quit" | "reload" | "new" | "resume" | "fork";
  readonly targetSessionFile?: string;
}

export interface PiBeforeAgentStartEvent {
  readonly type: "before_agent_start";
  readonly messageType: "user" | "custom";
  readonly systemPrompt: string;
  /** Mutable by design: section writes are how Pi composes the prompt. */
  readonly systemPromptOptions: {
    sections: Record<string, string>;
  };
}

/** What a `before_agent_start` handler may return; undefined keeps input. */
export type PiBeforeAgentStartResult = {
  message?: unknown;
  systemPrompt?: string;
};

/** A tool call awaiting the preflight decision. `input` is the raw JSON args. */
export interface PiToolCallEvent {
  type: "tool_call";
  /** The call's id; `<parent id>/<n>` for calls another tool made. */
  toolCallId: string;
  /** Set when another tool issued this call (nested execution). */
  parentToolCallId?: string | null;
  toolName: string;
  input: unknown;
}

/**
 * What a `tool_call` handler may return. `block` denies execution;
 * `terminate` is never set by this adapter: a denied edit must not kill
 * the whole run. The `{ block: true, reason }` denial shape is proven
 * honored by Pi 1.7.0 — the slice-0 spike returned it for a sentinel
 * path and the host skipped execution (no `tool_result`, file absent).
 * Undefined allows.
 */
export type PiToolCallResult = { block?: boolean; reason?: string } | undefined;

/** A tool-call result awaiting the feedback decision. */
export interface PiToolResultEvent {
  type: "tool_result";
  /** The call's id; `<parent id>/<n>` for nested calls. */
  toolCallId: string;
  /** Set when another tool issued this call (nested execution). */
  parentToolCallId?: string | null;
  toolName: string;
  input: unknown;
  content: PiResultBlock[];
  /**
   * Machine-readable result. A patch that replaces `content` must return
   * this unchanged alongside it, or the host drops it as stale.
   */
  structuredContent?: unknown;
  details?: unknown;
  isError: boolean;
  usage?: unknown;
}

/** A single content block in a Pi tool result (text or image). */
export interface PiResultBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}

/**
 * Changes a `tool_result` handler makes. Omitted fields stay as they are,
 * except that replacing `content` without returning `structuredContent`
 * drops the structured content — so every patch below carries it forward.
 */
export interface PiToolResultPatch {
  content?: PiResultBlock[];
  details?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
  usage?: unknown;
}

/** A single entry in a settlement-boundary proposal. */
export interface PiBoundaryEntry {
  type: string;
  customType?: string;
  content?: unknown;
  display?: boolean;
  details?: unknown;
  [key: string]: unknown;
}

/** The actionable settlement boundary: may append entries, may continue. */
export interface PiAgentBeforeSettleEvent {
  type: "agent_before_settle";
  /** Entries proposed so far, in order — preserved, never replaced. */
  entries: PiBoundaryEntry[];
  /** Whether a continuation was already requested. */
  continue: boolean;
  /** How the run ended. Only `completed` runs reach the gate. */
  outcome: "completed" | "aborted" | "error";
}

export interface PiAgentBeforeSettleResult {
  entries?: PiBoundaryEntry[];
  continue?: boolean;
}

/** Stable identity stamped on the gate's settlement entry. */
export const PI_COMPLETION_GATE_TYPE = "odf-completion-gate";

export interface PiApi {
  on(
    event: "session_start",
    handler: (event: PiSessionStartEvent, ctx: PiExtensionContext) => Promise<void> | void,
  ): () => void;
  on(
    event: "session_shutdown",
    handler: (event: PiSessionShutdownEvent, ctx: PiExtensionContext) => Promise<void> | void,
  ): () => void;
  on(
    event: "before_agent_start",
    handler: (
      event: PiBeforeAgentStartEvent,
      ctx: PiExtensionContext,
    ) => Promise<PiBeforeAgentStartResult | undefined> | PiBeforeAgentStartResult | undefined,
  ): () => void;
  on(
    event: "tool_call",
    handler: (
      event: PiToolCallEvent,
      ctx: PiExtensionContext,
    ) => Promise<PiToolCallResult> | PiToolCallResult,
  ): () => void;
  on(
    event: "tool_result",
    handler: (
      event: PiToolResultEvent,
      ctx: PiExtensionContext,
    ) => Promise<PiToolResultPatch | undefined> | PiToolResultPatch | undefined,
  ): () => void;
  on(
    event: "agent_before_settle",
    handler: (
      event: PiAgentBeforeSettleEvent,
      ctx: PiExtensionContext,
    ) => Promise<PiAgentBeforeSettleResult | undefined> | PiAgentBeforeSettleResult | undefined,
  ): () => void;
}

/** Per-session injection scope: what this session already received. */
interface PiSessionScope {
  /** Section name → exact content last written for this session. */
  injected: Map<string, string>;
  /** Startup drift mention attempted (best-effort, once per session). */
  driftDone: boolean;
  /** Drift line computed on the first run, reused on later runs. */
  driftLine: string | null;
}

function freshScope(): PiSessionScope {
  return { injected: new Map(), driftDone: false, driftLine: null };
}

/**
 * What a guard *evaluation failure* (not a verdict — an exception) does.
 * Profile-dependent like every other enforcement decision: advisory and
 * off report and allow; standard/strict fail closed (unknown =
 * untrusted). Pure for testability. Twin of the DSH adapter's helper —
 * kept local (not core) so neither adapter imports the other.
 */
export function guardErrorDecision(profile: Profile): "allow" | "deny" {
  return profile === "advisory" || profile === "off" ? "allow" : "deny";
}

/**
 * Map a non-allow guard verdict to a Pi preflight decision. A `deny`
 * blocks; a `warn` allows (the warn was already logged) — advisory
 * warns and allows, exactly like the sibling adapters. Never sets
 * `terminate`: a denied edit must not kill the whole run.
 */
function toPiBlock(verdict: GuardResult): PiToolCallResult {
  if (verdict.decision !== "deny") {
    return undefined;
  }
  return { block: true, reason: verdict.reason ?? "blocked by guardrails" };
}

/** Cap for the linter-output body in one feedback line. */
const MAX_LINT_FEEDBACK_CHARS = 4000;

/** Maximum fault lines in one block decision; the tail names the rest. */
const MAX_LINT_BLOCK_LINES = 5;

/** Suffix marking truncated feedback; the char cap is exact by construction. */
const TRUNCATED_SUFFIX = "… (truncated)";

/**
 * Model-fault lint failures for a same-turn `tool_result` decision. A
 * finding blames the edit, so the model sees it as a failed tool call
 * and fixes it in the same turn — stronger than the OpenCode
 * `execute.after`, which can only log after the edit lands. A finding
 * means: nonzero exit, no timeout, not the 127 command-not-found
 * convention, and the linter actually printed something. Everything else
 * (timeouts, spawn failures, missing binaries, silent crashes and silent
 * nonzero exits) is infra the model cannot fix by editing: log it and
 * keep gate tracking, never wedge the edit. Pure for testability. Twin
 * of the DSH adapter's `lintBlockLines` — kept local (not core) so
 * neither adapter imports the other, and deliberately unprefixed like
 * its `guardErrorDecision` twin: the module path already namespaces.
 */
export function lintBlockLines(outcomes: LintOutcome[]): string[] {
  const faults: Array<{ filePath: string; line: string }> = [];
  for (const outcome of outcomes) {
    if (outcome.skipped || outcome.result === undefined) {
      continue;
    }
    if (outcome.result.timedOut || outcome.result.exitCode === 0) {
      continue;
    }
    if (outcome.result.exitCode === 127) {
      continue;
    }
    const output = [outcome.result.stdout, outcome.result.stderr]
      .map((part) => part.trim())
      .filter((part) => part !== "")
      .join("\n");
    if (output === "") {
      continue;
    }
    const capped =
      output.length > MAX_LINT_FEEDBACK_CHARS
        ? `${output.slice(0, MAX_LINT_FEEDBACK_CHARS - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`
        : output;
    faults.push({
      filePath: outcome.filePath,
      line: `lint failed for ${outcome.filePath} (exit ${outcome.result.exitCode}):\n${capped}`,
    });
  }
  if (faults.length <= MAX_LINT_BLOCK_LINES) {
    return faults.map((fault) => fault.line);
  }
  const shown = faults.slice(0, MAX_LINT_BLOCK_LINES);
  const omitted = faults.slice(MAX_LINT_BLOCK_LINES).map((fault) => fault.filePath);
  return [
    ...shown.map((fault) => fault.line),
    `(findings omitted for ${omitted.length} more files: ${omitted.join(", ")})`,
  ];
}

/**
 * Register the ODF gates on a Pi extension host. Synchronous like every
 * Pi extension factory: no background process, watcher, socket, or timer
 * starts here. A project with a broken config gets no enforcement at
 * all — error-logged, never throwing: failing the whole host mount for
 * one project's broken yml would brick unrelated sessions (mirror of
 * the other adapters' setup behavior).
 */
export default function (pi: PiApi): void {
  let directory = "";
  let hook: HookState | null = null;
  const sessions = new Map<string, PiSessionScope>();

  // Re-entrancy guard: format-then-lint runs through the shared limiter,
  // and this set keeps two interleaved `tool_result` handlers (Pi runs
  // sibling tools concurrently) from formatting/linting the same file
  // twice. Lives here, never in core.
  const inflight = new Set<string>();

  /** Best-effort extra rendering: never throws into the log path. */
  function formatExtra(extra: Record<string, unknown> | undefined): string {
    if (extra === undefined) {
      return "";
    }
    try {
      return ` ${JSON.stringify(extra)}`;
    } catch {
      return " [unserializable extra]";
    }
  }

  /** Adapter log: stderr always, UI notify for warn/error when UI exists. */
  function makeLog(ctx?: PiExtensionContext) {
    return async (
      level: "debug" | "info" | "warn" | "error",
      message: string,
      extra?: Record<string, unknown>,
    ): Promise<void> => {
      const line = `[odf] ${level} ${message}${formatExtra(extra)}`;
      if (level === "error") {
        console.error(line);
      } else {
        console.warn(line);
      }
      try {
        if (ctx?.hasUI === true && (level === "warn" || level === "error")) {
          ctx.ui.notify(`[odf] ${message}`, level === "warn" ? "warning" : level);
        }
      } catch {
        // Notification is best-effort; stderr already carries the line.
      }
    };
  }

  setFallbackLog(makeLog());

  /**
   * `RunCommand` over `ctx.exec`: the `(string[], {cwd, timeout})`
   * shape core expects. Pi's `killed` covers timeout, abort, and
   * output-cap truncation; it maps to `timedOut` as the closest core
   * signal (documented approximation — the gate treats it as a retry,
   * never as a pass).
   */
  function runOverExec(ctx: PiExtensionContext) {
    return async (command: string[], options: { cwd?: string; timeout?: number } = {}) => {
      const [head, ...rest] = command;
      if (head === undefined) {
        return { stdout: "", stderr: "empty command", exitCode: 127, timedOut: false };
      }
      try {
        const result = await ctx.exec(head, rest, {
          cwd: options.cwd ?? directory,
          timeout: (options.timeout ?? 60) * 1000,
        });
        return {
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.code,
          timedOut: result.killed,
        };
      } catch (error) {
        return {
          stdout: "",
          stderr: String((error as Error)?.message ?? error),
          exitCode: 127,
          timedOut: false,
        };
      }
    };
  }

  function scopeFor(sessionId: string): PiSessionScope {
    let scope = sessions.get(sessionId);
    if (scope === undefined) {
      scope = freshScope();
      sessions.set(sessionId, scope);
    }
    return scope;
  }

  pi.on("session_start", async (event, ctx) => {
    const rawCwd: unknown = ctx.cwd;
    const dir = typeof rawCwd === "string" && rawCwd !== "" ? rawCwd : "";
    if (dir === "") {
      // Fail closed: no project directory, no enforcement.
      await makeLog(ctx)("error", "session_start without a working directory — ODF gates disabled");
      hook = null;
      directory = "";
      setActiveState(null);
      return;
    }
    const sessionId = sessionIdOf(ctx);
    // A new runtime or project replacement rebuilds from scratch: never
    // let an earlier in-memory PASS bless the current tree. Rebuilds are
    // host-forced: the Pi factory receives no ctx, so the project
    // directory is only known per session_start event.
    if (hook === null || directory !== dir) {
      let config: ResolvedConfig;
      try {
        config = loadConfig(dir);
      } catch (error) {
        // Honestly dormant, not stale: a failed rebuild must not leave
        // the previous directory's hook live for this directory.
        await makeLog(ctx)(
          "error",
          `loadConfig(${dir}) failed: ${(error as Error)?.message ?? error} — ODF gates disabled`,
        );
        hook = null;
        directory = dir;
        sessions.clear();
        setActiveState(null);
        return;
      }
      const log = makeLog(ctx);
      const blockCounts = new Map<string, number>();
      hook = {
        directory: dir,
        config,
        initialEnforceable: snapshotEnforceable(config),
        log,
        run: runOverExec(ctx),
        tracker: createChangedFileTracker(),
        constitution: null,
        blockCounts,
        blocks: createBlockStore(undefined, blockCounts),
        stuckSnapshots: createStuckSnapshotStore(undefined),
        lintLimiter: createLintLimiter(),
        passCache: createPassCache(),
        sessionIgnores: [],
        lastConfigCheck: 0,
        lastIdleHandled: new Map<string, number>(),
      };
      directory = dir;
      sessions.clear();
      setActiveState(hook);
    } else {
      // Same directory, later session: rebind the host-bound seams so
      // notifications and subprocesses attribute to this session's ctx,
      // not the first session's.
      hook.log = makeLog(ctx);
      hook.run = runOverExec(ctx);
    }
    // Every start reason (startup, reload, new, resume, fork) gets a
    // fresh injection scope and a cleared pass cache: a resumed or
    // forked session re-verifies from scratch, never reusing a PASS
    // another session earned.
    sessions.set(sessionId, freshScope());
    if (
      hook !== null &&
      (event.reason === "new" || event.reason === "resume" || event.reason === "fork")
    ) {
      hook.passCache.key = null;
      hook.passCache.summary = null;
    }
    // Runtime snapshot for status surfaces (fire-and-forget, never
    // throws): "armed" until a gate evaluation reports otherwise. Only
    // for live mounts — a failed config load stays snapshot-silent.
    if (hook !== null) {
      stampRuntimeStatus(directory, "settlement", "armed");
    }
    await safeLog(hook, "debug", `session started (${event.reason})`, { sessionID: sessionId });
  });

  pi.on("session_shutdown", async (event, ctx) => {
    const sessionId = sessionIdOf(ctx);
    if (sessionId !== "unknown") {
      sessions.delete(sessionId);
    }
    await safeLog(hook, "debug", `session ended (${event.reason})`, {
      sessionID: sessionId,
    });
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const current = hook;
    // Dormant before any successful session_start (broken config): never
    // let a missing mount break run assembly.
    if (current === null) {
      return undefined;
    }
    try {
      await reloadConfigIfChanged(current);
      // No `off` early-return: an off profile yields an empty `desired`
      // below, so the removal path strips sections a previous profile
      // injected instead of leaving them stale.
      const sessionId = sessionIdOf(ctx);
      // Degraded identity ("unknown") never enters the dedup map: always
      // write, so a broken session manager can only cause prompt-cache
      // churn, never a missing constitution.
      const scope = sessionId === "unknown" ? freshScope() : scopeFor(sessionId);
      // The constitution lives in core-owned `current.constitution`:
      // `reloadConfigIfChanged` above already refreshed it (with the
      // config) when the config file moved, so only a first sighting
      // needs an explicit load — the DSH `agent/pre-step` shape.
      if (current.constitution === null) {
        const loaded = await loadConstitution(current.config, current.directory);
        current.constitution = loaded.constitution;
        if (loaded.warning !== undefined) {
          await safeLog(current, "warn", loaded.warning);
        }
      }
      let driftLine: string | null = scope.driftLine;
      if (!scope.driftDone) {
        scope.driftDone = true;
        try {
          // No skill-mirror root: Pi defines no `.dsh/skills`-style
          // mirror yet, so the drift line covers templates only.
          driftLine = driftMentionLine(await checkTemplateUpdates(current.directory));
          scope.driftLine = driftLine;
        } catch (error) {
          await safeLog(current, "debug", "startup drift check failed silently", {
            error: String(error),
          });
        }
      }
      const desired = buildPiSections({
        constitution: current.constitution,
        roster: renderDutyRoster(current.config),
        driftLine,
      });
      // Change-only writes keyed by stable ODF section names: repeated
      // runs neither duplicate content nor churn the prompt cache.
      // Removal closes the other direction: sections written before but
      // no longer desired (profile switched off, drift resolved) leave.
      let changed = false;
      for (const name of [...scope.injected.keys()]) {
        if (!(name in desired)) {
          delete event.systemPromptOptions.sections[name];
          scope.injected.delete(name);
          changed = true;
        }
      }
      for (const [name, content] of Object.entries(desired)) {
        if (scope.injected.get(name) !== content) {
          event.systemPromptOptions.sections[name] = content;
          scope.injected.set(name, content);
          changed = true;
        }
      }
      if (changed) {
        await safeLog(current, "info", "constitution injected at session start", {
          sessionID: sessionId,
        });
      }
      return undefined;
    } catch (error) {
      // Injection is advisory by nature (the gates still enforce): never
      // let a load failure break run assembly.
      await safeLog(
        current,
        "warn",
        `before_agent_start inject error (fail-open): ${(error as Error)?.message ?? error}`,
      );
      return undefined;
    }
  });

  pi.on("tool_call", async (event, _ctx) => {
    const current = hook;
    // Dormant before any successful session_start: allow, never break
    // tool execution for a mount that never happened.
    if (current === null) {
      return undefined;
    }
    try {
      await reloadConfigIfChanged(current);
      // Fully off means no gates of any kind. `protect_off` only stands
      // down the *guardrails* — pre-flight below still fires under it,
      // mirroring the sibling adapters (bail on profile-off only).
      if (current.config.profile === "off") {
        return undefined;
      }
      const paths = extractPiPaths(event.toolName, event.input);
      const command = extractPiCommand(event.toolName, event.input);
      // Children never write the parent's review artifact. Not a
      // guardrail — it fires under `protect_off` too — so it sits above
      // both pre-flight and the guard tiers, where the specific duty
      // message wins. A nested call (parentToolCallId set) is the only
      // in-process parentage Pi exposes; top-level sessions pass through:
      // the duty is theirs. Out-of-process subagents get explicit role
      // propagation in slice 6.
      {
        const candidates =
          command === undefined
            ? paths
            : [...paths, ...extractPiShellTargets(event.toolName, command)];
        if (candidates.some((p) => isReviewArtifact(p, current.directory))) {
          if (hasParentToolCall(event)) {
            const reason = childArtifactDenial();
            if (current.config.profile === "advisory") {
              await safeLog(current, "warn", reason, { tool: event.toolName });
            } else {
              await safeLog(current, "error", reason, { tool: event.toolName });
              return { block: true, reason };
            }
          }
        }
      }
      // Pre-flight harness (mirror of the sibling order: pre-flight
      // before guardrails, advisory warns and continues). Only file-tool
      // paths are gated — shell tools fall through to the guard tiers
      // below, exactly like `preflightBlockReason` returning null for
      // non-file tools on the other adapters.
      if (current.config.preflight.length > 0) {
        const artifact = await artifactStateFirst(current.directory, PREFLIGHT_RELS);
        for (const filePath of paths) {
          const reason = preflightBlockReason(
            current.config,
            event.toolName,
            filePath,
            artifact,
            current.directory,
          );
          if (reason !== null) {
            if (current.config.profile === "advisory") {
              await safeLog(current, "warn", reason, { tool: event.toolName, filePath });
            } else {
              await safeLog(current, "error", reason, { tool: event.toolName, filePath });
              return { block: true, reason };
            }
          }
        }
      }
      // `protect_off` stands down the guardrails only — pre-flight above
      // already fired. (Profile-off bailed at the top: no gates at all.)
      if (current.config.protect_off === true) {
        return undefined;
      }
      if (command !== undefined) {
        const verdict = decideShellGuard(current.config, command, undefined, event.toolName);
        if (verdict.decision !== "allow") {
          await safeLog(current, "warn", verdict.reason ?? "shell call blocked", {
            tool: event.toolName,
          });
          return toPiBlock(verdict);
        }
        for (const target of extractPiShellTargets(event.toolName, command)) {
          const fileVerdict = decideFileGuard(
            current.config,
            target,
            current.directory,
            undefined,
            event.toolName,
          );
          if (fileVerdict.decision !== "allow") {
            await safeLog(current, "warn", fileVerdict.reason ?? "redirect target blocked", {
              tool: event.toolName,
              target,
            });
            return toPiBlock(fileVerdict);
          }
        }
      }
      for (const filePath of paths) {
        const verdict = decideFileGuard(
          current.config,
          filePath,
          current.directory,
          undefined,
          event.toolName,
        );
        if (verdict.decision !== "allow") {
          await safeLog(current, "warn", verdict.reason ?? "file call blocked", {
            tool: event.toolName,
            filePath,
          });
          return toPiBlock(verdict);
        }
      }
      return undefined;
    } catch (error) {
      // Evaluation failure (not a verdict): profile-dependent, like every
      // other enforcement decision. Advisory reports and allows;
      // standard/strict fail closed — a guard that cannot evaluate must
      // not silently permit.
      const message = `tool_call guard error: ${(error as Error)?.message ?? error}`;
      if (guardErrorDecision(current.config.profile) === "deny") {
        await safeLog(current, "error", message);
        return { block: true, reason: message };
      }
      await safeLog(current, "warn", message);
      return undefined;
    }
  });

  pi.on("tool_result", async (event, _ctx) => {
    const current = hook;
    // Dormant before any successful session_start: nothing tracked, no
    // feedback — never break result delivery for a mount that never
    // happened.
    if (current === null) {
      return undefined;
    }
    try {
      await reloadConfigIfChanged(current);
      // Only a fully-off profile skips tracking and lint: `protect_off`
      // stands down guardrails, not the per-edit evidence the gate reads.
      if (current.config.profile === "off") {
        return undefined;
      }
      const command = extractPiCommand(event.toolName, event.input);
      const shellTargets =
        command === undefined ? [] : extractPiShellTargets(event.toolName, command);
      const paths = [...new Set([...extractPiPaths(event.toolName, event.input), ...shellTargets])];
      if (paths.length === 0) {
        return undefined;
      }
      // Track first: a failed tool call may still have partially applied
      // its write, and the gate must see it. Only format/lint are skipped
      // on error.
      for (const filePath of paths) {
        current.tracker.add(filePath, current.directory);
      }
      if (event.isError) {
        return undefined;
      }
      if (current.config.precommit === "auto" && current.precommitAvailable === undefined) {
        current.precommitAvailable = await detectPreCommitAvailability(
          current.run,
          current.directory,
        );
      }
      const timeout = current.config.gate?.timeout;
      const reports: string[] = [];
      const lintOutcomes: LintOutcome[] = [];
      for (const filePath of paths) {
        if (inflight.has(filePath)) {
          continue;
        }
        inflight.add(filePath);
        try {
          await current.lintLimiter.run(async () => {
            // Format-then-lint: a formatter that rewrites must run before
            // the linter reads, so the linter never flags what the
            // formatter fixes. Skips stay at debug — only real outcomes
            // reach `reports` and the model context.
            if (current.config.on_edit.format === true) {
              const formatted = await formatFile(current.run, current.config, filePath, {
                cwd: current.directory,
                timeout,
              });
              if (formatted.skipped) {
                await safeLog(current, "debug", summarizeFormat(formatted), { filePath });
              } else {
                reports.push(summarizeFormat(formatted));
              }
              if (isFormatFailure(formatted)) {
                await safeLog(current, "error", summarizeFormat(formatted), {
                  filePath,
                  command: formatted.command?.join(" "),
                  stdout: formatted.result?.stdout,
                  stderr: formatted.result?.stderr,
                });
              }
            }
            if (current.config.on_edit.lint === true) {
              const linted = await lintFile(current.run, current.config, filePath, {
                cwd: current.directory,
                timeout,
                precommitAvailable: current.precommitAvailable,
              });
              if (linted.skipped) {
                await safeLog(current, "debug", summarizeLint(linted), { filePath });
              } else {
                reports.push(summarizeLint(linted));
                lintOutcomes.push(linted);
              }
              if (!linted.skipped) {
                await safeLog(
                  current,
                  isLintFailure(linted) ? "error" : "info",
                  summarizeLint(linted),
                  { filePath },
                );
              }
            }
          });
        } finally {
          inflight.delete(filePath);
        }
      }
      // Model-fault lint findings fail the tool call itself (`isError`
      // turns the result into a model-facing error): the agent fixes its
      // edit in the same turn instead of sailing on to be caught at the
      // gate. Advisory never blocks; format outcomes never block (the
      // formatter is fix-up, and its nonzero exits are ambiguous infra);
      // infra-looking lint outcomes stay accepted with the file tracked
      // for the gate. Unrelated result fields are preserved: `details`,
      // `usage`, and `structuredContent` ride along untouched.
      const faults = lintBlockLines(lintOutcomes);
      const carryStructured =
        event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {};
      if (faults.length > 0 && current.config.profile !== "advisory") {
        await safeLog(current, "error", `post-edit lint blocks ${paths.join(", ")}`, {
          faults: faults.length,
        });
        return {
          isError: true,
          content: [
            ...event.content,
            {
              type: "text",
              text: `[odf post-edit] your edit introduced lint findings; fix them and retry:\n${faults.join("\n")}`,
            },
          ],
          ...carryStructured,
        };
      }
      if (reports.length > 0) {
        return {
          content: [
            ...event.content,
            { type: "text", text: `[odf post-edit]\n${reports.join("\n")}` },
          ],
          ...carryStructured,
        };
      }
      return undefined;
    } catch (error) {
      await safeLog(
        current,
        "warn",
        `tool_result feedback error (fail-open): ${(error as Error)?.message ?? error}`,
      );
      return undefined;
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const current = hook;
    // Dormant before any successful session_start: never block settling
    // for a mount that never happened.
    if (current === null) {
      return undefined;
    }
    // Child and non-completed skips fire before any gate work — no
    // verdict, no steer, no stamp — and specifically before the config
    // reload below, so a child or a dead run can never mutate shared
    // hook state. Neither needs live config.
    // Review duty belongs to the top-level session: a dispatched child
    // never gates, never continues. Header parentage cannot tell a
    // reviewer child from a user fork, so only explicit role
    // propagation (set by the slice-6 dispatcher) opts out.
    if (isPiChildProcess()) {
      await safeLog(current, "debug", "settlement gate skipped: child session", {
        sessionID: sessionIdOf(ctx),
      });
      return undefined;
    }
    // Aborted and errored runs never gate: there is no completed work
    // to verify, and waking a new turn would resurrect a dead run.
    if (event.outcome !== "completed") {
      await safeLog(current, "debug", `settlement gate skipped: outcome ${event.outcome}`, {
        sessionID: sessionIdOf(ctx),
      });
      return undefined;
    }
    try {
      await reloadConfigIfChanged(current);
      // Fully off means no gate of any kind.
      if (current.config.profile === "off") {
        return undefined;
      }
      const sessionId = sessionIdOf(ctx);
      const verdict = await runCompletion(current, sessionId);
      const message = await actOnVerdict(current, verdict);
      // PASS and stand-down add no continuation: the run settles. The
      // snapshot re-arms so status reflects the current posture instead
      // of a stale dispatched one.
      if (message === null) {
        stampRuntimeStatus(current.directory, "settlement", "armed");
        return undefined;
      }
      // Blocked: preserve every proposed entry in order, append one
      // display-false gate entry, and request exactly one more provider
      // request. The adapter's own prior gate entry is filtered first so
      // repeated blocks stay idempotent whether or not the host carries
      // handler-added entries into the next settle. An unconditional
      // continuation would loop forever; existing block budgets and
      // no-progress stand-down bound it.
      // "idle" is the ContinuationState hook-fired value (same overload
      // as the DSH turn-stopping site), not an idle-hook claim.
      stampRuntimeStatus(current.directory, "settlement", "idle");
      return {
        entries: [
          ...event.entries.filter((entry) => entry.customType !== PI_COMPLETION_GATE_TYPE),
          {
            type: "custom_message",
            customType: PI_COMPLETION_GATE_TYPE,
            content: message,
            display: false,
          },
        ],
        continue: true,
      };
    } catch (error) {
      await safeLog(
        current,
        "warn",
        `agent_before_settle error (fail-open): ${(error as Error)?.message ?? error}`,
      );
      return undefined;
    }
  });
}
