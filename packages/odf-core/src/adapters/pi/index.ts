/**
 * Pi adapter (plan 29 slices 1–6: lifecycle, constitution, duties,
 * pre-flight, guardrails, post-edit feedback, settlement gate,
 * agent tools, human commands, specialist subprocess dispatch).
 *
 * One logic, three wirings: every verdict, reason string, and gate
 * evaluation comes from core. This module is only wiring: Pi event
 * registration, subprocess transport, and structured-prompt section
 * injection. It must not import OpenCode or DSH adapter code.
 *
 * Seams touched: events (`session_start`, `session_shutdown`,
 * `before_agent_start`, `tool_call`, `tool_result`,
 * `agent_before_settle`, agent tools (`registerTool`), human commands
 * (`registerCommand`), next-turn handoff (`sendMessage`), read-only
 * reviewer subprocess dispatch (`isPiChildProcess` /
 * `isPiChildSession` role evidence).
 *
 * Directory: `ctx.cwd` of the starting session. An empty `cwd` stays
 * dormant (fail closed): enforcing under an unknown project directory
 * is worse than standing down. The resolved directory is the config
 * source and the `cwd` for every subprocess.
 *
 * State is memory-only: Pi exposes no storage seam, so per-session
 * scopes live in a map pruned on `session_shutdown`; tracker, pass cache,
 * block, and no-progress stores are session-owned so stale async work
 * cannot mutate a replacement lifecycle (documented memory-only reset,
 * matching the plan's temporary-memory acceptance).
 *
 * Logging: Pi exposes no extension logger. In headless (print/RPC) mode
 * the adapter writes structured `[odf]` lines to stderr (never stdout, so
 * print-mode results stay clean). In interactive mode the TUI owns the
 * terminal, so the adapter never writes raw console output there (it would
 * paint over the input area): warn/error surface through `ctx.ui.notify`,
 * long-gate progress through footer `setStatus`, debug/info stay silent.
 */

import { existsSync, promises as fsPromises } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  getInitFlow,
  type ProducerInitCommandDeps,
  type ProducerInitFlow,
  runMissingInitFlowCommand,
} from "../../core/attribution.js";
import { createBlockStore, createStuckSnapshotStore } from "../../core/block-store.js";
import {
  type BaselineAction,
  changeProfile,
  type DfIgnoreArgs,
  dfIgnore,
  parseBaselineArgs,
  parseIgnoreArgs,
  parseIgnoreToolInput,
  runBaselineCommand,
  verifyGate,
} from "../../core/commands.js";
import { clearConfigCache, configMtimeMs, loadConfig } from "../../core/config.js";
import { FileEditDrain } from "../../core/edit-drain.js";
import { renderHelp, renderRuntimeStatus, renderStatus } from "../../core/format-status.js";
import { createChangedFileTracker } from "../../core/gate.js";
import {
  buildVerifiedObjective,
  checkGoalAvailability,
  isNativeGoalListed,
} from "../../core/goal.js";
import {
  artifactStateFirst,
  childArtifactDenial,
  createFailureMemo,
  createPassCache,
  isReviewArtifact,
  preflightBlockReason,
  preflightCheckNeeded,
} from "../../core/harness.js";
import { isAbortedSignal, runCommand } from "../../core/host.js";
import { runInitCommand, runInitScaffold, scaffoldReportLines } from "../../core/init.js";
import { TEMPLATES_DIR } from "../../core/installer.js";
import {
  createLintLimiter,
  formatFile,
  isFormatFailure,
  isLintFailure,
  isParallelLintEligible,
  type LintOutcome,
  lintBlockLines,
  lintFile,
  runPostEditBatch,
  summarizeFormat,
  summarizeLint,
} from "../../core/lint.js";
import { PREFLIGHT_RELS } from "../../core/paths.js";
import {
  decideFileGuard,
  decideShellGuard,
  type GuardResult,
  guardErrorDecision,
} from "../../core/protect.js";
import { isDocsOnlyScope, reviewerGateBrief } from "../../core/review.js";
import { renderDutyRoster } from "../../core/roster.js";
import { loadConstitution } from "../../core/rules.js";
import {
  actOnVerdict,
  ensurePrecommitProbed,
  forceReloadHookConfig,
  getActiveState,
  type HookState,
  reloadConfigIfChanged,
  runCompletion,
  safeLog,
  setActiveState,
  stampRuntimeStatus,
} from "../../core/run-hooks.js";
import { drainRuntimeStatusWrites, readRuntimeStatus } from "../../core/runtime-status.js";
import {
  canonicalReviewConfig,
  computeSpecialistSignature,
} from "../../core/specialist-signature.js";
import type { Profile, ResolvedConfig } from "../../core/types.js";
import {
  applyAllTemplateUpdates,
  checkTemplateUpdates,
  driftMentionLine,
  runUpdateCommand,
} from "../../core/update.js";
import { snapshotEnforceable } from "../../core/weakening.js";
import {
  buildPiSections,
  extractPiAssistantText,
  extractPiCommand,
  extractPiPaths,
  extractPiShellTargets,
  hasParentToolCall,
  isPiChildProcess,
  isPiChildSession,
  PI_CHILD_MARKER_FILE,
  PI_CHILD_SESSION_PREFIX,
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
  /** Model serving the current session, if the host reports one. */
  readonly model?: {
    readonly provider: string;
    readonly id: string;
  };
  readonly sessionManager: {
    getSessionId(): string;
    /** Session directory when the host tracks one; absent in some modes. */
    getSessionDir?: () => string | undefined;
  };
  readonly ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    /**
     * Footer/status-bar text (host ExtensionUIContext.setStatus).
     * Optional: older hosts predate it — always probe with typeof
     * before calling, and clear with undefined when the work ends.
     */
    setStatus?(key: string, text: string | undefined): void;
    /**
     * Working/loading message during streaming (host
     * ExtensionUIContext.setWorkingMessage). Same optional-probe rule.
     */
    setWorkingMessage?(message?: string): void;
  };
  /** Current abort signal, or undefined when the agent is not streaming. */
  readonly signal?: AbortSignal;
  /**
   * Command execution. Optional: Pi ≥1.7 exposes `exec` on the
   * ExtensionAPI (`pi`) object instead of the per-event context, so
   * callers must fall back (see `runOverExec`).
   */
  exec?(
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
  /**
   * Register an agent-invokable tool. Plain JSON Schema parameters (Pi
   * validates JSON Schema whatever built it); no TypeBox runtime import.
   * Registration is best-effort per tool: a host rejection is logged,
   * never thrown into the factory.
   */
  registerTool(tool: PiToolDefinition): void;
  /** Register a human slash command (`/name`). Handler text display goes
   * through `ctx.ui.notify` when a UI exists, `console.log` otherwise. */
  registerCommand(name: string, options: PiCommandOptions): void;
  /**
   * Send a custom message to the session without starting a turn.
   * The init/update handoff uses `{ deliverAs: "nextTurn" }`.
   */
  sendMessage(
    message: PiCustomMessage,
    options?: { deliverAs?: "steer" | "followUp" | "nextTurn"; triggerTurn?: boolean },
  ): void;
  /**
   * Execute a shell command. Pi ≥1.7 exposes `exec` here on the
   * ExtensionAPI rather than on the per-event context; older hosts put
   * it on the context. `runOverExec` consults both and falls back to
   * the core child_process transport when neither exists.
   */
  exec?(
    command: string,
    args: string[],
    options?: { cwd?: string; timeout?: number; signal?: AbortSignal },
  ): Promise<PiExecResult>;
  /**
   * Slash commands available in the current session. Lives on the API
   * object, not the event context — and it throws while extensions are
   * still loading, so callers probe per session/invocation, never at
   * factory load. Optional: older hosts predate the listing. A throwing
   * or absent listing reads as unavailable, never as an assumed
   * capability.
   */
  getCommands?(): Array<{ readonly name: string; readonly description?: string }>;
  /**
   * Send a user message to the agent (always triggers a turn). With
   * `expandPromptTemplates` the host dispatches extension commands, so
   * `/goal <text>` reaches the goal provider. Lives on the API object,
   * not the event context. Optional: older hosts predate user-message
   * dispatch.
   */
  sendUserMessage?(
    content: string,
    options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
  ): void;
}

/** Agent-invokable tool definition, mirroring the host's compiled shape
 * as a plain object (no host-internal import — same twin idiom as the
 * DSH adapter's `DshToolDefinition`). */
export interface PiToolDefinition {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  /** Plain JSON Schema (TypeBox schemas are JSON Schema and work unchanged). */
  readonly parameters: Record<string, unknown>;
  /** Read-only tools run concurrently; mutating tools run one at a time. */
  readonly executionMode?: "parallel" | "sequential";
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: PiExtensionContext,
  ): Promise<PiAgentToolResult>;
}

/** What an agent tool returns: model-facing text plus log details.
 * `details` is always present (the host requires it); `isError` is set
 * only where the plan explicitly wants a model-facing failure. */
export interface PiAgentToolResult {
  content: PiResultBlock[];
  details: unknown;
  isError?: boolean;
}

/** Human slash-command registration (host runs `handler`, returns void —
 * text display is a side channel, never a return value). */
export interface PiCommandOptions {
  readonly description: string;
  readonly handler: (args: string, ctx: PiCommandContext) => Promise<void> | void;
}

/** Command context: the extension context plus the run abort signal. */
export interface PiCommandContext extends PiExtensionContext {
  readonly signal?: AbortSignal;
}

/** Custom session message for the init/update next-turn handoff. */
export interface PiCustomMessage {
  customType: string;
  content: unknown;
  display?: boolean;
  details?: unknown;
}

/** Per-session injection scope: what this session already received. */
interface PiSessionScope {
  /** Section name → exact content last written for this session. */
  injected: Map<string, string>;
  /** Startup drift mention attempted (best-effort, once per session). */
  driftDone: boolean;
  /** Drift line computed on the first run, reused on later runs. */
  driftLine: string | null;
  /** A blocked settlement already continued this session (status wording). */
  settlementDispatched: boolean;
  /** Gate signature already reviewed by dispatched specialists, if any. */
  lastDispatchedSignature: string | null;
  /**
   * This session's own hook state: tracker, pass cache, ignores, and
   * host-bound log/run are per-session. Config, lint limiter, and block
   * stores stay shared with the factory through references.
   */
  state: HookState;
  /**
   * Session-owned abort controller (plan 33 WP-13.1): aborted on session
   * shutdown and when this scope is replaced. Shutdown/replacement win
   * over in-flight gate, lint, and reviewer processes through the
   * combined settlement/post-edit signal below. Existing generation
   * checks remain defense in depth behind it.
   */
  abort: AbortController;
}

function freshScope(state: HookState): PiSessionScope {
  return {
    injected: new Map(),
    driftDone: false,
    driftLine: null,
    settlementDispatched: false,
    lastDispatchedSignature: null,
    state,
    abort: new AbortController(),
  };
}

/** Pi-specific status tail: the contract as it actually stands on Pi. */
function piLimitationLines(goalAvailable: boolean): string[] {
  return [
    "Pi adapter limits (current):",
    "- settlement continuation, not idle re-prompt: red gates request one more provider request via agent_before_settle",
    "- read-only specialist subprocesses at review blocks (pattern-guardian, style-enforcer, code-reviewer); inline review is the fallback when they are unavailable",
    goalAvailable
      ? "- /df-goal: delegates to the Pi goal provider (/goal); checks-only is the intended mode — the provider supervisor is intentionally unused"
      : "- no /df-goal: Pi exposes no native goal/delegation contract",
    "- memory-only block and no-progress state: gate budgets reset when the process restarts",
  ];
}

/**
 * Status tail plus the supervisor notice when the provider enables its
 * own review: enabling it only adds an extra provider-side gate ODF does
 * not drive, so the notice is advisory (never a gate) and detection
 * failure stays silent.
 */
async function goalStatusTail(api: Pick<PiApi, "getCommands">, directory: string): Promise<string> {
  const lines = piLimitationLines(isGoalProviderListed(api));
  const warning = await readGoalSupervisorWarning(directory);
  return warning === null ? lines.join("\n") : `${lines.join("\n")}\n${warning.trim()}`;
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

/** Read-only reviewers dispatched at review-blocks, mirroring the DSH kinds. */
const SPECIALIST_KINDS = ["pattern-guardian", "style-enforcer", "code-reviewer"] as const;

type SpecialistKind = (typeof SPECIALIST_KINDS)[number];

/** Per-child wall-clock budget: a hung reviewer must never wedge the gate. */
const SPECIALIST_TIMEOUT_MS = 120_000;

/**
 * Grace past the per-child budget before the adapter-side watchdog
 * fires. The host timeout is the primary mechanism; this only bounds
 * the parent's wait if the host ignores `timeout`/`signal`.
 */
const SPECIALIST_TIMEOUT_GRACE_MS = 30_000;

/** Maximum folded characters per child; the tail names the truncation. */
const MAX_SPECIALIST_FINDING_CHARS = 2000;

/** Truncation marker, mirroring the lint-feedback shape. */
const SPECIALIST_TRUNCATED_SUFFIX = "… (truncated)";

/** Read-only tool allowlist for reviewer children: reads and search only. */
const SPECIALIST_TOOLS = "read,grep,find,ls";

/** Brief source roots, in override order (the bundled-package step lives in `loadSpecialistBrief`). */
const SPECIALIST_BRIEF_RELS = [".dev-framework/agents", ".opencode/agents"] as const;

/** Read-only investigation brief when no agent file is readable. */
const SPECIALIST_FALLBACK_BRIEF =
  "You are a read-only reviewer: investigate the changed files below, report findings " +
  "as text, and do not edit anything. Never write files, never run commands that " +
  "modify the tree, and never invoke dev_framework_* tools (they will refuse child sessions).";

/** Unavailable-provider hint for `/df-goal` on Pi (core default names OpenCode). */
export const PI_GOAL_UNAVAILABLE_HINT =
  "Install and enable a compatible Pi goal provider (verified with @timmyjl12/pi-goal), " +
  "or run the objective without verification where a goal provider exists.";

/** Dispatch prefix: the provider's text-driven `/goal` command. */
const PI_GOAL_DISPATCH_PREFIX = "/goal ";

/**
 * Best-effort supervisor warning from the goal provider's project config.
 * Returns the warning text when the provider supervisor (independent
 * review) is enabled — ODF delegates checks-only by design, so an enabled
 * supervisor only adds an extra provider-side review gate ODF does not
 * drive. Returns null for missing, unreadable, or foreign-schema content:
 * the warning is advisory, never a second gate. Pure for testability; file
 * IO stays with the caller.
 */
export function goalSupervisorWarning(configText: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(configText);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const record = parsed as { version?: unknown; enabled?: unknown };
  if (record.version !== 1 || record.enabled !== true) return null;
  return (
    " Note: the Pi goal provider has its supervisor (independent review) enabled. " +
    "ODF delegates checks-only by design and never uses the supervisor — leave it enabled " +
    "only if you intentionally want the provider's extra review gate on top (completion " +
    'then also requires the provider\'s reviewer model to be reachable, otherwise it hard-blocks with "independent review is missing").'
  );
}

/**
 * Capability probe: true when the goal provider's `/goal` command is
 * listed. The listing lives on the API object (it throws while extensions
 * are still loading, so probes run per session/invocation, never at
 * factory load). A throwing or absent listing reads as unavailable, never
 * as an assumed capability (same fail-closed idiom as the DSH adapter's
 * command-list probe).
 */
function isGoalProviderListed(api: Pick<PiApi, "getCommands">): boolean {
  try {
    if (typeof api.getCommands !== "function") return false;
    return isNativeGoalListed(api.getCommands());
  } catch {
    return false;
  }
}

/**
 * Best-effort read of the provider's project-local config for the
 * supervisor notice. Missing/unreadable files stay silent (no notice),
 * never an error: the notice is advisory, never a second gate.
 */
async function readGoalSupervisorWarning(directory: string): Promise<string | null> {
  try {
    const text = await fsPromises.readFile(
      join(directory, ".pi", "pi-goal", "config.json"),
      "utf8",
    );
    return goalSupervisorWarning(text);
  } catch {
    return null;
  }
}

/**
 * Resolve the `pi` invocation the way the host's own subagent example
 * does: a real script path reuses the current runtime, otherwise the
 * `pi` binary on PATH. Kept dependency-free (no registry lookup).
 */
function resolvePiInvocation(): { command: string; prefixArgs: string[] } {
  const entry = process.argv[1];
  if (
    typeof entry === "string" &&
    entry !== "" &&
    !entry.startsWith("/$bunfs/root/") &&
    !/^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(entry) &&
    existsSync(entry)
  ) {
    return { command: process.execPath, prefixArgs: [entry] };
  }
  return { command: "pi", prefixArgs: [] };
}

/** Load the specialist brief: neutral override, OpenCode home, bundled package, fallback. */
export async function loadSpecialistBrief(kind: string, directory: string): Promise<string> {
  for (const rel of SPECIALIST_BRIEF_RELS) {
    try {
      return await fsPromises.readFile(join(directory, rel, `${kind}.md`), "utf8");
    } catch {
      // Next brief source.
    }
  }
  try {
    return await fsPromises.readFile(
      join(TEMPLATES_DIR, ".opencode", "agents", `${kind}.md`),
      "utf8",
    );
  } catch {
    return SPECIALIST_FALLBACK_BRIEF;
  }
}

function capFinding(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_SPECIALIST_FINDING_CHARS) {
    return trimmed === "" ? "(no output)" : trimmed;
  }
  return `${trimmed.slice(0, MAX_SPECIALIST_FINDING_CHARS - SPECIALIST_TRUNCATED_SUFFIX.length)}${SPECIALIST_TRUNCATED_SUFFIX}`;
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
  /** `/df-goal` registers once, on the first session that lists a provider. */
  let goalCommandRegistered = false;

  // Final-content lint drain (plan 33 WP-02): one quiescence slot per
  // generated file key. Pi runs sibling tools concurrently, so two
  // interleaved `tool_result` handlers for one file coalesce here instead
  // of one skipping the only lint of the final bytes. The project
  // generation (bumped on every project replacement/teardown below)
  // keeps replaced projects from suppressing each other. Lives here,
  // never in core.
  const editDrain = new FileEditDrain<{ reports: string[]; lintOutcomes: LintOutcome[] }>({
    onEvent: (event) => {
      void safeLog(hook, "debug", "edit-drain", {
        trailing: event.trailing,
        keyKind: event.keyKind,
        outcome: event.outcome,
      });
    },
  });

  /** Project generation for drain keys: bumped on every replacement/teardown. */
  let projectGeneration = 0;

  /**
   * Owner's current settlement phase per session (plan 33 §16
   * `settlement-singleflight` observability): set on ownership acquire,
   * refreshed at each milestone, cleared with the ownership. Overlap
   * rejections read the live owner's phase so the counter names what the
   * rejected settlement was waiting on. Content-free (no paths, prompts,
   * or review text).
   */
  const settlementPhase = new Map<string, string>();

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

  /**
   * Adapter log: stderr in headless (print/RPC) mode; host UI in
   * interactive mode. The interactive TUI owns the terminal — a raw
   * stderr write paints over the input area until the host's next
   * redraw — so UI mode never touches console.*: warn/error surface
   * through `ui.notify`, debug/info stay silent (diagnostics remain
   * available in print mode and through status/tools, never the
   * terminal). Print mode keeps stderr as the diagnostic channel so
   * piped results on stdout stay clean.
   */
  function makeLog(ctx?: PiExtensionContext) {
    return async (
      level: "debug" | "info" | "warn" | "error",
      message: string,
      extra?: Record<string, unknown>,
    ): Promise<void> => {
      if (ctx?.hasUI === true) {
        if (level === "warn" || level === "error") {
          try {
            ctx.ui.notify(`[odf] ${message}`, level === "warn" ? "warning" : level);
          } catch {
            // Notification is best-effort; UI mode stays off the terminal.
          }
        }
        return;
      }
      const line = `[odf] ${level} ${message}${formatExtra(extra)}`;
      if (level === "error") {
        console.error(line);
      } else {
        console.warn(line);
      }
    };
  }

  /**
   * UI-safe progress for long gate work: footer status text while the
   * gate runs, cleared on every exit. Returns a no-op clear when there
   * is no UI or the host predates setStatus — callers always invoke the
   * clearer (finally), never branch on availability.
   */
  function showGateStatus(ctx: PiExtensionContext, text: string): () => void {
    const noop = () => {};
    if (ctx.hasUI !== true) {
      return noop;
    }
    const setStatus = ctx.ui.setStatus;
    if (typeof setStatus !== "function") {
      return noop;
    }
    try {
      setStatus.call(ctx.ui, "odf", text);
    } catch {
      return noop;
    }
    let cleared = false;
    return () => {
      if (cleared) {
        return;
      }
      cleared = true;
      try {
        setStatus.call(ctx.ui, "odf", undefined);
      } catch {
        // Status is best-effort; the gate verdict never depends on it.
      }
    };
  }

  /**
   * Resolve the host's command executor: the per-event context's exec
   * (older hosts) first, then the ExtensionAPI's exec (Pi ≥1.7 moved it
   * there), else undefined — callers fall back to the core
   * child_process transport so checks still really run.
   */
  function resolveExec(ctx: PiExtensionContext) {
    if (typeof ctx.exec === "function") {
      return ctx.exec.bind(ctx);
    }
    if (typeof pi.exec === "function") {
      return pi.exec.bind(pi);
    }
    return undefined;
  }

  /**
   * `RunCommand` over the resolved host executor (see `resolveExec`):
   * the `(string[], {cwd, timeout})` shape core expects. Pi's `killed`
   * covers timeout, abort, and output-cap truncation; it maps to
   * `timedOut` as the closest core signal (documented approximation —
   * the gate treats it as a retry, never as a pass).
   */
  function runOverExec(ctx: PiExtensionContext, dir: string, signal?: AbortSignal) {
    return async (
      command: string[],
      options: { cwd?: string; timeout?: number; signal?: AbortSignal } = {},
    ) => {
      const [head, ...rest] = command;
      if (head === undefined) {
        return { stdout: "", stderr: "empty command", exitCode: 127, timedOut: false };
      }
      // Pre-abort short-circuit (plan 33 review hardening): never spawn
      // into a dead turn — mirrors DSH runOverSubprocess and core
      // runCommand, which both return a cancelled result without spawning.
      if (isAbortedSignal(options.signal ?? signal)) {
        return { stdout: "", stderr: "aborted", exitCode: 0, timedOut: false, cancelled: true };
      }
      const exec = resolveExec(ctx);
      if (exec === undefined) {
        // Fallback path (plan 33 WP-13.2): the core runner honors the
        // same signal the host exec would have received.
        return runCommand(command, {
          cwd: options.cwd ?? dir,
          timeout: options.timeout ?? 60,
          signal: options.signal ?? signal,
        });
      }
      try {
        const result = await exec(head, rest, {
          cwd: options.cwd ?? dir,
          timeout: (options.timeout ?? 60) * 1000,
          signal: options.signal ?? signal,
        });
        return {
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.code,
          timedOut: result.killed,
          // No `signal` here, unlike DSH: the host reports `128 + signum`
          // in `code` and nothing more, and `128 + n` is indistinguishable
          // from a genuine exit 143. Naming a signal would be a guess; an
          // unnamed `failed (exit 143)` is the honest report on this path.
          // The core-runner fallback above does report the real signal.
        };
      } catch (error) {
        // A throwing host transport reads as 127 (command-not-found),
        // matching DSH's spawn-failure mapping and core's "unknown is
        // untrusted" convention. Deliberately no runCommand fallback
        // here: the host may have partially run the command, and a
        // retry would double-execute it.
        return {
          stdout: "",
          stderr: String((error as Error)?.message ?? error),
          exitCode: 127,
          timedOut: false,
        };
      }
    };
  }

  /** Build a session-owned HookState; shared resources are referenced, not copied. */
  function newSessionState(ctx: PiExtensionContext): HookState {
    const base = hook;
    if (base === null) {
      throw new Error("Pi session state requires a mounted project");
    }
    const blockCounts = new Map<string, number>();
    return {
      directory: base.directory,
      config: base.config,
      initialEnforceable: snapshotEnforceable(base.config),
      log: makeLog(ctx),
      run: runOverExec(ctx, base.directory),
      tracker: createChangedFileTracker(),
      sessionActivity: new Map(),
      noticeKeys: new Map<string, string>(),
      constitution: base.constitution,
      blockCounts,
      blocks: createBlockStore(undefined, blockCounts),
      stuckSnapshots: createStuckSnapshotStore(undefined),
      lintLimiter: base.lintLimiter,
      passCache: createPassCache(),
      failureMemo: createFailureMemo(),
      sessionIgnores: [],
      lastConfigCheck: 0,
      lastIdleHandled: new Map<string, number>(),
      inFlightGate: new Set<string>(),
    };
  }

  /** Refresh shared references from a captured factory config without touching session-owned fields. */
  function syncShared(state: HookState, base: HookState | null = hook): void {
    if (base === null || state === base) {
      return;
    }
    state.directory = base.directory;
    state.config = base.config;
    state.constitution = base.constitution;
    state.lintLimiter = base.lintLimiter;
    state.precommitAvailable = base.precommitAvailable;
    state.configMtime = base.configMtime;
    state.lastConfigCheck = base.lastConfigCheck;
    state.seams = base.seams;
  }

  /** Clear the status projection on teardown only when this factory owns it. */
  function clearActiveIfOwned(): void {
    const active = getActiveState();
    if (active === null) {
      return;
    }
    const owned =
      active === hook ||
      (unknownScope !== null && active === unknownScope.state) ||
      [...sessions.values()].some((scope) => scope.state === active);
    if (owned) {
      setActiveState(null);
    }
  }

  let unknownScope: PiSessionScope | null = null;

  /**
   * Abort every live session scope, then drop them (plan 33 WP-13.2):
   * project teardown invalidates all in-flight gate, lint, and reviewer
   * work. Listener-free: each scope owns exactly one controller, aborted
   * at most once per site (abort is idempotent; re-abort is a no-op).
   */
  function abortAllScopes(): void {
    for (const scope of sessions.values()) {
      scope.abort.abort();
    }
    sessions.clear();
    unknownScope?.abort.abort();
    unknownScope = null;
  }

  /** Whether a state still belongs to the mounted project generation. */
  function isLiveState(state: HookState, base: HookState): boolean {
    if (hook !== base) {
      return false;
    }
    if (state === base || unknownScope?.state === state) {
      return true;
    }
    return [...sessions.values()].some((scope) => scope.state === state);
  }

  function scopeFor(ctx: PiExtensionContext): PiSessionScope {
    const sessionId = sessionIdOf(ctx);
    if (sessionId === "unknown") {
      // A degraded identity gets one persistent fallback scope so its
      // tracker survives between calls. It never enters the session map,
      // so it cannot poison a known session's state.
      if (unknownScope === null) {
        unknownScope = freshScope(newSessionState(ctx));
      }
      return unknownScope;
    }
    let scope = sessions.get(sessionId);
    if (scope === undefined) {
      scope = freshScope(newSessionState(ctx));
      sessions.set(sessionId, scope);
    }
    return scope;
  }

  /** Resolve the live session state and mark it current for tool/status readers. */
  function stateFor(ctx: PiExtensionContext): HookState | null {
    if (hook === null) {
      return null;
    }
    const scope = scopeFor(ctx);
    syncShared(scope.state);
    // Host-bound capabilities belong to the live event, not the first
    // session start: rebind per call so abort signals and UI routing
    // follow the caller, never another session.
    scope.state.log = makeLog(ctx);
    scope.state.run = runOverExec(ctx, hook.directory, ctx.signal);
    setActiveState(scope.state);
    return scope.state;
  }

  pi.on("session_start", async (event, ctx) => {
    const rawCwd: unknown = ctx.cwd;
    const dir = typeof rawCwd === "string" && rawCwd !== "" ? rawCwd : "";
    if (dir === "") {
      // Fail closed: no project directory, no enforcement.
      await makeLog(ctx)("error", "session_start without a working directory — ODF gates disabled");
      clearActiveIfOwned();
      hook = null;
      directory = "";
      // A torn-down project must not share drain keys with the next mount
      // of the same directory: stale in-flight work keeps the old
      // generation, new arrivals drain independently.
      projectGeneration += 1;
      abortAllScopes();
      return;
    }
    const sessionId = sessionIdOf(ctx);
    // Every lifecycle generation reads the on-disk config before taking
    // its session-start baseline. The ordinary event path is mtime-throttled;
    // a new/resumed/forked session must not snapshot that stale cache.
    let config: ResolvedConfig;
    try {
      clearConfigCache();
      config = loadConfig(dir);
    } catch (error) {
      await makeLog(ctx)(
        "error",
        `loadConfig(${dir}) failed: ${(error as Error)?.message ?? error} — ODF gates disabled`,
      );
      clearActiveIfOwned();
      hook = null;
      directory = dir;
      projectGeneration += 1;
      abortAllScopes();
      return;
    }
    const startedAt = Date.now();
    const startedConfigMtime = configMtimeMs(dir);
    // A project replacement rebuilds shared resources from scratch: never
    // let an earlier in-memory PASS bless the current tree.
    if (hook === null || directory !== dir) {
      const log = makeLog(ctx);
      const blockCounts = new Map<string, number>();
      hook = {
        directory: dir,
        config,
        initialEnforceable: snapshotEnforceable(config),
        log,
        run: runOverExec(ctx, dir),
        tracker: createChangedFileTracker(),
        sessionActivity: new Map(),
        noticeKeys: new Map<string, string>(),
        constitution: null,
        blockCounts,
        blocks: createBlockStore(undefined, blockCounts),
        stuckSnapshots: createStuckSnapshotStore(undefined),
        lintLimiter: createLintLimiter(),
        passCache: createPassCache(),
        failureMemo: createFailureMemo(),
        sessionIgnores: [],
        configMtime: startedConfigMtime,
        configReloadGeneration: 1,
        lastConfigCheck: startedAt,
        lastIdleHandled: new Map<string, number>(),
        inFlightGate: new Set<string>(),
      };
      directory = dir;
      abortAllScopes();
      // New project, new drain generation: in-flight work for the replaced
      // project keeps its keys, and identical relative names in the new
      // project neither suppress old work nor inherit its feedback.
      projectGeneration += 1;
    } else {
      // Same project, new lifecycle generation: shared resources survive,
      // while the new session alone gets the fresh enforceable baseline.
      // Invalidate any older in-flight reload before this direct commit.
      hook.configReloadGeneration = (hook.configReloadGeneration ?? 0) + 1;
      hook.config = config;
      hook.initialEnforceable = snapshotEnforceable(config);
      hook.constitution = null;
      hook.configMtime = startedConfigMtime;
      hook.lastConfigCheck = startedAt;
    }
    // Every start reason (startup, reload, new, resume, fork) gets a
    // fresh session scope and state: a resumed or forked session
    // re-verifies from scratch, never reusing another session's PASS.
    const scope = freshScope(newSessionState(ctx));
    if (sessionId === "unknown") {
      // A degraded identity gets one persistent fallback scope: a second
      // unknown start replaces it, aborting the first one's work first.
      unknownScope?.abort.abort();
      unknownScope = scope;
    } else {
      // Replacement aborts the previous scope's in-flight work: a resumed
      // or forked session re-verifies from scratch (plan 33 WP-13.2).
      sessions.get(sessionId)?.abort.abort();
      sessions.set(sessionId, scope);
    }
    setActiveState(scope.state);
    // Runtime snapshot for status surfaces (fire-and-forget, never
    // throws): "armed" until a gate evaluation reports otherwise. Only
    // for live mounts — a failed config load stays snapshot-silent.
    // Reviewer children never stamp (plan 33 WP-09.4): a child mount in
    // another process stamping "armed" would replace the parent's newer
    // in-flight snapshot. Unknown identity keeps the current behavior —
    // only definitive identification suppresses.
    if (hook !== null && !(await resolvePiChild(ctx))) {
      stampRuntimeStatus(directory, "settlement", "armed", undefined, hook.config.update.exclude);
    }
    // Registration is event-driven, not load-time: the API listing
    // throws while extensions load, so the first session (or turn) that
    // lists the provider registers once (see maybeRegisterGoalCommand).
    // Disappearance is caught by the invoke-time re-probe, which fails
    // the invocation outright.
    await maybeRegisterGoalCommand();
    await safeLog(hook, "debug", `session started (${event.reason})`, { sessionID: sessionId });
  });

  pi.on("session_shutdown", async (event, ctx) => {
    const sessionId = sessionIdOf(ctx);
    const scope = sessionId === "unknown" ? unknownScope : sessions.get(sessionId);
    // Shutdown wins over in-flight work first: gate, lint, and reviewer
    // processes die through the scope signal before the scope is dropped
    // (plan 33 WP-13.2). The settlement and post-edit paths hold a linked
    // controller, so this abort propagates without touching live scopes.
    scope?.abort.abort();
    if (sessionId === "unknown") {
      unknownScope = null;
    } else {
      sessions.delete(sessionId);
    }
    // Factory-level phase tag for the `settlement-singleflight`
    // counter: the ownership `finally` clears it on every evaluated
    // path, but a shutdown landing mid-settlement would otherwise
    // orphan the entry and mislabel a later same-key overlap rejection.
    // Unconditional: the unknown-identity path can hold the "unknown"
    // key mid-settlement exactly like a known session.
    settlementPhase.delete(sessionId);
    // The active state is only a status projection. Clear it when this
    // exact session owns it; a sibling shutting down must not clear it.
    if (scope !== undefined && scope !== null && getActiveState() === scope.state) {
      setActiveState(null);
    }
    // Drain in-flight runtime snapshot writes for the shutting-down
    // session's directory: stamps are fire-and-forget, and a landing write
    // racing the caller's directory removal surfaces as ENOTEMPTY.
    if (scope?.state.directory !== undefined) {
      await drainRuntimeStatusWrites(scope.state.directory);
    }
    await safeLog(hook, "debug", `session ended (${event.reason})`, {
      sessionID: sessionId,
    });
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const base = hook;
    // Dormant before any successful session_start (broken config): never
    // let a missing mount break run assembly.
    if (base === null) {
      return undefined;
    }
    // Late-provider catch-up: a provider that was still loading at
    // session_start registers on its first listed turn. No-op once
    // registered, and a throwing probe simply defers to the next turn.
    await maybeRegisterGoalCommand();
    const sessionId = sessionIdOf(ctx);
    const registeredScope = scopeFor(ctx);
    const configGeneration = () => base.configReloadGeneration ?? 0;
    const isCurrentGeneration = (expectedConfig: number) =>
      isLiveState(registeredScope.state, base) && configGeneration() === expectedConfig;
    try {
      if (!isLiveState(registeredScope.state, base)) {
        return undefined;
      }
      await reloadConfigIfChanged(base);
      if (!isLiveState(registeredScope.state, base)) {
        return undefined;
      }
      const expectedConfig = configGeneration();
      // Constitution is project-shared, not session-owned. Load it on the
      // base state before syncing the session, otherwise each prompt would
      // copy null back from the base and re-read every rule file.
      if (base.constitution === null) {
        const loaded = await loadConstitution(base.config, base.directory);
        if (!isCurrentGeneration(expectedConfig)) {
          return undefined;
        }
        base.constitution = loaded.constitution;
        if (loaded.warning !== undefined) {
          await makeLog(ctx)("warn", loaded.warning);
        }
      }
      if (!isCurrentGeneration(expectedConfig)) {
        return undefined;
      }
      const current = stateFor(ctx);
      if (current === null || current !== registeredScope.state) {
        return undefined;
      }
      // No `off` early-return: an off profile yields an empty `desired`
      // below, so the removal path strips sections a previous profile
      // injected instead of leaving them stale. Degraded identity always
      // rewrites rather than risking a missing constitution.
      const scope =
        sessionId === "unknown" && unknownScope !== null
          ? { ...unknownScope, injected: new Map(), driftDone: false, driftLine: null }
          : registeredScope;
      let driftLine: string | null = scope.driftLine;
      if (!scope.driftDone) {
        scope.driftDone = true;
        try {
          // No skill-mirror root: Pi defines no `.dsh/skills`-style
          // mirror yet, so the drift line covers templates only.
          const detected = driftMentionLine(
            await checkTemplateUpdates(current.directory, undefined, current.config.update.exclude),
          );
          if (!isCurrentGeneration(expectedConfig)) {
            return undefined;
          }
          driftLine = detected;
          scope.driftLine = driftLine;
        } catch (error) {
          await safeLog(current, "debug", "startup drift check failed silently", {
            error: String(error),
          });
        }
      }
      if (!isCurrentGeneration(expectedConfig)) {
        return undefined;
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
      await makeLog(ctx)(
        "warn",
        `before_agent_start inject error (fail-open): ${(error as Error)?.message ?? error}`,
      );
      return undefined;
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    const base = hook;
    // Dormant before any successful session_start: allow, never break
    // tool execution for a mount that never happened.
    if (base === null) {
      return undefined;
    }
    try {
      await reloadConfigIfChanged(base);
      const current = stateFor(ctx);
      if (current === null) {
        return undefined;
      }
      // Fully off means no gates of any kind. `protect_off` only stands
      // down the *guardrails* — pre-flight below still fires under it,
      // mirroring the sibling adapters (bail on profile-off only).
      if (current.config.profile === "off") {
        return undefined;
      }
      const paths = extractPiPaths(event.toolName, event.input);
      const command = extractPiCommand(event.toolName, event.input);
      const shellTargets =
        command === undefined ? [] : extractPiShellTargets(event.toolName, command);
      // Children never write the parent's review artifact. Not a
      // guardrail — it fires under `protect_off` too — so it sits above
      // both pre-flight and the guard tiers, where the specific duty
      // message wins. A nested call (parentToolCallId set) is the only
      // in-process parentage Pi exposes; top-level sessions pass through:
      // the duty is theirs. Reviewer subprocesses carry an explicit role
      // instead (dispatched session id, opt-in env flag).
      {
        const candidates = command === undefined ? paths : [...paths, ...shellTargets];
        if (candidates.some((p) => isReviewArtifact(p, current.directory))) {
          // Nested calls carry parent evidence in-process; dispatched
          // reviewers are separate processes and use their explicit role.
          if (hasParentToolCall(event) || (await resolvePiChild(ctx))) {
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
      // non-file tools on the other adapters. Eligibility first: the
      // artifact is read only when at least one path needs the check
      // (plan 33 WP-06.1).
      if (
        paths.some((filePath) =>
          preflightCheckNeeded(current.config, event.toolName, filePath, current.directory),
        )
      ) {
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
        for (const target of shellTargets) {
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
      if (guardErrorDecision(base.config.profile) === "deny") {
        await makeLog(ctx)("error", message);
        return { block: true, reason: message };
      }
      await makeLog(ctx)("warn", message);
      return undefined;
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    const base = hook;
    // Dormant before any successful session_start: nothing tracked, no
    // feedback — never break result delivery for a mount that never
    // happened.
    if (base === null) {
      return undefined;
    }
    try {
      // Pure command/path extraction first (plan 33 WP-06.2): results
      // with no mutation paths return before config reload and session
      // setup. Path-bearing results keep reload-first behavior below,
      // and the off-profile check still runs against the reloaded
      // config, never a stale in-memory one. Extraction stays inside
      // the fail-open try so a throwing envelope degrades as before.
      const command = extractPiCommand(event.toolName, event.input);
      const shellTargets =
        command === undefined ? [] : extractPiShellTargets(event.toolName, command);
      const paths = [...new Set([...extractPiPaths(event.toolName, event.input), ...shellTargets])];
      if (paths.length === 0) {
        return undefined;
      }
      await reloadConfigIfChanged(base);
      const current = stateFor(ctx);
      if (current === null) {
        return undefined;
      }
      // Only a fully-off profile skips tracking and lint: `protect_off`
      // stands down guardrails, not the per-edit evidence the gate reads.
      if (current.config.profile === "off") {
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
      // Pre-commit capability single-flight (plan 33 WP-07): concurrent
      // results share one probe on the factory base, then lint separately.
      // The runner stays caller-supplied (rebound per event); only the
      // boolean result is retained on the shared generation. Skipped
      // entirely when linting is off.
      await ensurePrecommitProbed(base, current.run, current.directory);
      current.precommitAvailable = base.precommitAvailable;
      const timeout = current.config.gate?.timeout;
      const reports: string[] = [];
      const lintOutcomes: LintOutcome[] = [];
      // Post-edit lint dies with the event or the session (plan 33
      // WP-13.2): shutdown/replacement abort the formatter/linter through
      // the same host exec the gate uses. Listeners detach once the batch
      // settles, so completed results leave nothing on the scope.
      // Pipelines share the bounded post-edit scheduler (plan 33 WP-10;
      // see runPostEditBatch): the drain still coalesces same-file work
      // (WP-02); the generation separates replaced projects.
      const postEditScope = scopeFor(ctx);
      const postEditAbort = new AbortController();
      const firePostEdit = () => postEditAbort.abort();
      if (isAbortedSignal(ctx.signal) || isAbortedSignal(postEditScope.abort.signal)) {
        postEditAbort.abort();
      } else {
        ctx.signal?.addEventListener("abort", firePostEdit, { once: true });
        postEditScope.abort.signal.addEventListener("abort", firePostEdit, { once: true });
      }
      let perFile: Array<{ reports: string[]; lintOutcomes: LintOutcome[] }>;
      try {
        perFile = await runPostEditBatch(
          paths,
          (filePath) =>
            editDrain.run({
              filePath,
              generation: projectGeneration,
              directory: current.directory,
              work: () =>
                current.lintLimiter.run(async () => {
                  const cycleReports: string[] = [];
                  const cycleOutcomes: LintOutcome[] = [];
                  // Format-then-lint: a formatter that rewrites must run before
                  // the linter reads, so the linter never flags what the
                  // formatter fixes. Skips stay at debug — only real outcomes
                  // reach `reports` and the model context.
                  if (current.config.on_edit.format === true) {
                    const formatted = await formatFile(current.run, current.config, filePath, {
                      cwd: current.directory,
                      timeout,
                      signal: postEditAbort.signal,
                    });
                    // A host-exec kill on an aborted scope reads as a timeout
                    // failure; it is the abort, not evidence. A completed
                    // failure on an aborted scope still surfaces — it is
                    // real evidence, and the replaced-project drain pins
                    // that independence.
                    const formatKilledOnAbort =
                      postEditAbort.signal.aborted && formatted.result?.timedOut === true;
                    if (formatted.result?.cancelled === true || formatKilledOnAbort) {
                      // An aborted formatter proves nothing: no positive
                      // feedback, no fault — the gate re-verifies (WP-13.2).
                      await safeLog(current, "debug", `format cancelled for ${filePath}`, {
                        filePath,
                      });
                    } else if (formatted.skipped) {
                      await safeLog(current, "debug", summarizeFormat(formatted), { filePath });
                    } else {
                      cycleReports.push(summarizeFormat(formatted));
                    }
                    if (isFormatFailure(formatted) && !formatKilledOnAbort) {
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
                      signal: postEditAbort.signal,
                    });
                    // Same kill-vs-evidence split as the formatter above.
                    const lintKilledOnAbort =
                      postEditAbort.signal.aborted && linted.result?.timedOut === true;
                    if (linted.result?.cancelled === true || lintKilledOnAbort) {
                      // An aborted lint proves nothing: never the only lint
                      // evidence (the gate backstop still runs), never
                      // positive same-turn feedback (WP-13.2).
                      await safeLog(current, "debug", `lint cancelled for ${filePath}`, {
                        filePath,
                      });
                    } else if (linted.skipped) {
                      await safeLog(current, "debug", summarizeLint(linted), { filePath });
                    } else {
                      cycleReports.push(summarizeLint(linted));
                      cycleOutcomes.push(linted);
                    }
                    if (
                      !linted.skipped &&
                      linted.result?.cancelled !== true &&
                      !lintKilledOnAbort
                    ) {
                      await safeLog(
                        current,
                        isLintFailure(linted) ? "error" : "info",
                        summarizeLint(linted),
                        { filePath },
                      );
                    }
                  }
                  return { reports: cycleReports, lintOutcomes: cycleOutcomes };
                }),
              isLive: () => !postEditAbort.signal.aborted,
            }),
          {
            directory: current.directory,
            keyOf: (filePath) => editDrain.normalize(filePath, current.directory),
            isEligible: (filePath) =>
              isParallelLintEligible(current.config, filePath, {
                precommitAvailable: current.precommitAvailable,
              }),
          },
        );
      } finally {
        ctx.signal?.removeEventListener("abort", firePostEdit);
        postEditScope.abort.signal.removeEventListener("abort", firePostEdit);
      }
      for (const outcome of perFile) {
        reports.push(...outcome.reports);
        lintOutcomes.push(...outcome.lintOutcomes);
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
      await makeLog(ctx)(
        "warn",
        `tool_result feedback error (fail-open): ${(error as Error)?.message ?? error}`,
      );
      return undefined;
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const base = hook;
    // Read through a function: AbortSignal is live across awaits, so a
    // one-time TypeScript property narrowing must not hide a later abort.
    const isAborted = () => ctx.signal?.aborted === true;
    // Dormant before any successful session_start: never block settling
    // for a mount that never happened.
    if (base === null) {
      return undefined;
    }
    const sessionId = sessionIdOf(ctx);
    const scope = scopeFor(ctx);
    const isCurrentGeneration = () => isLiveState(scope.state, base);
    // Non-completed and aborted skips fire before child identification
    // and any gate work (plan 33 WP-06.4) — no verdict, no steer, no
    // stamp, and no marker access or parentage probe. Neither needs live
    // config. Completed runs still require full child identity resolution
    // below, so reviewer children can never gate or continue.
    // Aborted and errored runs never gate: there is no completed work
    // to verify, and waking a new turn would resurrect a dead run.
    if (event.outcome !== "completed") {
      await safeLog(base, "debug", `settlement gate skipped: outcome ${event.outcome}`, {
        sessionID: sessionIdOf(ctx),
      });
      return undefined;
    }
    if (isAborted()) {
      return undefined;
    }
    // Review duty belongs to the top-level session: a dispatched child
    // never gates, never continues. Header parentage cannot tell a
    // reviewer child from a user fork, so role is resolved explicitly
    // (env flag, dispatched session id, session-dir marker).
    if (await resolvePiChild(ctx)) {
      await safeLog(base, "debug", "settlement gate skipped: child session", {
        sessionID: sessionIdOf(ctx),
      });
      return undefined;
    }
    // Footer progress for the (possibly minutes-long) gate and specialist
    // run below; cleared on every exit path via the finally on this block.
    const clearGateStatus = showGateStatus(ctx, "odf: running completion gate");
    try {
      // Child identification itself awaited: a project/session replacement
      // during that read invalidates this settlement before config mutation.
      if (!isCurrentGeneration()) {
        return undefined;
      }
      await reloadConfigIfChanged(base);
      if (!isCurrentGeneration()) {
        return undefined;
      }
      const current = stateFor(ctx);
      if (current === null || current !== scope.state) {
        return undefined;
      }
      // Whole-settlement single-flight (plan 33 WP-03): one ODF
      // settlement policy pipeline per session, including the reviewer
      // phase. A second settlement arriving while the first is still
      // inspecting, handling its verdict, or awaiting reviewers observes
      // the ownership and exits without side effects — no second
      // inspection, no block-state advance, no second fan-out, and no
      // continuation lacking the first dispatch's findings. Released in
      // one `finally` covering every return and throw path, so a pass,
      // stand-down, abort, generation replacement, specialist failure, or
      // unexpected throw never wedges a later live settlement.
      if (current.inFlightGate.has(sessionId)) {
        await safeLog(current, "debug", "settlement-singleflight", {
          sessionID: sessionId,
          decision: "rejected",
          phase: settlementPhase.get(sessionId) ?? "unknown",
        });
        return undefined;
      }
      current.inFlightGate.add(sessionId);
      settlementPhase.set(sessionId, "evaluating");
      let phase = "evaluating";
      // One evaluation-owned abort signal (plan 33 WP-13.2): the stream
      // abort and the session-scope abort (shutdown/replacement) both
      // terminate this settlement's gate, lint, and reviewer processes.
      // Listeners detach in the ownership finally below, so a completed
      // evaluation leaves nothing on the long-lived scope controller.
      const combinedAbort = new AbortController();
      const fireCombined = () => combinedAbort.abort();
      if (isAborted() || isAbortedSignal(scope.abort.signal)) {
        combinedAbort.abort();
      } else {
        ctx.signal?.addEventListener("abort", fireCombined, { once: true });
        scope.abort.signal.addEventListener("abort", fireCombined, { once: true });
      }
      const unlinkCombined = () => {
        ctx.signal?.removeEventListener("abort", fireCombined);
        scope.abort.signal.removeEventListener("abort", fireCombined);
      };
      try {
        const verdict = await runCompletion(current, sessionId, combinedAbort.signal);
        // Cancellation is not a verdict on the tree (plan 33 WP-13.3):
        // no continuation, no stamp, no signature consumption — the next
        // live settlement re-evaluates from scratch. Shutdown and
        // replacement already invalidate the generation below; this
        // covers stub-level cancellation too.
        if (verdict.decision === "cancelled") {
          phase = "aborted";
          return undefined;
        }
        // Shutdown/restart/project replacement and abort all invalidate
        // the generation that started this evaluation. Never look
        // up-and-create a replacement scope after an await.
        if (isAborted() || !isCurrentGeneration()) {
          phase = "aborted";
          return undefined;
        }
        if (verdict.decision === "notice") {
          phase = "notice";
          settlementPhase.set(sessionId, phase);
          await actOnVerdict(current, verdict);
          if (isAborted() || !isCurrentGeneration()) {
            phase = "aborted";
          }
          return undefined;
        }
        if (verdict.decision !== "blocked") {
          phase = verdict.decision;
          settlementPhase.set(sessionId, phase);
          await actOnVerdict(current, verdict);
          if (isAborted() || !isCurrentGeneration()) {
            phase = "aborted";
            return undefined;
          }
          scope.settlementDispatched = false;
          // A pass/stand-down consumes the previous dispatch: a later
          // re-break re-verifies from scratch, including fresh specialists.
          // Delay the reset until after the logging await so an aborted
          // evaluation cannot consume reuse evidence it never delivered.
          scope.lastDispatchedSignature = null;
          stampRuntimeStatus(
            current.directory,
            "settlement",
            "armed",
            undefined,
            current.config.update.exclude,
          );
          return undefined;
        }
        phase = "verdict-handled";
        settlementPhase.set(sessionId, phase);
        const message = await actOnVerdict(current, verdict);
        if (isAborted() || !isCurrentGeneration()) {
          phase = isAborted() ? "aborted" : "stale";
          return undefined;
        }
        if (message === null) {
          // Unreachable armor: a blocked verdict always yields text, but
          // the contract types the message nullable, so degrade to a
          // re-armed settle instead of crashing into the host.
          phase = "degraded";
          scope.settlementDispatched = false;
          scope.lastDispatchedSignature = null;
          stampRuntimeStatus(
            current.directory,
            "settlement",
            "armed",
            undefined,
            current.config.update.exclude,
          );
          return undefined;
        }
        // Blocked: run the read-only specialists first (each may take up
        // to its timeout), then ask for exactly one more provider request
        // carrying both the gate work and the folded findings. The
        // adapter's own prior gate entry is filtered first so repeated
        // blocks stay idempotent whether or not the host carries
        // handler-added entries into the next settle. An unconditional
        // continuation would loop forever; existing block budgets,
        // no-progress stand-down, and per-signature dispatch dedup bound it.
        // "idle" is the ContinuationState hook-fired value (same overload
        // as the DSH turn-stopping site), not an idle-hook claim.
        const model = ctx.model;
        const modelRef =
          model !== undefined && model.provider !== "" && model.id !== ""
            ? `${model.provider}/${model.id}`
            : undefined;
        // Dispatch is defense-in-depth fallible: any unexpected throw
        // degrades to an inline-review note rather than swallowing the
        // red gate (the per-child paths already convert every known
        // failure into notes; this guards the unknown-unknowns).
        phase = "dispatching";
        settlementPhase.set(sessionId, phase);
        let findings: string[];
        const signatureBeforeDispatch = scope.lastDispatchedSignature;
        try {
          // One stable scope snapshot for dispatch, signature, and every
          // reviewer prompt below (plan 33 WP-12.2): the tracker may move
          // across the reviewer awaits.
          const scopeFiles = verdict.changedFiles;
          findings = await dispatchSpecialists({
            state: current,
            sessionId,
            reason: verdict.reason,
            changedFiles: scopeFiles,
            gateSummary: message,
            modelRef,
            directory: current.directory,
            signal: combinedAbort.signal,
            scope,
            exec: (command, args, signal) => {
              const hostExec = resolveExec(ctx);
              if (hostExec === undefined) {
                return runCommand([command, ...args], {
                  cwd: current.directory,
                  timeout: SPECIALIST_TIMEOUT_MS / 1000,
                  signal,
                }).then((result) => ({
                  stdout: result.stdout,
                  stderr: result.stderr,
                  code: result.exitCode,
                  killed: result.timedOut,
                }));
              }
              return hostExec(command, args, {
                cwd: current.directory,
                timeout: SPECIALIST_TIMEOUT_MS,
                signal,
              });
            },
          });
        } catch (error) {
          // A throw after children completed must not leave a reuse key for
          // findings this settlement did not deliver.
          scope.lastDispatchedSignature = signatureBeforeDispatch;
          await safeLog(
            current,
            "warn",
            `specialist dispatch failed (inline review applies): ${String(error)}`,
            {
              sessionID: sessionId,
            },
          );
          findings = [
            "- [dispatch] unavailable (dispatch failed): perform the pattern/style/correctness review inline and write the fresh review artifact.",
          ];
        }
        const body =
          findings.length > 0
            ? `${message}\n\nSpecialist review (read-only children — address each finding or rebut it with evidence, then write the fresh review artifact):\n${findings.join("\n")}`
            : message;
        // Specialists may take minutes; shutdown/restart or an abort during
        // their run wins over continuation and metadata writes.
        if (isAborted() || !isCurrentGeneration()) {
          // The dispatch may have earned a key before the abort landed.
          // Its findings are discarded here, so restore the prior key and
          // force the next live settlement to dispatch fresh reviewers.
          scope.lastDispatchedSignature = signatureBeforeDispatch;
          phase = "aborted";
          return undefined;
        }
        phase = "continued";
        scope.settlementDispatched = true;
        stampRuntimeStatus(
          current.directory,
          "settlement",
          "idle",
          undefined,
          current.config.update.exclude,
        );
        return {
          entries: [
            ...event.entries.filter((entry) => entry.customType !== PI_COMPLETION_GATE_TYPE),
            {
              type: "custom_message",
              customType: PI_COMPLETION_GATE_TYPE,
              content: body,
              display: false,
            },
          ],
          continue: true,
        };
      } finally {
        // Whole-settlement ownership ends here: every exit above (pass,
        // stand-down, abort, stale generation, degraded message,
        // continuation, dispatch throw, or unexpected throw) releases the
        // session before the outer fail-open handler runs. Listener
        // cleanup pairs with the combined abort above.
        unlinkCombined();
        current.inFlightGate.delete(sessionId);
        settlementPhase.delete(sessionId);
        await safeLog(current, "debug", "settlement-singleflight", {
          sessionID: sessionId,
          decision: "completed",
          phase,
        });
      }
    } catch (error) {
      await makeLog(ctx)(
        "warn",
        `agent_before_settle error (fail-open): ${(error as Error)?.message ?? error}`,
      );
      return undefined;
    } finally {
      clearGateStatus();
    }
  });

  // -------------------------------------------------------------------------
  // Slice 5: native Pi tools and human commands.
  // -------------------------------------------------------------------------

  /**
   * Resolve the live holder for a tool target directory from the calling
   * context, never the process-global active-state projection. Parallel
   * tools from two sessions may interleave at any await; only `ctx` is
   * stable evidence of the caller. Foreign directories stay config-only.
   */
  function resolveHolder(
    ctx: PiExtensionContext,
    targetDir: string,
  ): {
    hook: HookState | null;
    config: ResolvedConfig;
  } {
    if (hook !== null && hook.directory === targetDir) {
      const current = stateFor(ctx);
      if (current !== null) {
        return { hook: current, config: current.config };
      }
    }
    return { hook: null, config: loadConfig(targetDir) };
  }

  /**
   * Resolve a tool `directory` parameter against the calling session:
   * absent or empty means the caller's project; relative paths resolve
   * under it (never under the host process cwd); absolute paths pass
   * through for the foreign-dir config-only path.
   */
  function resolveTargetDir(ctx: PiExtensionContext, requested?: string): string {
    const raw = requested === undefined || requested === "" ? ctx.cwd : requested;
    return isAbsolute(raw) ? raw : join(ctx.cwd, raw);
  }

  /**
   * Text display that never feeds the model turn. Prefers `ui.notify`
   * when a UI exists and falls back to the print-mode path
   * (`console.log` for reports, `console.error` for errors) when there
   * is no UI. In UI mode a failed notify degrades to silence — the
   * terminal belongs to the TUI, so a stderr fallback would corrupt
   * the input area exactly like the raw logging this avoids.
   */
  async function showText(
    ctx: PiCommandContext,
    text: string,
    level: "info" | "error" = "info",
  ): Promise<void> {
    if (ctx.hasUI) {
      try {
        ctx.ui.notify(text, level);
      } catch {
        // Best-effort: notify failed, and UI mode stays off the terminal.
      }
      return;
    }
    if (level === "error") {
      console.error(text);
    } else {
      console.log(text);
    }
  }

  /** Current Pi-specific status: live state plus real limitations. */
  async function piStatusText(ctx: PiCommandContext): Promise<string> {
    const dir = ctx.cwd;
    const base = hook !== null && hook.directory === dir ? hook : null;
    if (base !== null) {
      await reloadConfigIfChanged(base);
    }
    const current = base === null ? null : stateFor(ctx);
    const config = current?.config ?? loadConfig(dir);
    const dispatched = current !== null ? scopeFor(ctx).settlementDispatched : false;
    const text = renderStatus(config, current, {
      formatOwner: "adapter",
      continuationLine: dispatched
        ? "Continuation (settlement): active — the last red gate requested one more provider request"
        : "Continuation (settlement): armed — agent_before_settle will request one continuation on a red gate",
    });
    return `${text}\n\n${await goalStatusTail(pi, dir)}`;
  }

  /**
   * Next-turn handoff for the init/update/producer commands: a display entry queued without
   * starting a turn (never a recursive model execution). Throws when
   * the host cannot queue, so core converts it into the precise
   * scaffolded-but-no-handoff error.
   */
  function deliverHandoff(
    kind:
      | "odf-init-brief"
      | "odf-update-report"
      | "odf-semgrep-brief"
      | "odf-tsc-brief"
      | "odf-eslint-brief"
      | "odf-manual-brief",
    text: string,
  ): void {
    pi.sendMessage({ customType: kind, content: text, display: true }, { deliverAs: "nextTurn" });
  }

  /**
   * Full child-identity resolution: env flag (manual/debug override),
   * then the dispatched session-id prefix, then the role-marker file
   * the dispatcher drops in each reviewer child's own session dir.
   * The marker is the only channel that survives process boundaries
   * (the exec transport has no env), so it is the load-bearing backup
   * when the host mangles the session id. Absent everything reads as
   * top-level: a degraded identity still gates rather than silently
   * standing down. Never throws.
   */
  async function resolvePiChild(ctx: PiExtensionContext): Promise<boolean> {
    try {
      if (isPiChildProcess()) {
        return true;
      }
    } catch {
      // Degraded env reads as top-level.
    }
    let sessionId = "";
    try {
      sessionId = sessionIdOf(ctx);
    } catch {
      return false;
    }
    if (sessionId !== "" && isPiChildSession(sessionId)) {
      return true;
    }
    try {
      const dir =
        typeof ctx.sessionManager?.getSessionDir === "function"
          ? ctx.sessionManager.getSessionDir()
          : undefined;
      if (typeof dir !== "string" || dir === "") {
        return false;
      }
      await fsPromises.access(join(dir, PI_CHILD_MARKER_FILE));
      return true;
    } catch {
      // Absent/unreadable marker reads as top-level.
      return false;
    }
  }

  /**
   * Child denial honoring the full identity resolution (env flag,
   * session-id prefix, session-dir marker file). Awaited by the tool
   * wrapper before any gate evaluation so a reviewer child can never
   * run a gate tool.
   */
  async function childToolDenial(tool: string, ctx: PiExtensionContext): Promise<string | null> {
    if (await resolvePiChild(ctx)) {
      return (
        `Child sessions may not invoke ${tool}: the review duty belongs ` +
        "to the top-level session — report findings back as text and let the " +
        "parent run the gate."
      );
    }
    return null;
  }

  /** Monotonic child-session stem (avoids reusing one directory twice). */
  let childCounter = 0;

  /** Degraded-identity dispatch generations: every unknown-session call differs. */
  let unknownDispatchCounter = 0;

  /**
   * Run one read-only reviewer as an isolated `pi` subprocess (JSON
   * mode, ephemeral session in a disposable dir, read/search tools
   * only) and return its folded finding line. Never throws: every
   * failure mode — missing model already excluded by the caller,
   * spawn error, timeout/abort, nonzero exit, unparseable output —
   * becomes a loud status line so the parent still continues instead
   * of wedging on a reviewer.
   */
  async function spawnSpecialist(input: {
    state: HookState;
    kind: SpecialistKind;
    brief: string;
    sessionId: string;
    changedFiles: string[];
    gateSummary: string;
    modelRef: string;
    directory: string;
    signal?: AbortSignal;
    exec: (
      command: string,
      args: string[],
      signal: AbortSignal | undefined,
    ) => Promise<PiExecResult>;
    invocation: { command: string; prefixArgs: string[] };
  }): Promise<{ line: string; ok: boolean }> {
    const { state, kind, brief, sessionId, changedFiles, gateSummary, modelRef, signal, exec } =
      input;
    const stamp = `${Date.now().toString(36)}-${process.pid.toString(36)}-${childCounter++}`;
    const childSessionId = `${PI_CHILD_SESSION_PREFIX}${kind}-${stamp}`;
    const childSessionDir = join(tmpdir(), `odf-pi-child-${stamp}`);
    // Disposable session dir (plan 33 WP-15): every settled path removes
    // it — success and settled failures alike. The killed path deliberately
    // skips cleanup: the adapter-side watchdog may have fired while the
    // host-owned child is still alive, and removing a live child's dir is
    // never worth the reclaimed temp space.
    const cleanupChildDir = async (): Promise<void> => {
      try {
        await fsPromises.rm(childSessionDir, { recursive: true, force: true });
      } catch {
        // Disposable by design; the OS temp cleaner reclaims strays.
      }
    };
    // Role marker for the child to recognize itself with (see
    // `resolvePiChild`): the session id is the primary channel, this
    // file the backup for hosts that mangle it. Best-effort — a
    // missing marker only loses the backup, never blocks the review.
    try {
      await fsPromises.mkdir(childSessionDir, { recursive: true });
      await fsPromises.writeFile(
        join(childSessionDir, PI_CHILD_MARKER_FILE),
        JSON.stringify({ version: 1, parentSession: sessionId, kind, depth: 1 }),
        "utf8",
      );
    } catch (error) {
      await safeLog(state, "warn", `specialist session dir unavailable: ${String(error)}`, {
        sessionID: sessionId,
        kind,
      });
    }
    const prompt =
      `${brief}\n\nYou are an ODF specialist reviewer child process ` +
      `(child session ${childSessionId}, parent session ${sessionId}). ` +
      "The parent owns the review artifact and the completion gate: report every finding " +
      "as plain text and close with a short summary, mark blocking findings [blocking], " +
      "fixes [should-fix], observations [note]. Do not edit anything, do not write files, " +
      "and do not invoke dev_framework_* tools (they refuse child sessions).\n\n" +
      `Changed files under review:\n${changedFiles.map((file) => `- ${file}`).join("\n")}\n\n` +
      `Gate summary for this block:\n${reviewerGateBrief(gateSummary)}`;
    const { command, prefixArgs } = input.invocation;
    const argv = [
      ...prefixArgs,
      "--mode",
      "json",
      "-p",
      "--session-dir",
      childSessionDir,
      "--session-id",
      childSessionId,
      "--model",
      modelRef,
      "--tools",
      SPECIALIST_TOOLS,
      `Task: ${prompt}`,
    ];
    let result: PiExecResult;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Adapter-side watchdog alongside the host timeout: if the host
      // ignores `timeout`/`signal`, the race still frees the settle
      // instead of parking it indefinitely. A leaked child keeps no
      // handle here — the host owns its process — so this only bounds
      // the parent's wait, and says so in the note.
      const watchdog: Promise<PiExecResult> = new Promise((resolve) => {
        timer = setTimeout(
          () =>
            resolve({
              stdout: "",
              stderr: "adapter watchdog: host did not enforce the per-child timeout",
              code: 124,
              killed: true,
            }),
          SPECIALIST_TIMEOUT_MS + SPECIALIST_TIMEOUT_GRACE_MS,
        );
      });
      result = await Promise.race([exec(command, argv, signal), watchdog]);
    } catch (error) {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      await safeLog(state, "warn", `specialist spawn failed (${kind}): ${String(error)}`, {
        sessionID: sessionId,
      });
      // No child started, but the session dir was already created.
      await cleanupChildDir();
      return {
        line: `- [${kind}] unavailable (spawn failed): perform this review inline.`,
        ok: false,
      };
    }
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (result.killed) {
      await safeLog(state, "warn", `specialist timed out or aborted (${kind})`, {
        sessionID: sessionId,
      });
      // Deliberately no cleanup (plan 33 review hardening): a kill proves
      // neither death nor whose arm won. The watchdog may have fired while
      // the host-owned child is still alive, and a host transport may
      // ignore the abort signal entirely — removing a live child's session
      // dir is never worth the reclaimed temp space. OS temp reclamation
      // is the backstop; the killed-keeps-dir test pins this choice.
      return {
        line: `- [${kind}] unavailable (timed out or aborted): perform this review inline.`,
        ok: false,
      };
    }
    if (result.code !== 0) {
      const detail = result.stderr.trim().slice(0, 200);
      await safeLog(state, "warn", `specialist exited nonzero (${kind}, code ${result.code})`, {
        sessionID: sessionId,
        stderr: detail,
      });
      await cleanupChildDir();
      return {
        line: `- [${kind}] unavailable (exit ${result.code}${detail !== "" ? `: ${detail}` : ""}): perform this review inline.`,
        ok: false,
      };
    }
    const findings = extractPiAssistantText(result.stdout);
    if (findings === null) {
      const excerpt = result.stdout.trim().slice(0, 200);
      await safeLog(state, "warn", `specialist produced no parseable findings (${kind})`, {
        sessionID: sessionId,
        stdout: excerpt,
      });
      await cleanupChildDir();
      return {
        line: `- [${kind}] finished with no parseable findings: perform this review inline.`,
        ok: false,
      };
    }
    const folded = `- [${kind}] ${capFinding(findings)}`;
    await cleanupChildDir();
    return { line: folded, ok: true };
  }

  /**
   * Dispatch every specialist kind for a blocked gate and fold their
   * closing text into continuation lines. Review-block scoped:
   * test-grounding stays a lead duty (it needs an execution-capable
   * context, not a read-only child). A content-aware gate signature
   * (plan 33 WP-04: reason, exact scope, file contents, generation,
   * review config, brief contents) is dispatched at most once per
   * session — a repeat block reuses the already delivered findings
   * instead of fanning out again. Same names with changed bytes, a
   * changed scope, edited briefs, or a changed review config dispatch
   * fresh; spawn failure, timeout, or unparseable output never consumes
   * the reuse key. An absent model returns a loud inline-review fallback.
   * A repeated signature returns no new findings because the earlier
   * findings were already delivered; unreadable content produces no
   * signature, so dispatch proceeds fresh without consuming a reuse key.
   * Unknown (`"unknown"`) sessions get a per-call generation, so their
   * dedup never hits: degraded identity dispatches every block rather
   * than risk skipping enforcement. Reviewer-child mounts do not stamp
   * the shared runtime snapshot, so they cannot overwrite the parent's
   * newer continuation state with their own initial "armed" state.
   */
  async function dispatchSpecialists(input: {
    state: HookState;
    sessionId: string;
    reason: string;
    changedFiles: string[];
    gateSummary: string;
    modelRef: string | undefined;
    directory: string;
    signal?: AbortSignal;
    scope: PiSessionScope;
    exec: (
      command: string,
      args: string[],
      signal: AbortSignal | undefined,
    ) => Promise<PiExecResult>;
  }): Promise<string[]> {
    const {
      state,
      sessionId,
      reason,
      changedFiles,
      gateSummary,
      modelRef,
      directory,
      signal,
      scope,
      exec,
    } = input;
    // Review blocks only (DSH parity): a red tree needs the lead to fix
    // code first, and the gate already reports gate failures — burning
    // three child runs for findings the gate states would waste model
    // budget. Pattern/style/correctness review earns its keep on a
    // green tree with an unmet review duty.
    if (reason !== "review") {
      await safeLog(
        state,
        "debug",
        "specialists only dispatch at review blocks (gate failures need code fixes first)",
        { sessionID: sessionId, reason },
      );
      return [];
    }
    if (modelRef === undefined) {
      await safeLog(state, "warn", "specialist dispatch skipped: no session model", {
        sessionID: sessionId,
      });
      return [
        "- [dispatch] specialists unavailable (no session model): perform the pattern/style/correctness review inline and write the fresh review artifact.",
      ];
    }
    // Briefs load once here (bounded: one small read per kind) and serve
    // both the content-aware signature below and the child prompts: the
    // same bytes identify the dispatch and instruct it, with no extra I/O.
    // Order follows dispatch order.
    const briefTexts = await Promise.all(
      SPECIALIST_KINDS.map((kind) => loadSpecialistBrief(kind, directory)),
    );
    // One `pi` invocation for the whole dispatch (plan 33 WP-12.3): the
    // runtime probe performs a filesystem check, so resolve it once, not
    // once per reviewer child.
    const invocation = resolvePiInvocation();
    const signature = await computeSpecialistSignature({
      reason,
      changedFiles,
      directory,
      // Degraded identity must never dedup: an unknown session gets a
      // fresh generation on every call, so its key can never repeat.
      generation:
        sessionId === "unknown"
          ? `unknown:${unknownDispatchCounter++}`
          : `${projectGeneration}:${sessionId}`,
      reviewConfig: canonicalReviewConfig(state.config),
      briefTexts,
    });
    if (signature !== null && scope.lastDispatchedSignature === signature) {
      await safeLog(
        state,
        "debug",
        "specialists already dispatched for this gate signature; not respawning",
        { sessionID: sessionId },
      );
      await safeLog(state, "debug", "specialist-dispatch", {
        sessionID: sessionId,
        decision: "reused",
        reason,
        superseded: false,
      });
      return [];
    }
    // Docs-only scopes (framework mirrors, prose, gitignore) skip the
    // battery: lint:md plus the fresh artifact is the entire cadence,
    // and spawning reviewers to re-read excluded mirror files burns
    // turns for no findings (DSH-parity).
    if (isDocsOnlyScope(changedFiles)) {
      await safeLog(state, "debug", "specialist dispatch skipped: docs-only scope", {
        sessionID: sessionId,
      });
      return [];
    }
    const superseded = scope.lastDispatchedSignature !== null;
    const results = await Promise.all(
      SPECIALIST_KINDS.map((kind, index) =>
        spawnSpecialist({
          state,
          kind,
          brief: briefTexts[index] ?? "",
          sessionId,
          changedFiles,
          gateSummary,
          modelRef,
          directory,
          signal,
          exec,
          invocation,
        }),
      ),
    );
    const lines = results.map((result) => result.line);
    const successful = results.every((result) => result.ok);
    if (signature !== null && successful && !isAbortedSignal(signal)) {
      // Only a genuinely successful dispatch consumes the reuse key:
      // spawn failure, timeout, or unparseable output must never pin a
      // permanent successful-dedup key, and unreadable content (a null
      // signature) never consults or records one. An aborted round records
      // nothing even when every child launched: its findings are discarded
      // downstream, so a pinned key would let the next identical block
      // reuse an empty round.
      scope.lastDispatchedSignature = signature;
    }
    await safeLog(state, "info", `specialist reviews collected (${lines.length} kinds)`, {
      sessionID: sessionId,
    });
    await safeLog(state, "debug", "specialist-dispatch", {
      sessionID: sessionId,
      decision: successful ? "launched" : "failure",
      reason,
      superseded,
    });
    return lines;
  }

  function textResult(text: string): PiAgentToolResult {
    return { content: [{ type: "text", text }], details: {} };
  }

  /**
   * Resolve the host context from a tool-call argument list by shape,
   * not position: the documented contract passes it last, but a host
   * that drops `onUpdate` (or otherwise shifts arity) must fail loud
   * instead of silently misrouting cwd/exec into another directory.
   */
  function resolveToolCtx(outer: unknown[]): PiExtensionContext {
    for (const candidate of outer) {
      // `cwd` is the shape anchor; `exec` is optional (Pi ≥1.7 moved it
      // to the ExtensionAPI), so it cannot be part of the match.
      if (
        typeof candidate === "object" &&
        candidate !== null &&
        typeof (candidate as PiExtensionContext).cwd === "string"
      ) {
        return candidate as PiExtensionContext;
      }
    }
    throw new Error(
      "Pi tool host arity mismatch: no ExtensionContext argument (with .cwd) found; refusing to run with a misrouted context.",
    );
  }

  /**
   * Register one agent-invokable tool, isolated: a host that rejects one
   * definition (shape drift, name clash) still gets the rest. The
   * wrapper resolves the context by shape and converts unexpected
   * throws into model-facing errors; the inner definition keeps the
   * documented five-argument contract.
   */
  function registerPiTool(def: PiToolDefinition): void {
    try {
      pi.registerTool({
        ...def,
        execute: async (...outer: unknown[]) => {
          const ctx = resolveToolCtx(outer);
          // Concrete tools resolve their holder from ctx after the child
          // check's await, so parallel sessions never route through the
          // global status projection.
          const toolCallId = typeof outer[0] === "string" ? outer[0] : "unknown-tool-call";
          const params = outer[1];
          const signal = outer[2] instanceof AbortSignal ? outer[2] : undefined;
          const denial = await childToolDenial(def.name, ctx);
          if (denial !== null) {
            await makeLog(ctx)("warn", denial, { tool: def.name });
            return { content: [{ type: "text", text: denial }], details: {} };
          }
          try {
            return await def.execute(toolCallId, params, signal, undefined, ctx);
          } catch (error) {
            return {
              content: [
                {
                  type: "text",
                  text: `${def.name} failed: ${(error as Error)?.message ?? error}`,
                },
              ],
              details: {},
              isError: true,
            };
          }
        },
      });
    } catch (error) {
      void makeLog()("warn", `agent tool ${def.name} rejected by host`, {
        error: String((error as Error)?.message ?? error),
      });
    }
  }

  /**
   * Force the shared reload path immediately: bypass both the mtime
   * throttle and the mtime equality gate, so a config this turn just
   * wrote is always re-read (coarse-mtime filesystems can otherwise
   * report the write in the same tick and skip the reload).
   */
  async function reloadNow(current: HookState): Promise<void> {
    const base = hook ?? current;
    base.lastConfigCheck = 0;
    base.configMtime = undefined;
    await reloadConfigIfChanged(base);
    // The awaited reload may overlap a project replacement or session
    // restart. Synchronize only from the captured base into a holder that
    // is still registered in that same generation.
    if (current !== base && isLiveState(current, base)) {
      syncShared(current, base);
    }
  }

  /** `/df-goal` registers once, on the first session or turn whose command
  listing carries the provider's `/goal`. Registration is event-driven,
  not load-time: the API listing throws while extensions load, and a
  slow-loading provider (compiled TS) can miss session_start. The
  per-turn re-probe costs nothing once registered (guard boolean) and a
  throwing probe simply defers. A provider that vanishes after
  registration is caught by the invoke-time re-probe, which fails the
  invocation outright — never a substitute, never silent. An enabled
  provider supervisor earns a notice: checks-only is the intended mode and
  the supervisor is intentionally unused.
 */
  let goalRegisterWarned = false;

  async function maybeRegisterGoalCommand(): Promise<void> {
    if (goalCommandRegistered || !isGoalProviderListed(pi)) return;
    try {
      registerGoalCommand();
      goalCommandRegistered = true;
      await safeLog(hook, "debug", "df-goal registered (goal provider listed)");
    } catch (error) {
      // Fail-safe either way, so repeat failures stay quiet after the
      // first warning (a deterministically-rejecting host would otherwise
      // warn on every turn forever).
      const level = goalRegisterWarned ? "debug" : "warn";
      goalRegisterWarned = true;
      await safeLog(hook, level, "could not register df-goal command", {
        error: String((error as Error)?.message ?? error),
      });
    }
  }

  // -- df-goal verified-goal command (registered by the helper above) ------
  //
  // Verified goal: registered once, on the first session or turn whose
  // command listing carries the provider's `/goal`. When the provider is
  // absent nothing registers, help omits the command, and no stub exists.
  // Availability/profile/meaningful-check rules plus the
  // verbatim verification wrap come from core; delegation is exactly one
  // user-message dispatch of the provider's text-driven `/goal` with
  // template expansion. A provider that vanishes after registration fails
  // the invocation outright — never a substitute, never silent. An
  // enabled provider supervisor earns a notice: checks-only is the
  // intended mode on every harness (OpenCode/DSH have no supervisor
  // either), so the supervisor is intentionally unused.
  function registerGoalCommand(): void {
    pi.registerCommand("df-goal", {
      description:
        "Start a verified goal: appends a dev_framework_verify contract to the objective and delegates to the Pi goal provider (/goal) exactly once. Requires the provider, a blocking profile, and at least one configured completion check.",
      handler: async (args, ctx) => {
        try {
          ctx.signal?.throwIfAborted();
          const base = hook !== null && hook.directory === ctx.cwd ? hook : null;
          if (base !== null) {
            await reloadConfigIfChanged(base);
          }
          const current = base === null ? null : stateFor(ctx);
          const config = current?.config ?? loadConfig(ctx.cwd);
          const availability = checkGoalAvailability(
            config,
            isGoalProviderListed(pi),
            PI_GOAL_UNAVAILABLE_HINT,
          );
          if (!availability.ok) {
            await showText(ctx, `df-goal failed: ${availability.error}`, "error");
            return;
          }
          const built = buildVerifiedObjective(args.trim());
          if (!built.ok) {
            await showText(ctx, `df-goal failed: ${built.error}`, "error");
            return;
          }
          if (typeof pi.sendUserMessage !== "function") {
            await showText(
              ctx,
              "df-goal failed: the host cannot dispatch user messages on this core, so " +
                "/df-goal cannot reach the goal provider. Run the objective through native " +
                "/goal directly.",
              "error",
            );
            return;
          }
          // Awaited: a promise-returning host would otherwise reject
          // unhandled after success text was already shown.
          await pi.sendUserMessage(`${PI_GOAL_DISPATCH_PREFIX}${built.text}`, {
            expandPromptTemplates: true,
          });
          const warning = await readGoalSupervisorWarning(ctx.cwd);
          await showText(
            ctx,
            `Verified goal delegated to /goal${built.alreadyWrapped ? " (objective already wrapped, reused verbatim)" : ""}.${warning ?? ""}`,
          );
        } catch (error) {
          await showText(ctx, `df-goal failed: ${(error as Error)?.message ?? error}`, "error");
        }
      },
    });
  }

  // -- df-status ------------------------------------------------------------
  pi.registerCommand("df-status", {
    description: "Show the opencode-dev-framework status for the current project.",
    handler: async (_args, ctx) => {
      try {
        ctx.signal?.throwIfAborted();
        await showText(ctx, await piStatusText(ctx));
      } catch (error) {
        await showText(ctx, `df-status failed: ${(error as Error)?.message ?? error}`, "error");
      }
    },
  });

  // -- df-runtime -----------------------------------------------------------
  pi.registerCommand("df-runtime", {
    description:
      "Show plugin version and live hook/gate runtime state (hook registration, continuation posture, template drift).",
    handler: async (_args, ctx) => {
      try {
        ctx.signal?.throwIfAborted();
        const current = hook !== null && hook.directory === ctx.cwd ? hook : null;
        if (current !== null) {
          await reloadConfigIfChanged(current);
        }
        await showText(ctx, renderRuntimeStatus(await readRuntimeStatus(ctx.cwd)));
      } catch (error) {
        await showText(ctx, `df-runtime failed: ${(error as Error)?.message ?? error}`, "error");
      }
    },
  });

  // -- df-help --------------------------------------------------------------
  pi.registerCommand("df-help", {
    description: "List the opencode-dev-framework commands.",
    handler: async (_args, ctx) => {
      try {
        ctx.signal?.throwIfAborted();
        const goalAvailable = isGoalProviderListed(pi);
        await showText(
          ctx,
          goalAvailable
            ? `${renderHelp({ includeGoal: true })}\nNote: /df-goal delegates to the Pi goal provider (/goal) checks-only (intended mode on every harness — OpenCode/DSH have no supervisor either); enabling the provider supervisor adds an extra review gate ODF does not drive — leave it disabled unless you want it, see the setup guide.`
            : `${renderHelp({ includeGoal: false })}\nNote: /df-goal is not available on Pi — Pi exposes no native goal/delegation contract.`,
        );
      } catch (error) {
        await showText(ctx, `df-help failed: ${(error as Error)?.message ?? error}`, "error");
      }
    },
  });

  // -- df-profile -----------------------------------------------------------
  pi.registerCommand("df-profile", {
    description: "Change the enforcement profile (off, advisory, standard, strict).",
    handler: async (args, ctx) => {
      try {
        ctx.signal?.throwIfAborted();
        const raw = args.trim().toLowerCase();
        const valid = ["off", "advisory", "standard", "strict"] as const;
        if (!(valid as readonly string[]).includes(raw)) {
          await showText(
            ctx,
            `Unknown profile "${args.trim()}". Use one of: ${valid.join(", ")}.`,
            "error",
          );
          return;
        }
        const text = await changeProfile(ctx.cwd, raw as Profile);
        const current = hook !== null && hook.directory === ctx.cwd ? hook : null;
        if (current !== null) {
          await reloadNow(current);
        }
        await showText(ctx, `${text} Change applied immediately.`);
      } catch (error) {
        await showText(ctx, `df-profile failed: ${(error as Error)?.message ?? error}`, "error");
      }
    },
  });

  // -- df-verify ------------------------------------------------------------
  pi.registerCommand("df-verify", {
    description:
      "Run the full completion gate on demand (typecheck, tests, lint, review state) and report PASS/FAIL. Side-effect-free: never retries, never steers.",
    handler: async (_args, ctx) => {
      try {
        ctx.signal?.throwIfAborted();
        const base = hook !== null && hook.directory === ctx.cwd ? hook : null;
        if (base !== null) {
          await reloadConfigIfChanged(base);
        }
        const current = base === null ? null : stateFor(ctx);
        const { holder, config } =
          current !== null
            ? { holder: current, config: current.config }
            : { holder: null as HookState | null, config: loadConfig(ctx.cwd) };
        const result = await verifyGate(
          // Fresh executor from the live call's context, not the
          // session-start binding: a tool context that newly offers
          // host exec should be honored immediately.
          runOverExec(ctx, ctx.cwd),
          ctx.cwd,
          config,
          holder?.tracker.getChangedFiles() ?? [],
          holder?.sessionIgnores ?? [],
          ctx.signal,
        );
        await showText(ctx, result.summary);
      } catch (error) {
        await showText(ctx, `df-verify failed: ${(error as Error)?.message ?? error}`, "error");
      }
    },
  });

  // -- df-baseline ----------------------------------------------------------
  // Same shared core as the TUI modal, DSH command, and `bin/df baseline`.
  pi.registerCommand("df-baseline", {
    description:
      "Show, write, or prune the accepted-failures baseline (print proposed entries; --write merges them into the baseline file; --prune removes stale entries).",
    handler: async (args, ctx) => {
      try {
        ctx.signal?.throwIfAborted();
        let action: BaselineAction;
        try {
          action = parseBaselineArgs(args);
        } catch (error) {
          await showText(ctx, (error as Error).message, "error");
          return;
        }
        const base = hook !== null && hook.directory === ctx.cwd ? hook : null;
        if (base !== null) {
          await reloadConfigIfChanged(base);
        }
        const result = await runBaselineCommand({
          directory: ctx.cwd,
          run: runOverExec(ctx, ctx.cwd),
          action,
          signal: ctx.signal,
        });
        await showText(ctx, result.text, result.isError ? "error" : "info");
      } catch (error) {
        await showText(ctx, `df-baseline failed: ${(error as Error)?.message ?? error}`, "error");
      }
    },
  });

  // -- df-ignore ------------------------------------------------------------
  pi.registerCommand("df-ignore", {
    description:
      "Add glob patterns to the completion-gate ignore hotlist (session-scoped; -s stores to gate.ignore, -l lists, -r removes).",
    handler: async (args, ctx) => {
      try {
        ctx.signal?.throwIfAborted();
        const base = hook !== null && hook.directory === ctx.cwd ? hook : null;
        if (base === null) {
          await showText(ctx, "df-ignore unavailable: no live session for this project.", "error");
          return;
        }
        await reloadConfigIfChanged(base);
        const current = stateFor(ctx);
        if (current === null) {
          await showText(ctx, "df-ignore unavailable: no live session for this project.", "error");
          return;
        }
        let parsed: DfIgnoreArgs;
        try {
          parsed = parseIgnoreArgs(args);
        } catch (error) {
          await showText(ctx, (error as Error).message, "error");
          return;
        }
        const result = await dfIgnore(ctx.cwd, current.sessionIgnores, current.config, parsed);
        if (parsed.store) {
          await reloadNow(current);
        }
        await showText(ctx, result.message);
      } catch (error) {
        await showText(ctx, `df-ignore failed: ${(error as Error)?.message ?? error}`, "error");
      }
    },
  });

  // -- df-init --------------------------------------------------------------
  pi.registerCommand("df-init", {
    description:
      "Set up opencode-dev-framework for the current project: scaffold templates, write the detected config, trial-run it, and hand the brief to the agent. Safe to re-run; reports status when already configured.",
    handler: async (_args, ctx) => {
      try {
        ctx.signal?.throwIfAborted();
        const current = hook !== null && hook.directory === ctx.cwd ? hook : null;
        if (current !== null) {
          await reloadConfigIfChanged(current);
        }
        const delivered = await runInitCommand({
          directory: ctx.cwd,
          run: runOverExec(ctx, ctx.cwd),
          delivery: undefined,
          checkAlive: () => ctx.signal?.throwIfAborted(),
          reload: async () => {
            const live = hook !== null && hook.directory === ctx.cwd ? hook : null;
            if (live !== null) {
              await reloadNow(live);
            }
          },
          deliver: async (text) => {
            deliverHandoff("odf-init-brief", text);
          },
          note: makeLog(ctx),
        });
        if (!delivered) {
          await showText(ctx, "df-init: project already configured and clean.");
        } else {
          await showText(ctx, "df-init: scaffold complete; setup brief handed to the session.");
        }
      } catch (error) {
        await showText(ctx, `df-init failed: ${(error as Error)?.message ?? error}`, "error");
      }
    },
  });

  // -- df-init-semgrep ------------------------------------------------------
  /**
   * Invoke-time flow lookup (plan 53): the companion owns the flows
   * and hosts may load plugins concurrently, so setup cannot know
   * whether a flow is present yet — but an invocation runs long
   * after every plugin has loaded, so this read is the capability
   * check. Logs once when absent; the caller then runs the core miss
   * refusal. `renderHelp` keeps its own presence read at render time,
   * so help still matches capability in steady state.
   */
  function lookupInitFlow(
    kind: "semgrep" | "tsc" | "eslint" | "manual",
  ): ProducerInitFlow | undefined {
    const flow = getInitFlow(kind);
    if (flow === undefined) {
      void safeLog(hook, "info", `df-init-${kind} unavailable: no ${kind} init flow is registered`);
    }
    return flow;
  }

  /**
   * Invoke-time miss branch (plan 53): deliver the core refusal
   * through the session handoff, then leave the same one-liner on
   * the terminal — mirroring the wired path (handoff + `showText`).
   */
  async function missInitFlow(
    commandCtx: PiCommandContext,
    commandName: string,
    kind: "semgrep" | "tsc" | "eslint" | "manual",
    initDeps: Omit<ProducerInitCommandDeps, "refresh">,
  ): Promise<void> {
    await runMissingInitFlowCommand(commandName, kind, initDeps);
    await showText(commandCtx, `${commandName}: no ${kind} init flow is registered.`);
  }

  /**
   * Shared init-command deps (plan 48 slice 2): the `df-init-*`
   * handlers differ only in the handoff brief kind, so the deps
   * literal lives here once instead of triplicated per command.
   */
  function baseInitDeps(
    ctx: PiExtensionContext,
    brief: "odf-semgrep-brief" | "odf-tsc-brief" | "odf-eslint-brief" | "odf-manual-brief",
  ): Omit<ProducerInitCommandDeps, "refresh"> {
    return {
      directory: ctx.cwd,
      run: runOverExec(ctx, ctx.cwd),
      delivery: undefined,
      signal: ctx.signal,
      checkAlive: () => ctx.signal?.throwIfAborted(),
      reload: async () => {
        const live = hook !== null && hook.directory === ctx.cwd ? hook : null;
        if (live !== null) {
          // Throwing reload (not reloadNow): the command's warning
          // path depends on the throw for broken configs.
          await forceReloadHookConfig(live);
        }
      },
      deliver: async (text) => {
        deliverHandoff(brief, text);
      },
      note: makeLog(ctx),
    };
  }

  // Unconditional registration (plan 53): the flow resolves at
  // invoke time (see `lookupInitFlow`), so load order is irrelevant.
  pi.registerCommand("df-init-semgrep", {
    description:
      "Wire a Semgrep findings producer into .dev-framework.yml: check preconditions, trial-run the producer, write the attribution block (active or inert), and hand the report to the agent. Safe to re-run; reports status when already wired. --refresh re-syncs a wired block (re-detect local rules, rewrite check/producer in place).",
    handler: async (args, ctx) => {
      try {
        ctx.signal?.throwIfAborted();
        const current = hook !== null && hook.directory === ctx.cwd ? hook : null;
        if (current !== null) {
          await reloadConfigIfChanged(current);
        }
        const initDeps: Omit<ProducerInitCommandDeps, "refresh"> = baseInitDeps(
          ctx,
          "odf-semgrep-brief",
        );
        const semgrepFlow = lookupInitFlow("semgrep");
        if (semgrepFlow === undefined) {
          await missInitFlow(ctx, "df-init-semgrep", "semgrep", initDeps);
          return;
        }
        const delivered = await semgrepFlow.runCommand({
          ...initDeps,
          refresh: semgrepFlow.parseArgs(args).refresh,
        });
        if (!delivered) {
          await showText(ctx, "df-init-semgrep: already wired or nothing to do.");
        } else {
          await showText(
            ctx,
            "df-init-semgrep: wiring complete; setup report handed to the session.",
          );
        }
      } catch (error) {
        await showText(
          ctx,
          `df-init-semgrep failed: ${(error as Error)?.message ?? error}`,
          "error",
        );
      }
    },
  });

  // -- df-init-tsc ----------------------------------------------------------
  // Unconditional registration (plan 53): the flow resolves at
  // invoke time (see `lookupInitFlow`), so load order is irrelevant.
  pi.registerCommand("df-init-tsc", {
    description:
      "Wire a tsc findings producer into .dev-framework.yml: check preconditions, trial-run the producer, write the attribution block (active or inert), and hand the report to the agent. Safe to re-run; reports status when already wired. --refresh re-syncs a wired block (re-detect tsconfig/prefix, rewrite check/producer in place).",
    handler: async (args, ctx) => {
      try {
        ctx.signal?.throwIfAborted();
        const current = hook !== null && hook.directory === ctx.cwd ? hook : null;
        if (current !== null) {
          await reloadConfigIfChanged(current);
        }
        const initDeps: Omit<ProducerInitCommandDeps, "refresh"> = baseInitDeps(
          ctx,
          "odf-tsc-brief",
        );
        const tscFlow = lookupInitFlow("tsc");
        if (tscFlow === undefined) {
          await missInitFlow(ctx, "df-init-tsc", "tsc", initDeps);
          return;
        }
        const delivered = await tscFlow.runCommand({
          ...initDeps,
          refresh: tscFlow.parseArgs(args).refresh,
        });
        if (!delivered) {
          await showText(ctx, "df-init-tsc: already wired or nothing to do.");
        } else {
          await showText(ctx, "df-init-tsc: wiring complete; setup report handed to the session.");
        }
      } catch (error) {
        await showText(ctx, `df-init-tsc failed: ${(error as Error)?.message ?? error}`, "error");
      }
    },
  });

  // -- df-init-eslint -------------------------------------------------------
  // Unconditional registration (plan 53): the flow resolves at
  // invoke time (see `lookupInitFlow`), so load order is irrelevant.
  pi.registerCommand("df-init-eslint", {
    description:
      "Wire an ESLint findings producer into .dev-framework.yml: check preconditions, trial-run the producer, write the attribution block (active or inert), and hand the report to the agent. Safe to re-run; reports status when already wired. --refresh re-syncs a wired block (re-detect config/prefix, rewrite check/producer in place).",
    handler: async (args, ctx) => {
      try {
        ctx.signal?.throwIfAborted();
        const current = hook !== null && hook.directory === ctx.cwd ? hook : null;
        if (current !== null) {
          await reloadConfigIfChanged(current);
        }
        const initDeps: Omit<ProducerInitCommandDeps, "refresh"> = baseInitDeps(
          ctx,
          "odf-eslint-brief",
        );
        const eslintFlow = lookupInitFlow("eslint");
        if (eslintFlow === undefined) {
          await missInitFlow(ctx, "df-init-eslint", "eslint", initDeps);
          return;
        }
        const delivered = await eslintFlow.runCommand({
          ...initDeps,
          refresh: eslintFlow.parseArgs(args).refresh,
        });
        if (!delivered) {
          await showText(ctx, "df-init-eslint: already wired or nothing to do.");
        } else {
          await showText(
            ctx,
            "df-init-eslint: wiring complete; setup report handed to the session.",
          );
        }
      } catch (error) {
        await showText(
          ctx,
          `df-init-eslint failed: ${(error as Error)?.message ?? error}`,
          "error",
        );
      }
    },
  });

  // -- df-init-manual -------------------------------------------------------
  // Unconditional registration (plan 53): the flow resolves at
  // invoke time (see `lookupInitFlow`), so load order is irrelevant.
  // Nothing is detected: the operator declares the
  // scope/check/producer/format quadruple in the invocation and the
  // flow trial-runs it.
  pi.registerCommand("df-init-manual", {
    description:
      'Wire a manually declared attribution entry into .dev-framework.yml: trial-run the declared producer through its declared translator, write the attribution block (active or inert), and hand the report to the agent. Declare with --check "..." --producer "..." --format <key> [--scope <dir>]. Safe to re-run; reports status when already wired. --refresh re-syncs from the re-declared quadruple.',
    handler: async (args, ctx) => {
      try {
        ctx.signal?.throwIfAborted();
        const current = hook !== null && hook.directory === ctx.cwd ? hook : null;
        if (current !== null) {
          await reloadConfigIfChanged(current);
        }
        const initDeps: Omit<ProducerInitCommandDeps, "refresh"> = baseInitDeps(
          ctx,
          "odf-manual-brief",
        );
        const manualFlow = lookupInitFlow("manual");
        if (manualFlow === undefined) {
          await missInitFlow(ctx, "df-init-manual", "manual", initDeps);
          return;
        }
        const parsed = manualFlow.parseArgs(args);
        const delivered = await manualFlow.runCommand({
          ...initDeps,
          refresh: parsed.refresh,
          manual: parsed.manual,
        });
        if (!delivered) {
          await showText(ctx, "df-init-manual: already wired or nothing to do.");
        } else {
          await showText(
            ctx,
            "df-init-manual: wiring complete; setup report handed to the session.",
          );
        }
      } catch (error) {
        await showText(
          ctx,
          `df-init-manual failed: ${(error as Error)?.message ?? error}`,
          "error",
        );
      }
    },
  });

  // -- df-update ------------------------------------------------------------
  pi.registerCommand("df-update", {
    description:
      "Apply all template drift between the deployed project files and the shipped set now; hands the report to the agent. Backs up overwritten files first; safe to re-run.",
    handler: async (_args, ctx) => {
      try {
        ctx.signal?.throwIfAborted();
        const current = hook !== null && hook.directory === ctx.cwd ? hook : null;
        if (current !== null) {
          await reloadConfigIfChanged(current);
        }
        const delivered = await runUpdateCommand({
          directory: ctx.cwd,
          delivery: undefined,
          exclude: current?.config.update.exclude ?? loadConfig(ctx.cwd).update.exclude,
          checkAlive: () => ctx.signal?.throwIfAborted(),
          deliver: async (text) => {
            deliverHandoff("odf-update-report", text);
          },
        });
        if (!delivered) {
          await showText(ctx, "df-update: templates current, nothing to do.");
        } else {
          await showText(ctx, "df-update: drift applied; report handed to the session.");
        }
      } catch (error) {
        await showText(ctx, `df-update failed: ${(error as Error)?.message ?? error}`, "error");
      }
    },
  });

  // -- agent tools (df-goal stays a human command: delegation dispatches
  // through the session, not through an agent tool) -----------------------

  registerPiTool({
    name: "dev_framework_verify",
    label: "Verify completion gate",
    description:
      "Run the full opencode-dev-framework completion contract now (typecheck, tests, changed-file lint, peer-review state) and return the summary. The first line is DEV_FRAMEWORK_VERDICT: PASS or FAIL, reporting the raw inspection outcome. Use for a mid-session gate check. Unlike the gate this never steers and never increments block counts — it only reports.",
    parameters: {
      type: "object",
      properties: {
        directory: {
          type: "string",
          description: "Project directory (defaults to current project)",
        },
      },
      additionalProperties: false,
    },
    executionMode: "parallel",
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
      const args = params as { directory?: string };
      const targetDir = resolveTargetDir(ctx, args.directory);
      let { hook: holder, config } = resolveHolder(ctx, targetDir);
      if (holder !== null) {
        await reloadNow(holder);
        config = holder.config;
      } else {
        clearConfigCache();
        config = loadConfig(targetDir);
      }
      const { summary } = await verifyGate(
        runOverExec(ctx, targetDir),
        targetDir,
        config,
        holder?.tracker.getChangedFiles() ?? [],
        holder?.sessionIgnores ?? [],
        signal,
      );
      return textResult(summary);
    },
  });

  registerPiTool({
    name: "dev_framework_set_profile",
    label: "Set enforcement profile",
    description:
      "Change the opencode-dev-framework profile (off, advisory, standard, strict) for the current project and apply it immediately.",
    parameters: {
      type: "object",
      properties: {
        profile: { type: "string", description: "New profile: off, advisory, standard, or strict" },
        directory: {
          type: "string",
          description: "Project directory (defaults to current project)",
        },
      },
      required: ["profile"],
      additionalProperties: false,
    },
    executionMode: "sequential",
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const args = params as { profile: string; directory?: string };
      const targetDir = resolveTargetDir(ctx, args.directory);
      const profile = args.profile.trim().toLowerCase();
      const valid = ["off", "advisory", "standard", "strict"] as const;
      if (!(valid as readonly string[]).includes(profile)) {
        return textResult(`Invalid profile "${args.profile}". Valid values: ${valid.join(", ")}.`);
      }
      const message = await changeProfile(targetDir, profile as Profile);
      const { hook: holder } = resolveHolder(ctx, targetDir);
      if (holder !== null) {
        await reloadNow(holder);
      }
      return textResult(`${message} Change applied immediately.`);
    },
  });

  registerPiTool({
    name: "dev_framework_ignore",
    label: "Manage gate ignore hotlist",
    description:
      "Add glob patterns to the completion-gate ignore hotlist (session-scoped; store:true persists to gate.ignore, list:true shows both sources, remove:[...] drops session patterns only, never stored config).",
    parameters: {
      type: "object",
      properties: {
        patterns: {
          type: "array",
          items: { type: "string" },
          description: "Glob patterns to ignore (e.g. ['scratch/**', '*.local'])",
        },
        store: {
          type: "boolean",
          description: "Persist to gate.ignore in the config file (default false: session only)",
        },
        list: {
          type: "boolean",
          description: "List session and stored patterns instead of changing anything",
        },
        remove: {
          type: "array",
          items: { type: "string" },
          description: "Session patterns to drop",
        },
        directory: {
          type: "string",
          description: "Project directory (defaults to current project)",
        },
      },
      additionalProperties: false,
    },
    executionMode: "sequential",
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const validated = parseIgnoreToolInput(params);
      if (!validated.ok) return textResult(validated.error);
      const { directory: requestedDirectory, ...parsed } = validated.args;
      const targetDir = resolveTargetDir(ctx, requestedDirectory);
      let { hook: holder, config } = resolveHolder(ctx, targetDir);
      if (holder !== null) {
        await reloadNow(holder);
        config = holder.config;
      } else {
        clearConfigCache();
        config = loadConfig(targetDir);
      }
      if (holder === null && parsed.patterns.length > 0 && !parsed.store) {
        return textResult(
          `No live session for ${targetDir}: session ignores have nowhere to live. ` +
            "Re-run with store:true to persist to gate.ignore instead.",
        );
      }
      const result = await dfIgnore(targetDir, holder?.sessionIgnores ?? [], config, parsed);
      if (parsed.store && holder !== null) {
        await reloadNow(holder);
      }
      let message = result.message;
      if (holder === null && result.added.length > 0) {
        message += ` (No live session for ${targetDir}: kept in config only.)`;
      }
      return textResult(message);
    },
  });

  registerPiTool({
    name: "dev_framework_status",
    label: "Show framework status",
    description:
      "Show the current opencode-dev-framework state for the project: active profile, guardrails, completion gate, on-edit behavior, tracked changed files, block counts, and Pi limitations.",
    parameters: {
      type: "object",
      properties: {
        directory: {
          type: "string",
          description: "Project directory (defaults to current project)",
        },
      },
      additionalProperties: false,
    },
    executionMode: "parallel",
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const args = params as { directory?: string };
      const targetDir = resolveTargetDir(ctx, args.directory);
      let { hook: holder, config } = resolveHolder(ctx, targetDir);
      if (holder !== null) {
        await reloadNow(holder);
        config = holder.config;
      } else {
        clearConfigCache();
        config = loadConfig(targetDir);
      }
      return textResult(
        `${renderStatus(config, holder, {
          formatOwner: "adapter",
          continuationLine:
            "Continuation (settlement): agent_before_settle requests one continuation on a red gate",
        })}\n\n${await goalStatusTail(pi, targetDir)}`,
      );
    },
  });

  registerPiTool({
    name: "dev_framework_init",
    label: "Scaffold project config",
    description:
      "Scaffold opencode-dev-framework project files into the target project (detected config, trial-run report). With wizard:true, appends a wizard brief for agent-led setup. Mirrors the /df-init command without a session handoff: the brief comes back as this tool result.",
    parameters: {
      type: "object",
      properties: {
        directory: {
          type: "string",
          description: "Target project directory (defaults to current project)",
        },
        overwrite: {
          type: "boolean",
          description: "Overwrite existing files that differ from templates",
        },
        wizard: {
          type: "boolean",
          description: "Append a wizard brief for agent-led handoff",
        },
      },
      additionalProperties: false,
    },
    executionMode: "sequential",
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const args = params as { directory?: string; overwrite?: boolean; wizard?: boolean };
      const targetDir = resolveTargetDir(ctx, args.directory);
      const scaffold = await runInitScaffold(targetDir, runOverExec(ctx, targetDir), {
        wizard: args.wizard,
        overwrite: args.overwrite,
      });
      return textResult(scaffoldReportLines(scaffold, targetDir).join("\n"));
    },
  });

  registerPiTool({
    name: "dev_framework_update",
    label: "Apply template updates",
    description:
      "Apply all opencode-dev-framework template drift now (the call is the consent — no approval rounds): back up overwritten files to .dev-framework/backup/ (single backup, replaced each run), refresh every drifted template, respect update.exclude, and report. Use when the setup may be stale; one call does the whole update.",
    parameters: {
      type: "object",
      properties: {
        directory: {
          type: "string",
          description: "Project directory (defaults to current project)",
        },
      },
      additionalProperties: false,
    },
    executionMode: "sequential",
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const args = params as { directory?: string };
      const targetDir = resolveTargetDir(ctx, args.directory);
      let { hook: holder, config } = resolveHolder(ctx, targetDir);
      if (holder !== null) {
        await reloadNow(holder);
        config = holder.config;
      } else {
        clearConfigCache();
        config = loadConfig(targetDir);
      }
      const { result, report } = await applyAllTemplateUpdates(
        targetDir,
        undefined,
        config.update.exclude,
      );
      for (const file of result.applied) {
        holder?.tracker.add(file, targetDir);
      }
      return textResult(report);
    },
  });

  registerPiTool({
    name: "dev_framework_runtime",
    label: "Show runtime snapshot",
    description:
      "Show the live framework runtime snapshot for the project (hook registration, gate continuation posture, template drift). Read-only; use to inspect gate state mid-session.",
    parameters: {
      type: "object",
      properties: {
        directory: {
          type: "string",
          description: "Project directory (defaults to current project)",
        },
      },
      additionalProperties: false,
    },
    executionMode: "parallel",
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const args = params as { directory?: string };
      const targetDir = resolveTargetDir(ctx, args.directory);
      const snapshot = await readRuntimeStatus(targetDir);
      return textResult(renderRuntimeStatus(snapshot));
    },
  });
}
