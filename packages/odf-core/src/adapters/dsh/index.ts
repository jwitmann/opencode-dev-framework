/**
 * DSH adapter (plan 25 slice 4, packaged promotion of the slice-3 dogfood).
 *
 * One logic, three wirings: every verdict, reason string, and gate evaluation
 * comes from core (`decideFileGuard`/`decideShellGuard`, `formatFile`/
 * `lintFile`, `runCompletion`/`actOnVerdict`). This module is only wiring:
 * Cordis event registration, `ctx.subprocess` transport, `ctx.logger`
 * logging, and `dsh-commands` slash registration.
 *
 * Seams touched: `commands` (slash registration at load) and `subprocess`
 * (lint/format/gate execution). Events (`ctx.on`) and `ctx.logger` are
 * ambient on the verified DSH build (`0.3.0-rc.2`,
 * `deepseek-harness@3c8592f541`) and need no declaration —
 * re-probe `inject` if a future host tightens seams.
 *
 * Directory: `ODF_WORKDIR` env override, else `process.cwd()`. No throw on
 * unset env (safe default); the resolved directory is the config source and
 * the `cwd` for every subprocess.
 */

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  getInitFlow,
  type ProducerInitCommandDeps,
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
  sessionVerifyCache,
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
  type CompletionVerdict,
  childArtifactDenial,
  createFailureMemo,
  createPassCache,
  isReviewArtifact,
  preflightBlockReason,
  preflightCheckNeeded,
} from "../../core/harness.js";
import { isAbortedSignal } from "../../core/host.js";
import { runInitCommand, runInitScaffold, scaffoldReportLines } from "../../core/init.js";
import { DSH_SKILL_ROOTS } from "../../core/installer.js";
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
import type { LogFn } from "../../core/logger.js";
import { PREFLIGHT_RELS } from "../../core/paths.js";
import {
  decideFileGuard,
  decideShellGuard,
  extractRedirectTargets,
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
  getFallbackLog,
  type HookState,
  reloadConfigIfChanged,
  runCompletion,
  safeLog,
  setActiveState,
  setFallbackLog,
  stampRuntimeStatus,
} from "../../core/run-hooks.js";
import { drainRuntimeStatusWrites, readRuntimeStatus } from "../../core/runtime-status.js";
import {
  canonicalReviewConfig,
  computeSpecialistSignature,
} from "../../core/specialist-signature.js";
import type { Profile, ResolvedConfig } from "../../core/types.js";
import { checkTemplateUpdates, driftMentionLine, runUpdateCommand } from "../../core/update.js";
import { snapshotEnforceable } from "../../core/weakening.js";
import {
  type DshExec,
  type DshSessionHeader,
  extractDshCommand,
  extractDshPaths,
} from "./extract.js";

export const name = "opencode-dev-framework-dsh";

/** Seams this adapter touches: slash registration + subprocess transport.
 * `tools`, `goals`, `approval`, `subagents`, `agentPresets`, and
 * `systemPrompt` are declared on the `odf-gates` entry by the `df
 * install-dsh` managed block; every read stays guarded so a stale profile
 * whose patch predates a seam degrades to the documented fallback instead
 * of failing the mount. `sessionQuery` is intentionally undeclared and read
 * only through the never-throwing `ctx.get`, so no bundle inject change is
 * ever needed for it. */
export const inject = ["commands", "subprocess"] as const;

/** Cap on collected subprocess output per stream (bytes). */
const COLLECT_MAX_BYTES = 1024 * 1024;

/** System-prompt section carrying the framework constitution + duty roster.
 * Hidden from the transcript (model-only), mirroring the OpenCode
 * context-hook injection — display-wise the user never scrolls past it. */
const ODF_CONSTITUTION_SECTION = "odf-constitution";

/**
 * Placement between `PLAN_POLICY` (500) and `TEAM_POLICY` (600) in the
 * host's central order: framework rules after plan policy, before team
 * policy. Literal (no central name exists for ODF); only relative order
 * matters, and equal orders fall back to code-unit name order.
 */
const ODF_CONSTITUTION_ORDER = 550;

/**
 * Framework identity: the producer-owned `source.kind` for messages DSH
 * renders as context (collapsed in Chat, hidden in dsh-tui chat) rather
 * than as human prompts, and the name on structured denial info.
 */
const ODF_PLUGIN_ID = "opencode-dev-framework";

/** Host bound on a `notice` source summary (collapsed-row account). */
const NOTICE_SUMMARY_MAX_CHARS = 120;

/**
 * Formatter attribution for DSH status surfaces: the adapter (not host
 * core) runs format-then-lint in post-execute. One site (the `df-status`
 * command) passes `formatOwner: "adapter"`; the agent-tool status path
 * renders through the same handler shape.
 */
const DSH_FORMAT_OWNER = "adapter" as const;

/** Grace period before a subprocess abort escalates (ms). */
const SUBPROCESS_GRACE_MS = 2000;

// ---------------------------------------------------------------------------
// Minimal structural DSH types (no DSH imports — core stays host-agnostic and
// this adapter stays dependency-free). Shapes verified against
// `deepseek-harness@3c8592f541` (`0.3.0-rc.2`) contracts
// (`PreToolDecision`/`PostToolDecision`, `Agent` live face,
// `dsh-commands` registration).
// ---------------------------------------------------------------------------

export interface DshCollectedStream {
  readFrom(offset: number): { text: string };
}

export interface DshSubprocessHandle {
  readonly done: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>;
  readonly collected: {
    readonly stdout?: DshCollectedStream;
    readonly stderr?: DshCollectedStream;
  };
}

export interface DshSubprocess {
  spawn(spec: {
    argv: string[];
    cwd?: string;
    stdio: {
      stdin: "ignore";
      stdout: { maxBytes: number; spill: { maxBytes: number } };
      stderr: { maxBytes: number; spill: { maxBytes: number } };
    };
    graceMs: number;
    signal?: AbortSignal;
  }): DshSubprocessHandle;
}

export interface DshLogger {
  info(message: string, extra?: Record<string, unknown>): void;
  warn(message: string, extra?: Record<string, unknown>): void;
  error(message: string, extra?: Record<string, unknown>): void;
  debug(message: string, extra?: Record<string, unknown>): void;
}

export interface DshUserMessage {
  role: "user";
  content: Array<{ type: "text"; text: string }>;
  source: {
    kind: string;
    /** Host context presentation form (e.g. `notice`, which carries a `summary`). */
    form?: string;
    summary?: string;
  };
  /**
   * Host session-event id. The host commits these messages as
   * user/message session events and its resume validator requires a
   * non-empty `data.id` on every message event — an id-less message
   * poisons the log for the next resume. Always stamped by
   * `dshUserMessage()`; optional here so hand-built messages still
   * compile, but never omit it on the wire.
   */
  id?: string;
}

export interface DshAgent {
  readonly id?: unknown;
  readonly session?: {
    readonly header?: DshSessionHeader & {
      readonly id?: unknown;
    };
  };
  steer?(message: DshUserMessage): void;
  followup?(message: DshUserMessage): void;
}

/** Structured error identity for denials, mirroring the host `ToolErrorInfo`. */
export interface DshToolErrorInfo {
  name: string;
  code: string;
  reason?: string;
}

/** Stable identity stamped on every ODF denial so host diagnostics can attribute it. */
function odfInfo(
  code: "guard-deny" | "guard-error" | "preflight-deny" | "lint-block" | "child-artifact-deny",
): DshToolErrorInfo {
  return { name: ODF_PLUGIN_ID, code };
}

export type DshPreDecision =
  | { kind: "allow" }
  | { kind: "deny"; reason: string; info?: DshToolErrorInfo }
  | { kind: "cancel" }
  | { kind: "ask"; reason?: string };

export type DshPostDecision =
  | {
      kind: "accept";
      content?: DshContentBlock[];
      value?: unknown;
      additionalContexts?: DshUserMessage[];
    }
  | {
      kind: "block";
      feedback: Array<{ type: "text"; text: string }>;
      info?: DshToolErrorInfo;
      additionalContexts?: DshUserMessage[];
    };

/** `agent/pre-step` decision: reject the step or let edited messages enter. */
export type DshPreStepDecision = { kind: "reject" } | { kind: "enter"; messages: DshUserMessage[] };

/** Minimal structural face of the host agent-preset registry (plan 26). */
export interface DshAgentPresets {
  register(definition: {
    id: string;
    name?: string;
    description?: string;
    plugins: Array<{ id?: string; name: string; config?: unknown }>;
  }): Promise<unknown>;
}

/** Minimal structural face of the host subagent service (plan 26). */
export interface DshSubagents {
  getProvider(name: string):
    | {
        name: string;
        /**
         * Start-request capabilities the provider honors. Read once per
         * dispatch (plan 27): the host rejects a request needing an
         * unsupported capability, so the adapter only sends what the
         * provider for this start supports. Absent on older hosts —
         * absence degrades to the capability-less (text-only) path.
         */
        capabilities?: {
          agentOptions?: boolean;
          agentPreset?: boolean;
          outputSchema?: boolean;
          depthLimit?: boolean;
        };
      }
    | undefined;
  resolveMaxDepth(value: unknown): unknown;
  startActivation(request: {
    provider: string;
    label: string;
    name?: string;
    prompt: Array<{ type: "text"; text: string }>;
    parent: unknown;
    agentPreset?: string;
    /**
     * Structured-findings schema (plan 27): object-rooted, within the
     * host's enforced subset. Sent only after a positive capability
     * probe — the host rejects the start otherwise.
     */
    outputSchema?: unknown;
    maxDepth?: unknown;
    signal?: AbortSignal;
    delivery: "caller";
  }): Promise<{
    name: string;
    childId?: string;
    result?: Promise<DshSpecialistResult>;
    dispose?: () => Promise<void> | void;
  }>;
}

/** Terminal result of one caller-delivered specialist child (`dsh-subagent`). */
export interface DshSpecialistResult {
  output: Array<{ type?: unknown; text?: unknown }>;
  stopReason: string;
}

/** Host system-prompt service (`ctx.systemPrompt`), used only for the hidden
 * constitution section. Structural twin of the host's `SystemPrompt` registry:
 * `section()` registers one ordered section and returns its disposer;
 * `getSectionOrder()` resolves a centrally allocated placement when present. */
export interface DshSystemPrompt {
  section(definition: {
    name: string;
    order: number;
    text: string | (() => string);
    interpolate?: boolean;
    replacement?: string;
    retirement?: string;
  }): () => void;
}

/** What a DSH command handler receives: the invoking agent, raw input, abort. */
export interface DshCommandInvocation {
  readonly agent: DshAgent;
  readonly rawInput: string;
  readonly signal?: AbortSignal;
}

/** What a DSH command handler returns: text rendered by the dispatching UI. */
export type DshCommandResult = { kind: "success"; text?: string } | { kind: "error"; text: string };

/** Host goal service (`ctx.goals`), used only by `df-goal`. */
export interface DshGoals {
  create(agent: DshAgent, request: { objective: string }): unknown;
}

export interface DshCommands {
  register(def: {
    name: string;
    description: string;
    input?: { hint?: string };
    handler: (invocation: DshCommandInvocation) => DshCommandResult | Promise<DshCommandResult>;
  }): void;
  /** Optional: present on hosts that expose the command list (used to probe for native `/goal`). */
  list?: (
    agent: DshAgent,
  ) => ReadonlyArray<{ name: string }> | Promise<ReadonlyArray<{ name: string }>>;
}

export interface DshContentBlock {
  type: string;
  [key: string]: unknown;
}

export interface DshToolResult {
  readonly isError: boolean;
  readonly content?: readonly DshContentBlock[];
}

/** Host tool service (`ctx.tools`), used only for agent-invokable tools. */
export interface DshTools {
  register(definition: DshToolDefinition): void;
}

/**
 * Minimal tool definition twin: the plain-object shape the host's
 * `ctx.tools.register` consumes. Deliberately NOT imported from the
 * host's `@deepseek-ai/dsh-tools` package — that package is workspace
 * internal (not published), and this plugin keeps zero runtime
 * dependencies. The shape mirrors `defineTool` output: JSON-Schema
 * parameters, a canonical string value schema with a text renderer,
 * and an async execute returning the canonical value.
 */
export interface DshToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: Record<string, unknown>;
    render: (args: unknown, value: unknown) => Array<{ type: "text"; text: string }>;
  };
  readonly isConcurrencySafe?: (args: unknown) => boolean;
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

/** Structural plugin context: only the seams the adapter touches. */
export interface DshContext {
  readonly subprocess: DshSubprocess;
  readonly logger: DshLogger;
  readonly commands: DshCommands;
  readonly tools?: DshTools;
  readonly goals?: DshGoals;
  /**
   * System-prompt registry for the hidden constitution section (plan 34):
   * the OpenCode-parity seam — system text the model sees but the transcript
   * never renders. Optional like `tools`/`goals`: the host throws on reading
   * a non-injected service, so every read is guarded and absence degrades to
   * the pre-step user-message fallback (visible, but functional).
   */
  readonly systemPrompt?: DshSystemPrompt;
  /**
   * Subagent service for specialist dispatch (plan 26). Optional like
   * `tools`/`goals`: the host throws on reading a non-injected service,
   * so every read is guarded and absence degrades to inline review.
   */
  readonly subagents?: DshSubagents;
  /**
   * Agent-preset registry for the read-only reviewer preset (plan 26.3).
   * Same guarded-read contract: absence degrades to spawning without a
   * preset (prompt-level restriction + per-exec guards).
   */
  readonly agentPresets?: DshAgentPresets;
  /**
   * User-approval seam. Optional like `tools`/`goals`: the host throws on
   * reading a non-injected service, so every read is guarded and absence
   * degrades to allow+log. Declared structurally (no host import).
   */
  readonly approval?: unknown;
  /**
   * Session-history query service for the continuity probe (plan 27).
   * Optional like the other services; resolved via `get` where present
   * so no bundle inject change is needed, with guarded property read
   * as the fallback. Absence degrades to unknown continuity.
   */
  readonly sessionQuery?: unknown;
  /**
   * Optional service lookup on the sandbox facade: never throws for
   * absent services (unlike undeclared property reads), so probing an
   * unmounted service degrades silently instead of reporting failure.
   */
  readonly get?: (name: string) => unknown;
  on(
    event: "tools/pre-execute",
    listener: (exec: DshExec, next: () => Promise<DshPreDecision>) => Promise<DshPreDecision>,
  ): void;
  on(
    event: "tools/post-execute",
    listener: (
      exec: DshExec,
      result: DshToolResult,
      next: () => Promise<DshPostDecision>,
    ) => Promise<DshPostDecision>,
  ): void;
  on(
    event: "agent/turn-stopping",
    // `signal` is honored: a gate block computed against an aborted turn
    // drops its steer instead of waking a new turn with stale feedback.
    listener: (payload: {
      agent: DshAgent;
      turn: unknown;
      signal?: AbortSignal;
    }) => Promise<void> | void,
  ): void;
  on(
    event: "agent/pre-step",
    // Constitution injection point: replace the entering messages once
    // per session so the agent works under the framework contract from
    // its first step (mirror of the OpenCode context-hook injection).
    listener: (
      payload: {
        agent: DshAgent;
        messages: DshUserMessage[];
        turn: unknown;
        step?: unknown;
        signal?: AbortSignal;
      },
      next: () => Promise<DshPreStepDecision>,
    ) => Promise<DshPreStepDecision>,
  ): void;
}

/** Resolve the project directory: explicit env override, else process cwd. */
export function resolveDshDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ODF_WORKDIR;
  if (typeof override === "string" && override !== "") {
    return override;
  }
  return process.cwd();
}

/** `RunCommand` over `ctx.subprocess`: the `(string[], {cwd, timeout})` shape core expects. */
function runOverSubprocess(ctx: DshContext, directory: string) {
  return async (
    command: string[],
    options: { cwd?: string; timeout?: number; signal?: AbortSignal } = {},
  ) => {
    // A pre-aborted signal spawns nothing (plan 33 WP-08/WP-13): the
    // turn is already dead, so no subprocess may start for it.
    if (isAbortedSignal(options.signal)) {
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false, cancelled: true };
    }
    const controller = new AbortController();
    const timeoutMs = (options.timeout ?? 60) * 1000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    // An outer abort (turn dead mid-command) kills the child through
    // the same controller; only the flag records which side fired, so a
    // timeout still reports timeout and an abort reports cancelled.
    let outerAborted = false;
    const onOuterAbort = () => {
      outerAborted = true;
      controller.abort();
    };
    if (options.signal !== undefined) {
      options.signal.addEventListener("abort", onOuterAbort, { once: true });
    }
    const collect = (maxBytes: number) => ({ maxBytes, spill: { maxBytes } });
    try {
      const handle = ctx.subprocess.spawn({
        argv: command,
        cwd: options.cwd ?? directory,
        stdio: {
          stdin: "ignore",
          stdout: collect(COLLECT_MAX_BYTES),
          stderr: collect(COLLECT_MAX_BYTES),
        },
        graceMs: SUBPROCESS_GRACE_MS,
        signal: controller.signal,
      });
      const outcome = await handle.done;
      const stdout = handle.collected.stdout?.readFrom(0).text ?? "";
      const stderr = handle.collected.stderr?.readFrom(0).text ?? "";
      return {
        stdout,
        stderr,
        exitCode: outcome.exitCode ?? 1,
        timedOut,
        // The host reports the killing signal, so DSH says "killed by
        // SIGTERM" instead of claiming a failing run that never finished.
        ...(outcome.signal !== null ? { signal: outcome.signal } : {}),
        cancelled: outerAborted ? true : undefined,
      };
    } catch (error) {
      if (outerAborted) {
        return { stdout: "", stderr: "", exitCode: 0, timedOut: false, cancelled: true };
      }
      return {
        stdout: "",
        stderr: String((error as Error)?.message ?? error),
        exitCode: 127,
        timedOut,
      };
    } finally {
      clearTimeout(timer);
      if (options.signal !== undefined) {
        options.signal.removeEventListener("abort", onOuterAbort);
      }
    }
  };
}

/**
 * Register one agent-invokable tool, isolated: a host that rejects one
 * definition (shape drift, name clash) still gets the rest, and a host
 * without a tool service keeps every command. The definition is built in
 * the host's compiled `defineTool` shape (see `DshToolDefinition`) so no
 * host-internal import is needed.
 */
function registerDshTool(
  ctx: DshContext,
  state: HookState,
  def: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    isConcurrencySafe?: (args: unknown) => boolean;
    execute: (input: unknown, signal?: AbortSignal) => Promise<string>;
  },
): void {
  // The host throws on reading a non-injected service (rather than
  // yielding undefined), so the read itself is guarded: a host without
  // the service keeps every command, exactly as documented. The service
  // object (not the bare method) is captured so the `register` call
  // keeps its receiver — the host implementation reads `this`.
  let tools: DshTools | undefined;
  try {
    tools = ctx.tools;
  } catch {
    tools = undefined;
  }
  if (typeof tools?.register !== "function") {
    void safeLog(state, "warn", `tool service unavailable; skipping agent tool ${def.name}`);
    return;
  }
  try {
    tools.register({
      name: def.name,
      description: def.description,
      parameters: def.parameters,
      output: {
        schema: { type: "string" },
        render: (_args, value) => [
          { type: "text", text: typeof value === "string" ? value : String(value) },
        ],
      },
      ...(def.isConcurrencySafe === undefined ? {} : { isConcurrencySafe: def.isConcurrencySafe }),
      execute: (args: unknown, exec: unknown) => {
        // Review duty belongs to the top-level session (plan 23): a child
        // that invokes a gate tool gets a denial with the redirect, never
        // a gate evaluation for the shared tree. Investigation-only by
        // construction, even where the child roster lists these tools.
        const agent = (exec as { agent?: DshAgent } | null | undefined)?.agent;
        if (isChildAgent(agent)) {
          const denial =
            `Child sessions may not invoke ${def.name}: the review duty belongs ` +
            "to the top-level session — report findings back as text and let the " +
            "parent run the gate.";
          void safeLog(state, "warn", denial, { tool: def.name });
          return Promise.resolve(denial);
        }
        // The tool envelope carries no documented abort seam: forward a
        // signal only when the host attaches a genuine AbortSignal to the
        // execution (same tolerance contract as the Pi wrapper's third-arg
        // normalization); otherwise the tool runs detached, exactly as
        // before. A non-signal value degrades to undefined, never a throw.
        const attached = (exec as Partial<DshExec> | null | undefined)?.signal;
        return def.execute(args, attached instanceof AbortSignal ? attached : undefined);
      },
    });
  } catch (error) {
    void safeLog(state, "warn", `agent tool ${def.name} rejected by host; commands still work`, {
      error: String((error as Error)?.message ?? error),
    });
  }
}

/**
 * Whether a host service exposes a given method. Guarded read (same idiom
 * as every other seam probe): the host throws without inject, and absence
 * degrades to false. Used once at mount for the status seams snapshot.
 */
function hasServiceMethod(read: () => unknown, method: string): boolean {
  try {
    const service = read() as Record<string, unknown> | null | undefined;
    return typeof service?.[method] === "function";
  } catch {
    return false;
  }
}

/**
 * Whether a guard `warn` can reach the human as an `ask` decision. Guarded
 * read (same idiom as the tool/goal services): the host throws without
 * inject, and absence means allow+log. Child sessions never ask — a child
 * reports back and the parent decides (the host rejects child questions
 * anyway); the caller ANDs this with `!isChildAgent(exec.agent)`.
 */
function canAskUser(ctx: DshContext): boolean {
  try {
    // Services are objects here (`subprocess`, `commands`, `tools`,
    // `goals`); accept a callable too so a future function-shaped mount
    // still reaches the human instead of silently degrading.
    const approval = ctx.approval as unknown;
    return approval !== null && (typeof approval === "object" || typeof approval === "function");
  } catch {
    return false;
  }
}

function toPreDecision(result: GuardResult, askAvailable: boolean): DshPreDecision {
  // Intent over mechanism: a `warn` is the framework asking the human, not
  // a log line. Where the host exposes a user-approval seam (the
  // interactive TUI mounts it with human answerers), emit `ask` so the
  // human actually gets the question. Where the seam is absent (agent-run
  // headless: the read throws without inject), allow with a warn log —
  // exactly like the OpenCode adapter. Emitting `ask` with no answerers
  // would fail closed and convert advisory warnings into blocks, the
  // opposite of the warn contract. (`cancel` stays unused: nothing in the
  // framework asks the model to stand down, only the human to decide.)
  if (result.decision !== "deny") {
    if (result.decision === "warn" && askAvailable) {
      // Fallback literal mirrors the deny armor below: core `enforce()`
      // always sets `reason`, but a reason-less `ask` must still read
      // as a request, never as an empty prompt.
      return { kind: "ask", reason: result.reason ?? "review requested by guardrails" };
    }
    return { kind: "allow" };
  }
  // Fallback literal is unreachable armor: core `enforce()` always sets
  // `reason` on deny, so the deny path carries one.
  return {
    kind: "deny",
    reason: result.reason ?? "blocked by guardrails",
    info: odfInfo("guard-deny"),
  };
}

function dshUserMessage(
  text: string,
  source: DshUserMessage["source"] = { kind: "user" },
): DshUserMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    source,
    id: randomUUID(),
  };
}

/**
 * Append routine per-edit format/lint reports to the accept decision's
 * model-facing `content` (the edit's own `tool/result`) rather than
 * `additionalContexts` user messages.
 *
 * Why not `additionalContexts`: DSH accumulates `additionalContexts` across
 * a whole tool batch (`BatchSettlement.commit` keeps only `result.content` in
 * `tool/result`), splices them into `inbox.next-step` after `tools.execute`
 * resolves, and commits each entry at the next step's start as its own durable
 * `user/message` with `source.kind: "user"` — a burst of human prompt bubbles
 * and model user turns (and resets repeat-tool-reminder chains). Inline
 * `content` reaches the model 1:1 with its edit result and never touches the
 * inbox. Downstream composition rules (`postExecute` in
 * `@deepseek-ai/dsh-tools`):
 * - `content` and own `value` are mutually exclusive in one decision (the host
 *   throws `TypeError` otherwise, even for `value: undefined`), and a `value`
 *   replacement re-renders `content` from `value` anyway — leave `value`
 *   decisions untouched rather than clobbering another policy's value rewrite.
 * - A downstream `block` renders `feedback`, not `content` — leave it
 *   untouched rather than mixing routine pass lines into corrective feedback.
 * - Append onto `decision.content ?? result.content` so a downstream `content`
 *   replacement (e.g. spill retention) is preserved, and never mutate frozen
 *   result blocks in place.
 */
function appendPostExecuteReports(
  decision: DshPostDecision,
  result: DshToolResult,
  reports: string[],
): DshPostDecision {
  if (reports.length === 0 || decision.kind !== "accept" || Object.hasOwn(decision, "value")) {
    return decision;
  }
  const base = decision.content ?? result.content ?? [];
  const reportText = `[odf post-execute]\n${reports.join("\n")}`;
  const last = base[base.length - 1];
  const content: DshContentBlock[] =
    last !== undefined && last.type === "text" && typeof last.text === "string"
      ? [...base.slice(0, -1), { ...last, text: `${last.text}\n\n${reportText}` }]
      : [...base, { type: "text", text: reportText }];
  return { ...decision, content };
}

/** Bound a `notice` summary to the host's 120-char collapsed-row limit. */
function boundNoticeSummary(summary: string): string {
  return summary.length <= NOTICE_SUMMARY_MAX_CHARS
    ? summary
    : `${summary.slice(0, NOTICE_SUMMARY_MAX_CHARS - 1)}…`;
}

/** One-line account for the gate steer's collapsed context row. */
function gateNoticeSummary(verdict: CompletionVerdict): string {
  const summary =
    verdict.decision === "blocked"
      ? `Completion gate blocked (block ${verdict.blockCount}/${verdict.maxBlocks})`
      : "Completion gate blocked this turn";
  return boundNoticeSummary(summary);
}

/** Warn when an apply_patch envelope carries no recognizable file headers. */
function warnApplyPatchSkip(
  state: HookState,
  exec: DshExec,
  rawInput: unknown,
  paths: string[],
): void {
  if (
    exec.name === "apply_patch" &&
    typeof rawInput === "string" &&
    rawInput !== "" &&
    paths.length === 0
  ) {
    void safeLog(state, "warn", "apply_patch with no recognized file headers — hooks skipping", {
      tool: exec.name,
    });
  }
}

/**
 * Continuity of the current process against the session's durable log
 * (plan 27): whether the host's resume path marked an interrupted tail.
 * `unknown` is the honest default — absence of evidence, never evidence
 * of cleanliness. The probe never changes a gate verdict; it only names
 * the state `df-status` reports.
 */
type ContinuityState = "clean" | "resumed-interrupted" | "unknown";

/** Closed-vocabulary `df-status` rendering for a continuity state. */
function renderContinuity(state: ContinuityState): string {
  if (state === "clean") {
    return "Continuity (this session): clean — session log shows no interrupted turn";
  }
  if (state === "resumed-interrupted") {
    return (
      "Continuity (this session): resumed after interruption — prior gate state " +
      "is unknown; the gate re-verifies from scratch"
    );
  }
  return (
    "Continuity (this session): unknown — continuity could not be established; " +
    "the gate re-verifies from scratch"
  );
}

/**
 * Resolve the session-history query service without a bundle inject
 * change: the sandbox facade's optional `get` never throws for absent
 * services, and the guarded property read covers hosts that inject it
 * directly. Returns null when the seam is unavailable — never throws.
 */
function readSessionQuery(ctx: DshContext): { readSession?: unknown } | null {
  try {
    if (typeof ctx.get === "function") {
      const viaGet = ctx.get("sessionQuery") as Record<string, unknown> | null | undefined;
      if (viaGet !== null && viaGet !== undefined) {
        return viaGet as { readSession?: unknown };
      }
    }
  } catch {
    // Fall through to the property read below.
  }
  try {
    const direct = ctx.sessionQuery as Record<string, unknown> | null | undefined;
    if (direct !== null && direct !== undefined) {
      return direct as { readSession?: unknown };
    }
  } catch {
    // Absent seam: the caller reports unknown.
  }
  return null;
}

/** True when a raw session-log event closes a turn as interrupted. */
function isInterruptedTurnEnd(event: unknown): boolean {
  if (event === null || typeof event !== "object") return false;
  const record = event as { type?: unknown; data?: unknown };
  if (record.type !== "turn/end") return false;
  const data = record.data as { reason?: unknown } | null | undefined;
  const reason = data?.reason as { kind?: unknown } | null | undefined;
  return reason?.kind === "interrupted";
}

/**
 * Probe continuity once per session per process (plan 27). Fallback
 * turn-number identities carry no session to query, so they report
 * unknown without touching the seam. Every failure — absent seam,
 * throwing query, uninterpretable log — reports unknown and logs at
 * debug. Never throws; never changes a gate verdict.
 */
async function probeContinuity(
  ctx: DshContext,
  state: HookState,
  sessionID: string,
): Promise<ContinuityState> {
  if (sessionID.startsWith("turn-")) {
    return "unknown";
  }
  const query = readSessionQuery(ctx);
  if (query === null || typeof query.readSession !== "function") {
    await safeLog(state, "debug", "continuity probe skipped: no sessionQuery seam", {
      sessionID,
    });
    return "unknown";
  }
  try {
    const snapshot = (await (
      query.readSession as (sessionID: string) => Promise<{ events?: unknown }>
    )(sessionID)) as { events?: unknown } | null | undefined;
    if (!Array.isArray(snapshot?.events)) {
      // A malformed payload is neither an empty log nor evidence: the
      // spec's uninterpretable-log rule reports unknown.
      await safeLog(state, "debug", "continuity probe uninterpretable (unknown)", {
        sessionID,
      });
      return "unknown";
    }
    const interrupted = snapshot.events.some(isInterruptedTurnEnd);
    const result: ContinuityState = interrupted ? "resumed-interrupted" : "clean";
    await safeLog(state, "debug", `continuity probe: ${result}`, { sessionID });
    return result;
  } catch (error) {
    await safeLog(
      state,
      "debug",
      `continuity probe failed (unknown): ${(error as Error)?.message ?? error}`,
      {
        sessionID,
      },
    );
    return "unknown";
  }
}

/** Best-effort session identity for gate block accounting. */
function sessionOf(agent: DshAgent, turn: unknown): string {
  const headerId = agent.session?.header?.id;
  if (typeof headerId === "string" && headerId !== "") {
    return headerId;
  }
  if (typeof agent.id === "string" && agent.id !== "") {
    return agent.id;
  }
  return `turn-${typeof turn === "number" ? turn : "unknown"}`;
}

/** True when the session is fully off (no gates of any kind). */
function isProfileOff(state: HookState): boolean {
  return state.config.profile === "off";
}

/**
 * Abort predicate for turn-stopping checks (plan 33 WP-08). Spells the
 * file's established `signal?.aborted === true` idiom in one place; call
 * sites stay function-boundary reads so an abort landing mid-gate is
 * visible to later checks (an inline `=== true` at entry would narrow the
 * signal type and break the post-await comparisons under `tsc`).
 */
function isTurnAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Child-session predicate for the review-duty guard. DSH-native shape:
 * the host attaches the session header to the agent, so parentage is a
 * synchronous header read — no session lookup, no cache, no walk (all of
 * that is OpenCode's problem, where the event carries no parentage).
 * The rule mirrors the host's own classification: `parentSession` names
 * the direct creator, but historical ordinary forks may retain it, so a
 * child is `origin === "subagent"` *with* a creator id (cf. the host's
 * `archive-admission` walk condition). An absent agent or header reads
 * as top-level — the pre-existing behavior, never a new block.
 */
export function isChildAgent(agent: DshAgent | DshExec["agent"] | undefined): boolean {
  const header = agent?.session?.header;
  if (header?.origin !== "subagent") {
    return false;
  }
  return typeof header.parentSession === "string" && header.parentSession !== "";
}

/**
 * Specialist dispatch (plan 26). The read-only reviewers dispatched at
 * review-blocks: pattern-guardian first (slice 26.2), style-enforcer and
 * code-reviewer joining in 26.3. test-grounder stays a lead duty — it
 * executes the project's own verify commands, which needs an
 * execution-capable context, not a read-only child.
 */
const SPECIALIST_KINDS = ["pattern-guardian", "style-enforcer", "code-reviewer"] as const;

type SpecialistKind = (typeof SPECIALIST_KINDS)[number];

/** Name stems for adapter-spawned specialist children (host limit: ≤32 chars). */
const SPECIALIST_NAME_STEMS: Record<SpecialistKind, string> = {
  "pattern-guardian": "odf-pattern-guardian",
  "style-enforcer": "odf-style-enforcer",
  "code-reviewer": "odf-code-reviewer",
};

/**
 * Read-only reviewer preset (plan 26.3): the exact toolset every
 * specialist child runs under. Registered by the adapter itself at
 * apply time — no profile-owner step. Reads + search only: no writes,
 * no exec, no delegation (a child can neither edit nor spawn).
 */
const REVIEWER_PRESET_ID = "odf-reviewer";

function reviewerPresetDefinition(): {
  id: string;
  name: string;
  description: string;
  plugins: Array<{ id: string; name: string; config: unknown }>;
} {
  return {
    id: REVIEWER_PRESET_ID,
    name: "ODF Reviewer",
    description:
      "Read-only review tools for ODF specialist children: filesystem reads and search. No writes, no exec, no delegation.",
    plugins: [
      {
        id: "odf-reviewer-fs",
        name: "@deepseek-ai/dsh-tool-fs",
        config: { read: true, readImage: true, write: false, edit: false, applyPatch: false },
      },
      {
        id: "odf-reviewer-search",
        name: "@deepseek-ai/dsh-tool-fs-search",
        config: { sampleOverCapGlobResults: false },
      },
    ],
  };
}

/**
 * Per-batch wall budget for DSH specialist review children (plan 56). They
 * run in parallel and review-blocks await them; measured real reviewer
 * runs average minutes (not seconds), so the budget is generous. A child
 * that has not settled in budget is disposed and reported as not clean —
 * the budget bounds effort, never manufactures a review pass.
 */
const DSH_SPECIALIST_TIMEOUT_MS = 600_000;

/**
 * Structured-findings schema (plan 27): what a specialist child reports
 * through the host's capture tool when the provider supports
 * `outputSchema`. Object-rooted and keyword-minimal (`type` / `properties`
 * / `required` / `additionalProperties` / `items` / `enum`) so it stays
 * inside the host's enforced subset — the host rejects the start
 * otherwise. Closed (`additionalProperties: false`) so a drifting child
 * fails validation loudly instead of smuggling extra fields past the
 * fold.
 */
export const SPECIALIST_FINDINGS_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          file: { type: "string" },
          line: { type: "integer" },
          issue: { type: "string" },
          severity: { type: "string", enum: ["blocking", "should-fix", "note"] },
        },
        required: ["file", "issue", "severity"],
        additionalProperties: false,
      },
    },
  },
  required: ["summary", "findings"],
  additionalProperties: false,
} as const;

/** Notice-block prefix the host prepends to a satisfied structured result. */
const SPECIALIST_STRUCTURED_RESULT_PREFIX = "Structured result:";

/** Severities the fold accepts; anything else is coerced to `note` (see below). */
const SPECIALIST_FINDING_SEVERITIES = new Set(["blocking", "should-fix", "note"]);

/** Maximum structured findings folded into one steer; the tail names the rest. */
const MAX_STRUCTURED_FINDINGS = 20;

/** Maximum folded summary length; longer summaries are truncated, not dropped. */
const MAX_STRUCTURED_SUMMARY_CHARS = 2000;

/**
 * Structured findings out of one entering text, or null. Prefers the
 * host-rendered `Structured result:` block (exact JSON the child
 * submitted, already schema-validated by the provider). Malformed JSON,
 * wrong shape, or zero usable entries all return null so the caller
 * falls back to the closing-message regex — structure is an upgrade,
 * never a new failure mode.
 */
export function extractStructuredFindings(text: string): string[] | null {
  const at = text.indexOf(SPECIALIST_STRUCTURED_RESULT_PREFIX);
  if (at === -1) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(at + SPECIALIST_STRUCTURED_RESULT_PREFIX.length).trim());
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const { summary, findings } = parsed as { summary?: unknown; findings?: unknown };
  if (typeof summary !== "string" || !Array.isArray(findings)) {
    return null;
  }
  const lines: string[] = [];
  for (const entry of findings) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const { file, line, issue, severity } = entry as Record<string, unknown>;
    if (typeof file !== "string" || file === "" || typeof issue !== "string" || issue === "") {
      continue;
    }
    // Unknown severities coerce to `note` rather than dropping the entry:
    // a typo must never silently lose a finding, and the gate still blocks
    // on the missing review artifact, so nothing is smuggled past enforcement.
    const level =
      typeof severity === "string" && SPECIALIST_FINDING_SEVERITIES.has(severity)
        ? severity
        : "note";
    const where = typeof line === "number" && Number.isInteger(line) && line >= 1 ? `:${line}` : "";
    lines.push(`- [${file}${where}] ${issue} (${level})`);
  }
  if (lines.length === 0) {
    return null;
  }
  const headline =
    summary.trim() === "" ? "(no summary)" : summary.trim().slice(0, MAX_STRUCTURED_SUMMARY_CHARS);
  const folded = [`${headline}`, ...lines];
  if (lines.length > MAX_STRUCTURED_FINDINGS) {
    const kept = lines.slice(0, MAX_STRUCTURED_FINDINGS);
    const omitted = lines.length - MAX_STRUCTURED_FINDINGS;
    return [`${headline}`, ...kept, `(findings omitted for ${omitted} more entries)`];
  }
  return folded;
}

/**
 * Read-only investigation brief per kind when the agent file is unreadable.
 * Each fallback names its own role (plan 56 live-check finding: a single
 * pattern-guardian fallback made all three children run pattern reviews).
 */
const SPECIALIST_FALLBACK_BRIEFS: Record<SpecialistKind, string> = {
  "pattern-guardian":
    "You are the pattern-guardian: check the changed files below against the " +
    "codebase's existing patterns (duplication, re-invented helpers, divergent " +
    "conventions, unjustified new dependencies). Report findings as text; do " +
    "not edit anything.",
  "style-enforcer":
    "You are the style-enforcer: check the changed files below against the " +
    "project's style guide and the conventions of surrounding code (naming, " +
    "structure, idioms, formatting consistency, and lint rules). Report " +
    "findings as text; do not edit anything.",
  "code-reviewer":
    "You are the code-reviewer: check the changed files below for correctness " +
    "defects (logic errors, unsafe edge cases, security issues, and concurrency " +
    "or resource leaks). Report findings as text; do not edit anything.",
};

/** Brief source chain (plan 26.3): neutral override first so a DSH-only
 * project never needs OpenCode's home; the shipped OpenCode home second
 * (single source both harnesses edit); embedded fallback last. Never throws. */
const SPECIALIST_BRIEF_RELS = [".dev-framework/agents", ".opencode/agents"] as const;

/** Load the specialist brief: neutral override, OpenCode home, fallback. */
async function loadSpecialistBrief(kind: SpecialistKind, directory: string): Promise<string> {
  for (const rel of SPECIALIST_BRIEF_RELS) {
    try {
      return await readFile(join(directory, rel, `${kind}.md`), "utf8");
    } catch {
      // Next brief source.
    }
  }
  return SPECIALIST_FALLBACK_BRIEFS[kind];
}

/**
 * Register the ODF gates on a DSH Cordis context. Synchronous like every
 * DSH plugin `apply`. A project without (or with a broken) config gets no
 * hooks at all — error-logged, never throwing: failing the whole host
 * mount for one project's missing yml would brick unrelated sessions
 * (mirror of the OpenCode adapter's setup behavior). A re-apply with a
 * broken config keeps the previous live generation (the early return
 * touches nothing): a failed reload must not kill live gates.
 *
 * Returns a dispose closure: synchronous ownership/section cleanup
 * (`ctx.on` returns void, so listeners cannot be unregistered — every
 * listener instead no-ops when it is no longer the live generation
 * (`getActiveState() !== state` → pass through), and dispose clears the
 * singleton only when it is still ours), then awaits
 * `drainRuntimeStatusWrites` before resolving so removing the project
 * directory never races a landing snapshot write (mirrors OpenCode
 * dispose and Pi `session_shutdown`). Call it on host teardown/HMR
 * re-apply so a stale generation never double-enforces.
 */
export function apply(ctx: DshContext): () => Promise<void> {
  const directory = resolveDshDirectory();
  let log: LogFn = getFallbackLog();
  try {
    const hostLogger = ctx.logger;
    log = async (level, message, extra) => {
      hostLogger[level](`[odf] ${message}`, extra);
    };
  } catch {
    // Keep the fallback logger when the host logger is unavailable.
  }
  setFallbackLog(log);

  let config: ResolvedConfig;
  try {
    config = loadConfig(directory);
  } catch (error) {
    void log(
      "error",
      `loadConfig(${directory}) failed: ${(error as Error)?.message ?? error} — ODF gates disabled`,
    );
    return async () => {
      await drainRuntimeStatusWrites(directory);
    };
  }
  const run = runOverSubprocess(ctx, directory);
  const blockCounts = new Map<string, number>();
  // Mount baseline (plan 33 WP-06.3): the config was just loaded, so
  // record its mtime and a current check timestamp — mirroring the Pi
  // session start. The first guard/lint hook then skips the duplicate
  // parse and the unused constitution load instead of redoing both.
  const mountConfigMtime = configMtimeMs(directory);
  const state: HookState = {
    directory,
    config,
    initialEnforceable: snapshotEnforceable(config),
    log,
    run,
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
    configMtime: mountConfigMtime,
    lastConfigCheck: Date.now(),
    lastIdleHandled: new Map<string, number>(),
    inFlightGate: new Set<string>(),
    // Probed once at mount so `df-status` reads degraded mounts as
    // degraded. Never throws: every seam degrades to false.
    seams: {
      tools: hasServiceMethod(() => ctx.tools, "register"),
      goals: hasServiceMethod(() => ctx.goals, "create"),
      approval: canAskUser(ctx),
      subagents: hasServiceMethod(() => ctx.subagents, "startActivation"),
      agentPresets: hasServiceMethod(() => ctx.agentPresets, "register"),
      sessionQuery: hasServiceMethod(() => readSessionQuery(ctx), "readSession"),
    },
  };
  setActiveState(state);
  // Runtime snapshot for `df-runtime` (fire-and-forget, never throws):
  // "armed" until a gate evaluation reports otherwise.
  stampRuntimeStatus(
    state.directory,
    "turn-stopping",
    "armed",
    DSH_SKILL_ROOTS[0],
    state.config.update.exclude,
  );

  // Hidden constitution section (plan 34): the OpenCode-parity seam. The
  // model sees the framework rules as system text; the transcript renders
  // nothing, so display-wise the user never scrolls past the constitution.
  // Guarded read (same idiom as every other optional seam): the host throws
  // without inject, and absence degrades to the pre-step user-message
  // fallback below — visible, but functional. The text provider reads live
  // state, so config reloads are picked up at the next assembly with no
  // re-registration; `interpolate: false` keeps literal `{{...}}` in rule
  // text from failing the host's strict variable interpolation.
  let disposeConstitutionSection: (() => void) | undefined;
  try {
    const systemPrompt = ctx.systemPrompt;
    if (typeof systemPrompt?.section === "function") {
      disposeConstitutionSection = systemPrompt.section({
        name: ODF_CONSTITUTION_SECTION,
        order: ODF_CONSTITUTION_ORDER,
        text: () => {
          // Stale-generation guard (same idiom as every listener): a
          // lingering registration after dispose/HMR serves nothing rather
          // than the superseded generation's rules.
          if (getActiveState() !== state) {
            return "";
          }
          if (state.config.profile === "off") {
            return "";
          }
          const parts: string[] = [];
          if (state.constitution !== null) {
            parts.push(state.constitution);
          }
          const roster = renderDutyRoster(state.config);
          if (roster !== null) {
            parts.push(roster);
          }
          return parts.join("\n\n");
        },
        interpolate: false,
        replacement: "The framework rules have changed.",
        retirement: "The framework rules no longer apply.",
      });
      void safeLog(state, "debug", `constitution section registered: ${ODF_CONSTITUTION_SECTION}`);
      // Eager constitution load: the provider is synchronous, so the first
      // assembly must already have text. Fire-and-forget — the pre-step
      // lazy load below covers the same ground if this races it.
      void (async () => {
        if (state.constitution !== null || getActiveState() !== state) {
          return;
        }
        try {
          const loaded = await loadConstitution(state.config, state.directory);
          if (getActiveState() !== state) {
            return;
          }
          state.constitution = loaded.constitution;
          if (loaded.warning !== undefined) {
            await safeLog(state, "warn", loaded.warning);
          }
        } catch (error) {
          await safeLog(
            state,
            "debug",
            `constitution preload failed (pre-step fallback covers): ${(error as Error)?.message ?? error}`,
          );
        }
      })();
    }
  } catch (error) {
    disposeConstitutionSection = undefined;
    void safeLog(
      state,
      "debug",
      `constitution section unavailable (pre-step fallback): ${(error as Error)?.message ?? error}`,
    );
  }

  // Final-content lint drain (plan 33 WP-02): one quiescence slot per
  // generated file key. A second same-file arrival while work is active
  // schedules a trailing cycle instead of skipping the only lint of the
  // final bytes; aliases share the slot, generations drain independently.
  // The guard lives here, never in core (plan 25 §Risks).
  const editDrain = new FileEditDrain<{ reports: string[]; lintOutcomes: LintOutcome[] }>({
    onEvent: (event) => {
      void safeLog(state, "debug", "edit-drain", {
        trailing: event.trailing,
        keyKind: event.keyKind,
        outcome: event.outcome,
      });
    },
  });

  // Sessions that already received the constitution prepend, mapped to the
  // config mtime it was built from: a mid-session config change refreshes
  // the injection on the next step (mirror of the OpenCode per-request
  // injection; history already admitted keeps the old text on both hosts).
  // The marker is a number, never a config reference, so old configs are
  // not pinned in memory for the host's lifetime. Keys come from
  // `sessionOf`: stable host ids in production, turn-number fallback in
  // id-less contexts (test stubs).
  const injectedSessions = new Map<string, number | undefined>();
  /**
   * Startup template-drift completion by session key (plan 33 WP-09.4):
   * tracked independently from constitution reinjection, so a config
   * edit that re-triggers injection does not repeat the once-per-session
   * drift mention. A failed check stays unmarked and retries next time.
   */
  const driftMentioned = new Set<string>();

  // Continuity probe results (plan 27): one entry per session per
  // process, holding the in-flight promise so concurrent callers share
  // it. A fresh process re-verifies from scratch, so the map only ever
  // names what this process observed — never a durable receipt.
  const continuityBySession = new Map<string, Promise<ContinuityState>>();

  /**
   * Lazily assess continuity for a session, memoizing per session id.
   * The memoized unit is the in-flight promise, so concurrent callers
   * (a stopping evaluation racing a status check) share one query.
   * Total: even a throwing logger degrades to unknown instead of
   * rejecting into the stopping path or the status handler.
   */
  async function ensureContinuity(sessionID: string): Promise<ContinuityState> {
    // Fallback identities name no session: report without memoizing, so
    // id-less call sites neither accumulate entries nor share results.
    if (sessionID.startsWith("turn-")) {
      return "unknown";
    }
    const known = continuityBySession.get(sessionID);
    if (known !== undefined) {
      return known;
    }
    const pending = probeContinuity(ctx, state, sessionID).catch((): ContinuityState => "unknown");
    continuityBySession.set(sessionID, pending);
    return pending;
  }

  let specialistCounter = 0;
  // Completed-dispatch reuse (plan 33 WP-12, synchronous fold in plan 56):
  // the last clean 3/3 completed signature per session. A repeat block with
  // an identical live-revalidated signature never respawns — the prior
  // steer already carried all three reviewers' findings on those exact
  // bytes. Drift, unreadable scope (null signature), and incomplete rounds
  // (any kind failed, timed out, non-completed, or produced no output) pin
  // nothing and dispatch fresh. Only the no-progress stand-down bounds
  // identical repeats, exactly as before.
  const dshDispatchedSignatures = new Map<string, string>();
  // Whether the read-only reviewer preset registered (plan 26.3). Set
  // asynchronously at apply; spawn reads it at dispatch time, so an
  // early block simply spawns preset-less and degrades gracefully.
  let reviewerPresetReady = false;

  // Fire-and-forget: the adapter ships its own reviewer preset — no
  // profile-owner step. Duplicate registration means our deterministic
  // definition is already live (HMR re-apply), which also counts as
  // ready. Any other failure degrades to preset-less spawning.
  void (async () => {
    let presets: DshAgentPresets | undefined;
    try {
      presets = ctx.agentPresets;
    } catch (error) {
      await safeLog(
        state,
        "debug",
        `reviewer preset skipped (no agentPresets seam): ${(error as Error)?.message ?? error}`,
      );
      return;
    }
    if (typeof presets?.register !== "function") {
      await safeLog(state, "debug", "reviewer preset skipped: agentPresets.register unavailable");
      return;
    }
    try {
      await presets.register(reviewerPresetDefinition());
      reviewerPresetReady = true;
      await safeLog(state, "info", `reviewer preset registered: ${REVIEWER_PRESET_ID}`);
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      if (message.includes("Duplicate agent preset")) {
        reviewerPresetReady = true;
        await safeLog(state, "debug", `reviewer preset already live: ${REVIEWER_PRESET_ID}`);
      } else {
        await safeLog(
          state,
          "warn",
          `reviewer preset unavailable (prompt-level restriction only): ${message}`,
        );
      }
    }
  })();

  /** One kind's folded outcome from a synchronous review-block batch. */
  interface SpecialistOutcome {
    kind: SpecialistKind;
    clean: boolean;
    line: string;
  }

  const BATCH_ABORTED = Symbol("dsh-specialist-batch-aborted");

  /** Resolve to BATCH_ABORTED once the batch signal fires, without leaking listeners. */
  async function raceBatchAbort<T>(
    work: Promise<T>,
    signal: AbortSignal,
  ): Promise<T | typeof BATCH_ABORTED> {
    // Always attach a rejection sink so the early-return path (signal already
    // aborted) never leaves an abandoned promise with no rejection handler;
    // Promise.race still observes rejections on `work` itself.
    void work.catch(() => undefined);
    if (signal.aborted) return BATCH_ABORTED;
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<typeof BATCH_ABORTED>((resolve) => {
      onAbort = () => resolve(BATCH_ABORTED);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([work, aborted]);
    } finally {
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    }
  }

  function inlineSpecialistOutcome(kind: SpecialistKind, detail: string): SpecialistOutcome {
    return {
      kind,
      clean: false,
      line: `- [${kind}] ${detail}; perform its review inline — do not count it as a clean pass.`,
    };
  }

  /**
   * Dispatch all three specialists concurrently as caller-delivered
   * children, await their results inside turn-stopping (plan 56, mirrors
   * Pi's settlement fold), and return one outcome line per kind for the
   * single review-block steer. Caller delivery suppresses parent inbox
   * notices (`notifySettlement` skips `delivery: "caller"`), so findings
   * never depend on scraping completion messages. Aborts and timeouts
   * resolve immediately rather than hanging the stop boundary. Every
   * receipt is disposed once (deduped) in `finally` — including naturally
   * settled ones, because DSH `continuable` local children otherwise stay
   * resident holding a tree pool slot until disposed — and a start that
   * resolves only after batch abort is disposed by a side observer too.
   */
  async function runSpecialistBatch(args: {
    agent: DshAgent;
    sessionID: string;
    changedFiles: string[];
    gateSummary: string;
    signal?: AbortSignal;
    briefTexts: readonly string[];
    spawnSeam?: DshSubagents;
    structuredCapable: boolean;
  }): Promise<SpecialistOutcome[]> {
    const {
      agent,
      sessionID,
      changedFiles,
      gateSummary,
      signal,
      briefTexts,
      spawnSeam,
      structuredCapable,
    } = args;
    if (spawnSeam === undefined || typeof spawnSeam.startActivation !== "function") return [];
    const batchController = new AbortController();
    const timer = setTimeout(() => batchController.abort("timeout"), DSH_SPECIALIST_TIMEOUT_MS);
    const onParentAbort = () => batchController.abort("parent");
    if (isTurnAborted(signal)) batchController.abort("parent");
    else signal?.addEventListener("abort", onParentAbort, { once: true });
    const receipts: Array<{ dispose?: () => Promise<void> | void }> = [];
    const disposed = new Set<object>();
    const disposeOnce = (receipt: { dispose?: () => Promise<void> | void }): void => {
      if (disposed.has(receipt) || typeof receipt.dispose !== "function") return;
      disposed.add(receipt);
      try {
        void Promise.resolve(receipt.dispose()).catch(() => undefined);
      } catch {
        // Disposal is best-effort cleanup; never block or throw into the gate.
      }
    };

    const runOne = async (kind: SpecialistKind, index: number): Promise<SpecialistOutcome> => {
      let phase = "start";
      try {
        const brief = briefTexts[index] ?? (await loadSpecialistBrief(kind, state.directory));
        const prompt =
          `${brief}\n\nYou are investigating, not implementing: report findings ` +
          `as text, do not edit anything.\nChanged files under review:\n` +
          `${changedFiles.map((file) => `- ${file}`).join("\n")}\n\n` +
          `Gate summary for this block:\n${reviewerGateBrief(gateSummary)}` +
          (structuredCapable
            ? `\n\nAlso report each finding with the structured-output tool ` +
              `(one entry per finding), then close with a short text summary as usual.`
            : "");
        specialistCounter += 1;
        const name = `${SPECIALIST_NAME_STEMS[kind]}-${specialistCounter}`;
        const startPromise = spawnSeam.startActivation({
          provider: "spawn",
          label: `odf specialist review (${kind})`,
          name,
          prompt: [{ type: "text", text: prompt }],
          parent: agent,
          ...(reviewerPresetReady ? { agentPreset: REVIEWER_PRESET_ID } : {}),
          ...(structuredCapable ? { outputSchema: SPECIALIST_FINDINGS_SCHEMA } : {}),
          signal: batchController.signal,
          delivery: "caller",
        });
        // A late-starting receipt whose start resolves after abort/timeout
        // must not run unowned (caller-delivered children emit no parent
        // notices and only receipt.dispose cancels/releases their pool slot).
        void startPromise.then(
          (receipt) => {
            if (batchController.signal.aborted) disposeOnce(receipt);
          },
          () => undefined,
        );
        const started = await raceBatchAbort(startPromise, batchController.signal);
        if (started === BATCH_ABORTED) {
          return inlineSpecialistOutcome(
            kind,
            batchController.signal.reason === "timeout"
              ? `specialist did not start within the ${DSH_SPECIALIST_TIMEOUT_MS / 60_000}m budget (timed out)`
              : "specialist start interrupted by turn abort",
          );
        }
        receipts.push(started);
        const tag =
          typeof started.childId === "string" && started.childId !== ""
            ? `- [${kind}] (session ${started.childId})`
            : `- [${kind}]`;
        await safeLog(state, "info", `specialist dispatched (caller delivery): ${started.name}`, {
          sessionID,
        });
        if (started.result === undefined || typeof started.result.then !== "function") {
          return inlineSpecialistOutcome(kind, "specialist result unavailable (no result promise)");
        }
        phase = "review";
        const result = await raceBatchAbort(started.result, batchController.signal);
        if (result === BATCH_ABORTED) {
          return inlineSpecialistOutcome(
            kind,
            batchController.signal.reason === "timeout"
              ? `specialist did not complete within the ${DSH_SPECIALIST_TIMEOUT_MS / 60_000}m budget (timed out)`
              : "specialist interrupted by turn abort",
          );
        }
        if (result.stopReason !== "completed") {
          return inlineSpecialistOutcome(
            kind,
            `specialist ended incomplete (stopReason: ${result.stopReason})`,
          );
        }
        const text = result.output
          .filter(
            (block): block is { type: string; text: string } =>
              block !== null &&
              typeof block === "object" &&
              block.type === "text" &&
              typeof block.text === "string" &&
              block.text.trim() !== "",
          )
          .map((block) => block.text.trim())
          .join("\n");
        const structured = text !== "" ? extractStructuredFindings(text) : null;
        if (structured !== null) {
          return { kind, clean: true, line: `${tag} (structured)\n${structured.join("\n")}` };
        }
        if (text === "") {
          return inlineSpecialistOutcome(
            kind,
            "specialist completed with no closing output (silence is not a pass)",
          );
        }
        return { kind, clean: true, line: `${tag} ${text}` };
      } catch (error) {
        await safeLog(
          state,
          "warn",
          `specialist review failed (inline review applies): ${(error as Error)?.message ?? error}`,
          { sessionID },
        );
        return inlineSpecialistOutcome(
          kind,
          phase === "start" ? "specialist failed to start" : "specialist review failed",
        );
      }
    };

    try {
      return await Promise.all(SPECIALIST_KINDS.map((kind, index) => runOne(kind, index)));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
      for (const receipt of receipts) {
        disposeOnce(receipt);
      }
    }
  }

  ctx.on("tools/pre-execute", async (exec, next) => {
    // Stale-generation guard (mirror of the OpenCode stale-hook guard):
    // `ctx.on` cannot unregister, so a torn-down or superseded mount
    // fails open instead of enforcing with dead state.
    if (getActiveState() !== state) {
      return next();
    }
    try {
      await reloadConfigIfChanged(state);
      // Fully off means no gates of any kind. `protect_off` only stands
      // down the *guardrails* — pre-flight below still fires under it,
      // mirroring the OpenCode `execute.before` (bail on profile-off only).
      if (isProfileOff(state)) {
        return next();
      }
      const paths = extractDshPaths(exec);
      const rawInput =
        typeof exec.arguments === "object" && exec.arguments !== null
          ? (exec.arguments as Record<string, unknown>).input
          : undefined;
      warnApplyPatchSkip(state, exec, rawInput, paths);
      // One command parse per pre-execute call (plan 33 WP-15): the
      // artifact duty below and the guard tiers share these locals
      // instead of re-extracting and re-tokenizing the same string.
      const command = extractDshCommand(exec);
      const redirectTargets = command !== undefined ? extractRedirectTargets(command) : [];
      // Children never write the parent's review artifact. Not a
      // guardrail — it fires under `protect_off` too — so it sits above
      // both pre-flight and the guard tiers, where the specific duty
      // message wins. File tools by target path, shell tools by redirect
      // target; a bare mention (grep, cat without redirect) stays
      // allowed. Top-level sessions pass through: the duty is theirs.
      {
        const candidates = command === undefined ? paths : [...paths, ...redirectTargets];
        if (candidates.some((p) => isReviewArtifact(p, state.directory))) {
          if (isChildAgent(exec.agent)) {
            const reason = childArtifactDenial();
            if (state.config.profile === "advisory") {
              await safeLog(state, "warn", reason, { tool: exec.name });
            } else {
              await safeLog(state, "error", reason, { tool: exec.name });
              return {
                kind: "deny",
                reason,
                info: odfInfo("child-artifact-deny"),
              } satisfies DshPreDecision;
            }
          }
        }
      }
      // Pre-flight harness (mirror of the OpenCode `execute.before` order:
      // pre-flight before guardrails, advisory warns and continues). Only
      // file-tool paths are gated — shell tools fall through to the guard
      // tiers below, exactly like `preflightBlockReason` returning null for
      // non-file tools on the OpenCode side. The eligibility helper owns
      // the DSH `apply_patch` → core `patch` normalization. The artifact is
      // read at most once per pre-execute call, and only when at least one
      // path is eligible (plan 33 WP-06.1).
      if (
        paths.some((filePath) =>
          preflightCheckNeeded(state.config, exec.name, filePath, state.directory),
        )
      ) {
        const artifact = await artifactStateFirst(state.directory, PREFLIGHT_RELS);
        for (const filePath of paths) {
          const reason = preflightBlockReason(
            state.config,
            exec.name,
            filePath,
            artifact,
            state.directory,
          );
          if (reason !== null) {
            if (state.config.profile === "advisory") {
              await safeLog(state, "warn", reason, { tool: exec.name, filePath });
            } else {
              await safeLog(state, "error", reason, { tool: exec.name, filePath });
              return {
                kind: "deny",
                reason,
                info: odfInfo("preflight-deny"),
              } satisfies DshPreDecision;
            }
          }
        }
      }
      // `protect_off` stands down the guardrails only — pre-flight above
      // already fired. (Profile-off bailed at the top: no gates at all.)
      if (state.config.protect_off === true) {
        return next();
      }
      if (command !== undefined) {
        const verdict = decideShellGuard(state.config, command, undefined, exec.name);
        if (verdict.decision !== "allow") {
          await safeLog(state, "warn", verdict.reason ?? "shell call blocked", { tool: exec.name });
          return toPreDecision(verdict, canAskUser(ctx) && !isChildAgent(exec.agent));
        }
        for (const target of redirectTargets) {
          const fileVerdict = decideFileGuard(
            state.config,
            target,
            state.directory,
            undefined,
            exec.name,
          );
          if (fileVerdict.decision !== "allow") {
            await safeLog(state, "warn", fileVerdict.reason ?? "redirect target blocked", {
              tool: exec.name,
              target,
            });
            return toPreDecision(fileVerdict, canAskUser(ctx) && !isChildAgent(exec.agent));
          }
        }
      }
      for (const filePath of paths) {
        const verdict = decideFileGuard(
          state.config,
          filePath,
          state.directory,
          undefined,
          exec.name,
        );
        if (verdict.decision !== "allow") {
          await safeLog(state, "warn", verdict.reason ?? "file call blocked", {
            tool: exec.name,
            filePath,
          });
          return toPreDecision(verdict, canAskUser(ctx) && !isChildAgent(exec.agent));
        }
      }
    } catch (error) {
      // Evaluation failure (not a verdict): profile-dependent, like every
      // other enforcement decision. Advisory reports and allows;
      // standard/strict fail closed — a guard that cannot evaluate must not
      // silently permit. (Post-execute stays fail-open under every profile:
      // the edit already landed, so there is nothing left to gate.)
      const message = `pre-execute guard error: ${(error as Error)?.message ?? error}`;
      if (guardErrorDecision(state.config.profile) === "deny") {
        await safeLog(state, "error", message);
        return {
          kind: "deny",
          reason: message,
          info: odfInfo("guard-error"),
        } satisfies DshPreDecision;
      }
      await safeLog(state, "warn", message);
    }
    return next();
  });

  ctx.on("tools/post-execute", async (exec, result, next) => {
    // Stale-generation guard: see pre-execute.
    if (getActiveState() !== state) {
      return next();
    }
    // `tools/post-execute` is a Cordis waterfall too: call next once on
    // every live path and compose onto its decision instead of replacing
    // it (a direct return would skip downstream result/context policies).
    const decision = await next();
    try {
      // Pure command/path extraction first (plan 33 WP-06.2): results
      // with no mutation paths return before config reload.
      // Path-bearing results keep reload-first behavior below, and the
      // off-profile check still runs against the reloaded config, never
      // a stale in-memory one. Extraction stays inside the fail-open
      // try so a throwing envelope degrades as before.
      const command = extractDshCommand(exec);
      const redirectTargets = command !== undefined ? extractRedirectTargets(command) : [];
      const paths = [...new Set([...extractDshPaths(exec), ...redirectTargets])];
      // Header-less apply_patch diagnostic (plan 33 WP-06.4 review): this
      // helper only fires when `paths` is empty, so it must run before the
      // early return below — mirroring the pre-execute call order.
      const execArgs = exec.arguments;
      warnApplyPatchSkip(
        state,
        exec,
        typeof execArgs === "object" && execArgs !== null
          ? (execArgs as Record<string, unknown>).input
          : undefined,
        paths,
      );
      if (paths.length === 0) {
        return decision;
      }
      await reloadConfigIfChanged(state);
      // Only a fully-off profile skips tracking and lint: `protect_off`
      // stands down guardrails, not the per-edit evidence the gate reads —
      // mirroring the OpenCode `execute.after`.
      if (isProfileOff(state)) {
        return decision;
      }
      // Track first, like the OpenCode `execute.after`: a failed tool call
      // may still have partially applied its write, and the gate must see it.
      // Only format/lint are skipped on error.
      for (const filePath of paths) {
        state.tracker.add(filePath, state.directory);
      }
      if (result.isError) {
        return decision;
      }
      // Pre-commit capability single-flight (plan 33 WP-07): concurrent
      // post-executes share one probe on the mount state, then lint
      // separately. Skipped entirely when linting is off.
      await ensurePrecommitProbed(state, run, state.directory);
      const timeout = state.config.gate?.timeout;
      const reports: string[] = [];
      const lintOutcomes: LintOutcome[] = [];
      // Shared bounded post-edit scheduler (plan 33 WP-10; see
      // runPostEditBatch): the drain still coalesces same-file work (WP-02).
      const perFile = await runPostEditBatch(
        paths,
        (filePath) =>
          editDrain.run({
            filePath,
            generation: 0,
            directory: state.directory,
            work: () =>
              state.lintLimiter.run(async () => {
                const cycleReports: string[] = [];
                const cycleOutcomes: LintOutcome[] = [];
                // Format-then-lint: a formatter that rewrites must run before
                // the linter reads, so the linter never flags what the
                // formatter fixes. Skips stay at debug (core `runPerEditLint`
                // contract) — only real outcomes reach the inline result
                // report in `reports`.
                if (state.config.on_edit.format === true) {
                  const formatted = await formatFile(run, state.config, filePath, {
                    cwd: state.directory,
                    timeout,
                  });
                  // One summary for logging and feedback (plan 33 WP-14):
                  // the text is identical everywhere it appears.
                  const formatSummary = summarizeFormat(formatted);
                  if (formatted.skipped) {
                    await safeLog(state, "debug", formatSummary, { filePath });
                  } else {
                    cycleReports.push(formatSummary);
                  }
                  if (isFormatFailure(formatted)) {
                    await safeLog(state, "error", formatSummary, {
                      filePath,
                      command: formatted.command?.join(" "),
                      stdout: formatted.result?.stdout,
                      stderr: formatted.result?.stderr,
                    });
                  }
                }
                if (state.config.on_edit.lint === true) {
                  const linted = await lintFile(run, state.config, filePath, {
                    cwd: state.directory,
                    timeout,
                    precommitAvailable: state.precommitAvailable,
                  });
                  // One summary for logging and feedback (plan 33 WP-14).
                  const lintSummary = summarizeLint(linted);
                  if (linted.skipped) {
                    await safeLog(state, "debug", lintSummary, { filePath });
                  } else {
                    cycleReports.push(lintSummary);
                    cycleOutcomes.push(linted);
                  }
                  if (!linted.skipped) {
                    await safeLog(state, isLintFailure(linted) ? "error" : "info", lintSummary, {
                      filePath,
                    });
                  }
                }
                return { reports: cycleReports, lintOutcomes: cycleOutcomes };
              }),
          }),
        {
          directory: state.directory,
          keyOf: (filePath) => editDrain.normalize(filePath, state.directory),
          isEligible: (filePath) =>
            isParallelLintEligible(state.config, filePath, {
              precommitAvailable: state.precommitAvailable,
            }),
        },
      );
      for (const outcome of perFile) {
        reports.push(...outcome.reports);
        lintOutcomes.push(...outcome.lintOutcomes);
      }
      // Model-fault lint findings fail the tool call itself (`block` turns
      // the result into a model-facing error): the agent fixes its edit in
      // the same turn instead of sailing on to be caught at the gate. The
      // OpenCode `execute.after` cannot do this — a landed edit can only be
      // logged. Advisory never blocks; format outcomes never block (the
      // formatter is fix-up, and its nonzero exits are ambiguous infra);
      // infra-looking lint outcomes (timeouts, 127, silent exits) stay
      // accept + error-log with the file tracked for the gate.
      const faults = lintBlockLines(lintOutcomes);
      if (faults.length > 0 && state.config.profile !== "advisory") {
        await safeLog(state, "error", `post-execute lint blocks ${paths.join(", ")}`, {
          faults: faults.length,
        });
        const feedback: Array<{ type: "text"; text: string }> = [
          {
            type: "text",
            text: `[odf post-execute] your edit introduced lint findings; fix them and retry:\n${faults.join("\n")}`,
          },
        ];
        if (decision.kind === "block") {
          // Preserve a downstream policy's block (and its contexts) while
          // surfacing our lint feedback as well.
          return { ...decision, feedback: [...decision.feedback, ...feedback] };
        }
        return {
          kind: "block",
          feedback,
          info: odfInfo("lint-block"),
          ...(decision.additionalContexts !== undefined && decision.additionalContexts.length > 0
            ? { additionalContexts: decision.additionalContexts }
            : {}),
        };
      }
      // Routine pass/format reports ride inline on this edit's own tool
      // result `content` (model-facing, 1:1 with the edit, zero extra
      // user/message events); real lint findings still fail the call above
      // via `block` feedback.
      return appendPostExecuteReports(decision, result, reports);
    } catch (error) {
      await safeLog(
        state,
        "warn",
        `post-execute error (fail-open): ${(error as Error)?.message ?? error}`,
      );
    }
    return decision;
  });

  ctx.on("agent/pre-step", async ({ agent, messages, turn }, next) => {
    // Stale-generation guard: see pre-execute.
    if (getActiveState() !== state) {
      return next();
    }
    // `agent/pre-step` is a Cordis waterfall: every listener must await
    // `next()` so downstream listeners still contribute. Returning a
    // composed decision without calling next would swallow the host's
    // preset listeners (agent-instructions, tool-skill, …), which DSH
    // mounts after this root plugin. Call next once on every live path
    // and merge our prepend into whatever decision comes back.
    const decision = await next();
    if (decision.kind === "reject") {
      return decision;
    }
    try {
      await reloadConfigIfChanged(state);
      // Fully off means no instruction either — mirroring the OpenCode
      // context hook, which returns before touching the system prompt.
      if (isProfileOff(state)) {
        return decision;
      }
      // Nothing proposed, nothing to prepend to (mirror of the Codex
      // pre-step guard in the host tree).
      if (messages.length === 0) {
        return decision;
      }
      const key = sessionOf(agent, turn);
      // Already injected under the current config: pass through (the
      // once-per-session rule; admitted history keeps its copy, exactly
      // like system text already admitted on the OpenCode side).
      if (injectedSessions.get(key) === state.configMtime) {
        return decision;
      }
      const prepend: DshUserMessage[] = [];
      if (disposeConstitutionSection !== undefined) {
        // Hidden section owns the constitution + roster (model-only, nothing
        // rendered): pre-step prepends nothing for them. Drift below applies.
        // Self-heal for a failed eager preload (review): the provider is
        // synchronous, so a mount-time read failure would otherwise leave
        // the section serving roster-only for the whole session. Loading
        // here prepends nothing — the provider picks the text up at the
        // next assembly, one step later at most.
        if (state.constitution === null) {
          try {
            const loaded = await loadConstitution(state.config, state.directory);
            state.constitution = loaded.constitution;
            if (loaded.warning !== undefined) {
              await safeLog(state, "warn", loaded.warning);
            }
          } catch (error) {
            await safeLog(
              state,
              "debug",
              `constitution reload failed (section serves roster-only): ${(error as Error)?.message ?? error}`,
            );
          }
        }
        await safeLog(
          state,
          "debug",
          "constitution served by system-prompt section; pre-step prepend skipped",
        );
      } else {
        if (state.constitution === null) {
          const loaded = await loadConstitution(state.config, state.directory);
          state.constitution = loaded.constitution;
          if (loaded.warning !== undefined) {
            await safeLog(state, "warn", loaded.warning);
          }
        }
        if (state.constitution !== null) {
          // Fallback when the system-prompt seam is absent: full
          // constitution text as a visible user message. DSH renders raw
          // HTML as literal text (no `<details>` support), so plain text
          // only. Source kind stays the default "user" so the constitution
          // survives compaction as conversation history: it is injected
          // once per session and never re-injected, so an elidable kind
          // would lose the rules after the first checkpoint.
          prepend.push(dshUserMessage(state.constitution));
        }
        const roster = renderDutyRoster(state.config);
        if (roster !== null) {
          prepend.push(dshUserMessage(roster));
          await safeLog(state, "debug", "duty roster prepended at session start");
        }
      }
      // Startup template-drift mention — once per session, best-effort,
      // tracked independently from constitution reinjection (plan 33
      // WP-09.4): a config revision that re-triggers injection must not
      // repeat the drift notice. Fallback identities name no session
      // (mirroring `ensureContinuity`): report without memoizing, so
      // id-less sessions neither share a mention nor accumulate entries.
      // First pre-step of a session is session startup (mount has no
      // session to mention into). Never throws into step assembly.
      if (!key.startsWith("turn-") && !driftMentioned.has(key)) {
        try {
          const line = driftMentionLine(
            await checkTemplateUpdates(
              state.directory,
              DSH_SKILL_ROOTS[0],
              state.config.update.exclude,
            ),
          );
          if (line !== null) {
            prepend.push(dshUserMessage(line));
            await safeLog(state, "debug", "template drift mentioned at session startup");
          }
          driftMentioned.add(key);
        } catch (error) {
          await safeLog(state, "debug", "startup drift check failed silently", {
            error: String(error),
          });
        }
      }
      if (prepend.length === 0) {
        return decision;
      }
      // Fallback-path marker only: the hidden section needs no per-session
      // mark (the registry owns its lifecycle). Mark when pre-step actually
      // prepended framework text so a config revision re-triggers the
      // fallback exactly like before.
      if (disposeConstitutionSection === undefined) {
        injectedSessions.set(key, state.configMtime);
        await safeLog(state, "info", "constitution injected at session start (pre-step fallback)");
      } else {
        await safeLog(
          state,
          "debug",
          "session startup mention prepended (section owns constitution)",
        );
      }
      return { ...decision, messages: [...prepend, ...decision.messages] };
    } catch (error) {
      // Injection is advisory by nature (the gates still enforce): never
      // let a load failure break step assembly. Downstream already ran;
      // preserve its decision.
      await safeLog(
        state,
        "warn",
        `pre-step inject error (fail-open): ${(error as Error)?.message ?? error}`,
      );
      return decision;
    }
  });

  ctx.on("agent/turn-stopping", async ({ agent, turn, signal }) => {
    // Stale-generation guard: a dead mount steers nothing (void return —
    // there is no chain to pass through, so just exit).
    if (getActiveState() !== state) {
      return;
    }
    try {
      // Already-aborted turns exit before any work (plan 33 WP-08): no
      // config reload, continuity probe, gate spawn, block update,
      // runtime stamp, specialist start, steer, or followup. Fresh reads
      // (not one top-level boolean): an abort landing mid-gate must be
      // visible to the post-await check below.
      if (isTurnAborted(signal)) {
        return;
      }
      // Children owe no review duty: the artifact belongs to the
      // top-level session, so a child idling on a dirty tree must never
      // be steered into the review loop. Skip before any gate work — no
      // verdict, no steer, no stamp. The parent answers for the shared
      // tree at its own boundary.
      if (isChildAgent(agent)) {
        await safeLog(state, "debug", "completion gate skipped: child session owes no review duty");
        return;
      }
      await reloadConfigIfChanged(state);
      const sessionID = sessionOf(agent, turn);
      // Continuity probe (plan 27): assessed once per session, before any
      // gate work, in every profile including off — it reports, never
      // gates. Awaited here (not fire-and-forget) so the first `df-status`
      // after a turn boundary already names the state.
      await ensureContinuity(sessionID);
      // Only a fully-off profile skips the gate: `protect_off` stands
      // down guardrails, not the completion contract — mirroring the
      // OpenCode idle gate, which never consults `protect_off`.
      if (isProfileOff(state)) {
        return;
      }
      // Single-flight: overlapping turn-stopping evaluations for one
      // session must not run two suites (same OpenCode-shaped guard).
      if (state.inFlightGate.has(sessionID)) {
        return;
      }
      state.inFlightGate.add(sessionID);
      let verdict: CompletionVerdict;
      try {
        // The turn's own signal threads through Git and gate command
        // execution (plan 33 WP-13.2): an abort mid-gate kills the
        // subprocesses and the evaluation resolves `cancelled`, which
        // exits silently below. Never stored: the next turn carries its
        // own signal, so project-global state must not retain this one.
        verdict = await runCompletion(state, sessionID, signal);
      } finally {
        state.inFlightGate.delete(sessionID);
      }
      // Cancellation exits before block accounting, runtime stamping,
      // and specialist dispatch (plan 33 WP-08/WP-13.3): a dead turn
      // records nothing and steers nothing — whatever the abort check
      // above already covered, the verdict check covers stub-level
      // cancellation too.
      if (verdict.decision === "cancelled") {
        return;
      }
      // An abort landing mid-gate exits before block accounting, runtime
      // stamping, and specialist dispatch (plan 33 WP-08): a dead turn
      // records nothing and steers nothing. The signal is re-read here
      // (not reused from entry) so an abort that arrived during the gate
      // evaluation is honored even when the evaluation itself resolved
      // before observing it.
      if (isTurnAborted(signal)) {
        return;
      }
      // Generation re-check (teardown/supersede counterpart of the abort
      // re-check above): a dispose or re-apply landing mid-gate must not
      // let the dead generation stamp, spawn, or steer. The entry guard
      // only admits; this decides. The in-flight gate slot was already
      // released by the `finally` above, so the live generation (if any)
      // runs its own suite for this event.
      if (getActiveState() !== state) {
        return;
      }
      const message = await actOnVerdict(state, verdict);
      if (verdict.decision === "notice") {
        return;
      }
      // Refresh the `df-runtime` snapshot: a block prevents termination and
      // continues the same turn ("idle" = gate failures continue the same
      // execution); pass and standdown leave the gate armed for the next turn.
      stampRuntimeStatus(
        state.directory,
        "turn-stopping",
        message === null ? "armed" : "idle",
        DSH_SKILL_ROOTS[0],
        state.config.update.exclude,
      );
      if (message === null) {
        // Pass/standdown consumes the round: drop the reuse key for parity
        // with Pi, so a byte-identical re-edit never reuses already-consumed
        // findings (plan 33 review hardening).
        dshDispatchedSignatures.delete(sessionID);
        return;
      }
      const steerText = message;
      // One stable scope snapshot for the fold record, the reuse check,
      // and every reviewer below: the tracker may move across the awaits
      // (plan 33 WP-12.2 — snapshot once, use everywhere).
      const scopeFiles = state.tracker.getChangedFiles();
      // Dispatch specialists on review-blocks only (plan 26.3, synchronous
      // fold in plan 56): the tree is green and only the review duty is
      // unmet. We await the parallel caller-delivered reviewers here inside
      // turn-stopping (DSH awaits stopping listeners with no host timeout
      // wrapper) and fold their findings into THIS single review-block steer,
      // so the lead writes review.md from evidence in hand — never from a
      // promise of "notices arriving shortly". Gate-blocks, weakened blocks,
      // advisory, and docs-only scopes steer without dispatching.
      let specialistLine = "";
      if (
        verdict.decision === "blocked" &&
        verdict.reason === "review" &&
        (state.config.profile === "standard" || state.config.profile === "strict") &&
        state.seams?.subagents === true &&
        !isDocsOnlyScope(scopeFiles)
      ) {
        // Briefs feed both the content-aware signature and every child
        // prompt: the same bytes identify the dispatch and instruct it.
        // Loaded with bounded concurrency (one small read per kind) and
        // the provider capability probed once per dispatch, not once per
        // child (plan 33 WP-12.3 batch setup).
        const briefTexts = await Promise.all(
          SPECIALIST_KINDS.map((kind) => loadSpecialistBrief(kind, state.directory)),
        );
        let spawnSeam: DshSubagents | undefined;
        try {
          spawnSeam = ctx.subagents;
        } catch {
          spawnSeam = undefined;
        }
        let structuredCapable = false;
        try {
          structuredCapable = spawnSeam?.getProvider("spawn")?.capabilities?.outputSchema === true;
        } catch {
          structuredCapable = false;
        }
        // Live revalidation (plan 33 WP-12.1): the signature fingerprints
        // current scope bytes, config, and briefs right now. Equality with
        // the last clean 3/3 completed round's key proves nothing drifted.
        const liveSignature = await computeSpecialistSignature({
          reason: "review",
          changedFiles: scopeFiles,
          directory: state.directory,
          generation: `${state.configMtime ?? "unmounted"}:${sessionID}`,
          reviewConfig: canonicalReviewConfig(state.config),
          briefTexts,
        });
        // Reuse when the live signature matches the last clean 3/3 completed
        // key (identical live scope already reviewed with findings in hand);
        // otherwise dispatch fresh.
        const storedSignature = dshDispatchedSignatures.get(sessionID);
        // A degraded `turn-` identity is stable across turns, so it never
        // reuses: without a real session header the key cannot prove the
        // last round belongs to this session.
        const reusableIdentity = !sessionID.startsWith("turn-");
        if (liveSignature === null || liveSignature !== storedSignature || !reusableIdentity) {
          const outcomes = await runSpecialistBatch({
            agent,
            sessionID,
            changedFiles: scopeFiles,
            gateSummary: message,
            signal,
            briefTexts,
            spawnSeam,
            structuredCapable,
          });
          const cleanRound =
            outcomes.length === SPECIALIST_KINDS.length &&
            outcomes.every((outcome) => outcome.clean);
          // Pin the reuse key only for a clean 3/3 completed round on a live
          // signal, and CLEAR any prior key on an incomplete round: keeping
          // an older K1 pinned after a failed drifted round would falsely
          // claim K1's findings were in the immediately preceding steer if
          // bytes later reverted to K1.
          if (liveSignature !== null && cleanRound && !isTurnAborted(signal)) {
            dshDispatchedSignatures.set(sessionID, liveSignature);
          } else {
            dshDispatchedSignatures.delete(sessionID);
          }
          if (outcomes.length > 0) {
            specialistLine =
              "\n\nSpecialist review (read-only odf-reviewer children — address each finding or " +
              "rebut it with evidence, then write the fresh review artifact. Entries asking for " +
              "inline review are NOT clean passes):\n" +
              outcomes.map((outcome) => outcome.line).join("\n");
          } else {
            specialistLine =
              "\n\nSpecialist dispatch seam unavailable — perform pattern-guardian, " +
              "style-enforcer, and code-reviewer checks inline and record them in the review artifact.";
          }
        } else {
          specialistLine =
            "\n\nSpecialist review already ran on these exact scope bytes — its findings are " +
            "in the preceding review-block feedback. Incorporate or rebut them with evidence and " +
            "refresh the review artifact; unchanged bytes do not earn a second battery.";
        }
      }
      // Blocked: prevent termination by steering the gate summary into the
      // same turn. This is DSH's behavioral equivalent of the original
      // framework's stop-hook `decision: block`: the host awaits listeners,
      // then re-reads its inbox, and non-empty next-step work means the turn
      // cannot close. `followup` is only a degraded fallback when steering
      // is unavailable. Budget exhaustion is already a core `standdown`
      // verdict (no steer) — the adapter never counts blocks itself.
      // Plain text: DSH renders raw HTML literally, so no `<details>`
      // wrapper — it would show as tag litter. Verbosity is addressed at
      // the source (core review messages), not with markup.
      // The steer carries the framework-owned source kind so DSH renders
      // it as a context notice (collapsed in Chat; the quiet analogue of
      // OpenCode's synthetic continuation) rather than a human prompt;
      // content and wake behavior are unchanged.
      const steerFull = `${steerText}${specialistLine}`;
      const followup = dshUserMessage(
        steerFull.trim() === ""
          ? "opencode-dev-framework completion gate blocked you from finishing."
          : steerFull,
        {
          kind: ODF_PLUGIN_ID,
          form: "notice",
          summary: gateNoticeSummary(verdict),
        },
      );
      try {
        // Single abort check immediately before steering: an abort landing
        // between gate evaluation and this line must not wake a new turn
        // with stale feedback (host `send` reroutes waking input after
        // abort). Nothing that touches the inbox runs between check and
        // steer, so the window is closed. The log keeps the evidence.
        if (signal?.aborted === true) {
          await safeLog(
            state,
            "debug",
            "turn-stopping gate blocked but turn aborted; steer dropped",
            {
              sessionID,
            },
          );
        } else if (typeof agent.steer === "function") {
          agent.steer(followup);
        } else if (typeof agent.followup === "function") {
          agent.followup(followup);
        } else {
          await safeLog(
            state,
            "warn",
            "turn-stopping blocked but agent has no steer/followup seam",
          );
        }
      } catch (error) {
        await safeLog(
          state,
          "warn",
          `turn-stopping steer failed (seam gap): ${(error as Error)?.message ?? error}`,
        );
      }
    } catch (error) {
      await safeLog(state, "warn", `turn-stopping error: ${(error as Error)?.message ?? error}`);
    }
  });

  ctx.commands.register({
    name: "df-status",
    description:
      "Show opencode-dev-framework gate status (profile, config, enforcement level) plus session continuity.",
    handler: async (invocation) => {
      // Continuity is session-scoped and the invoking agent names the
      // session; without an invocation there is nothing to assess.
      const agent = invocation?.agent as DshAgent | undefined;
      const continuity: ContinuityState =
        agent === undefined ? "unknown" : await ensureContinuity(sessionOf(agent, undefined));
      return {
        kind: "success",
        text: `${renderStatus(state.config, state, {
          formatOwner: DSH_FORMAT_OWNER,
        })}\n\n${renderContinuity(continuity)}`,
      };
    },
  });

  // Runtime snapshot: hook registration, gate continuation posture, and
  // template drift — the console-text shape of the TUI `/df-runtime`
  // modal (a DSH host has no dialog surface; the text IS the surface).
  // The snapshot is stamped by `apply()` ("armed") and refreshed by every
  // turn-stopping evaluation; absent until the first stamp lands.
  ctx.commands.register({
    name: "df-runtime",
    description:
      "Show plugin version and live hook/gate runtime state (hook registration, continuation posture, template drift).",
    handler: async () => {
      try {
        await reloadConfigIfChanged(state);
        const snapshot = await readRuntimeStatus(state.directory);
        return { kind: "success", text: renderRuntimeStatus(snapshot) };
      } catch (error) {
        return { kind: "error", text: `df-runtime failed: ${(error as Error)?.message ?? error}` };
      }
    },
  });

  // Command list: the `renderHelp` text is the DSH surface where the
  // OpenCode TUI would render the `/df-help` modal.
  ctx.commands.register({
    name: "df-help",
    description: "List the opencode-dev-framework commands.",
    handler: () => ({ kind: "success", text: renderHelp() }),
  });

  // Verified goal: availability check + pure verified-objective build, then
  // delegate to the host goal service (`ctx.goals.create`, the DSH-native
  // equivalent of opencode's `session.command` delegation). Same contract
  // as opencode's `/df-goal`: blocking profile required, native goal
  // required, objective wrapped exactly once, no unverified fallback.
  ctx.commands.register({
    name: "df-goal",
    description:
      "Start a verified native goal: appends a dev_framework_verify contract to the objective and creates the host goal exactly once. Requires native /goal, a blocking profile, and at least one configured completion check.",
    input: { hint: "<objective>" },
    handler: async (invocation) => {
      try {
        invocation.signal?.throwIfAborted();
        await reloadConfigIfChanged(state);
        const objective = invocation.rawInput.trim();
        let nativeGoalAvailable = false;
        try {
          // Core tolerates bare-array and `{data: [...]}`-wrapped
          // listings alike; anything unrecognized fails closed.
          nativeGoalAvailable =
            typeof ctx.commands.list === "function"
              ? isNativeGoalListed(await ctx.commands.list(invocation.agent))
              : false;
        } catch {
          nativeGoalAvailable = false;
        }
        const availability = checkGoalAvailability(state.config, nativeGoalAvailable);
        if (!availability.ok) {
          return { kind: "error", text: availability.error };
        }
        const built = buildVerifiedObjective(objective);
        if (!built.ok) {
          return { kind: "error", text: built.error };
        }
        // The host throws on reading a non-injected service, so the
        // read itself is guarded (same as the agent-tool registration).
        // The service object (not the bare method) is captured so the
        // `create` call keeps its receiver.
        let goals: DshGoals | undefined;
        try {
          goals = ctx.goals;
        } catch {
          goals = undefined;
        }
        if (typeof goals?.create !== "function") {
          return {
            kind: "error",
            text: "Cannot start a verified goal: the host goal service is not available on this core. Run the objective without verification where a goal service exists.",
          };
        }
        await goals.create(invocation.agent, { objective: built.text });
        return {
          kind: "success",
          text:
            `Verified goal created via native /goal${built.alreadyWrapped ? " (objective already wrapped, reused verbatim)" : ""}.\n` +
            `Objective (with verification contract):\n${built.text}`,
        };
      } catch (error) {
        return { kind: "error", text: `df-goal failed: ${(error as Error)?.message ?? error}` };
      }
    },
  });

  // Ignore hotlist: session-scoped gate skips with an explicit path to
  // permanence. Bare patterns add for this session; -s stores to
  // gate.ignore; -l lists both sources; -r drops session patterns.
  ctx.commands.register({
    name: "df-ignore",
    description:
      "Add glob patterns to the completion-gate ignore hotlist (session-scoped; -s stores to gate.ignore, -l lists, -r removes).",
    input: {
      hint: "[patterns] [-s|--store] [-l|--list] [-r|--remove ...] (removals are session-only)",
    },
    handler: async (invocation) => {
      try {
        await reloadConfigIfChanged(state);
        let parsed: DfIgnoreArgs;
        try {
          parsed = parseIgnoreArgs(invocation.rawInput);
        } catch (error) {
          return { kind: "error", text: (error as Error).message };
        }
        const result = await dfIgnore(state.directory, state.sessionIgnores, state.config, parsed);
        if (parsed.store) {
          clearConfigCache();
          state.config = loadConfig(state.directory);
        }
        return { kind: "success", text: result.message };
      } catch (error) {
        return { kind: "error", text: `df-ignore failed: ${(error as Error)?.message ?? error}` };
      }
    },
  });

  // On-demand gate: same full completion contract as the turn-stopping gate,
  // run when asked instead of at the boundary. Fills the slot the missing
  // TUI `/df-verify` leaves on DSH.
  ctx.commands.register({
    name: "df-verify",
    description:
      "Run the full completion gate on demand (typecheck, tests, lint, review state) and report PASS/FAIL. Side-effect-free: never retries, never steers.",
    handler: async (invocation) => {
      try {
        await reloadConfigIfChanged(state);
        // The command invocation carries the turn's abort signal: a
        // mid-verify abort reports FAIL (cancelled) instead of running
        // detached. No entry throwIfAborted here — verifyGate's own abort
        // exits produce the verdict-shaped summary, not a thrown error.
        const result = await verifyGate(
          run,
          state.directory,
          state.config,
          state.tracker.getChangedFiles(),
          state.sessionIgnores,
          invocation.signal,
          sessionVerifyCache(state),
        );
        return { kind: "success", text: result.summary };
      } catch (error) {
        return { kind: "error", text: `df-verify failed: ${(error as Error)?.message ?? error}` };
      }
    },
  });

  // Baseline: same shared core as the TUI `/df-baseline` modal and
  // `bin/df baseline`. Print-first like the shell command: bare prints
  // proposed entries, `--write` merges, `--prune` removes stale ones.
  ctx.commands.register({
    name: "df-baseline",
    description:
      "Show, write, or prune the accepted-failures baseline (print proposed entries; --write merges them into the baseline file; --prune removes stale entries).",
    input: { hint: "[--write|--prune]" },
    handler: async (invocation) => {
      try {
        await reloadConfigIfChanged(state);
        let action: BaselineAction;
        try {
          action = parseBaselineArgs(invocation.rawInput.trim());
        } catch (error) {
          return { kind: "error", text: (error as Error).message };
        }
        const result = await runBaselineCommand({
          directory: state.directory,
          run,
          action,
          signal: invocation.signal,
        });
        return { kind: result.isError ? "error" : "success", text: result.text };
      } catch (error) {
        return { kind: "error", text: `df-baseline failed: ${(error as Error)?.message ?? error}` };
      }
    },
  });

  // Profile switch: same `changeProfile` core as the TUI modal and the
  // `dev_framework_set_profile` custom tool on OpenCode. The adapter
  // picks the new profile up on the next tool call / gate run.
  ctx.commands.register({
    name: "df-profile",
    description: "Change the enforcement profile (off, advisory, standard, strict).",
    input: { hint: "<off|advisory|standard|strict>" },
    handler: async (invocation) => {
      try {
        const raw = invocation.rawInput.trim().toLowerCase();
        if (raw !== "off" && raw !== "advisory" && raw !== "standard" && raw !== "strict") {
          return {
            kind: "error",
            text: `Unknown profile "${invocation.rawInput.trim()}". Use one of: off, advisory, standard, strict.`,
          };
        }
        await reloadConfigIfChanged(state);
        const text = await changeProfile(state.directory, raw);
        return { kind: "success", text };
      } catch (error) {
        return { kind: "error", text: `df-profile failed: ${(error as Error)?.message ?? error}` };
      }
    },
  });

  // Project setup: deterministic half in code (scaffold templates,
  // detected config, trial-run, wizard brief), judgment half handed to
  // the agent via `followup` — the DSH-native shape of opencode's
  // `session.prompt` handoff (same pattern as operator-memory's
  // `operator-project-init`). Safe to re-run; reports status when
  // already configured.
  ctx.commands.register({
    name: "df-init",
    description:
      "Set up opencode-dev-framework for the current project: scaffold templates, write the detected config, trial-run it, and hand the brief to the agent. Safe to re-run; reports status when already configured.",
    handler: async (invocation) => {
      try {
        invocation.signal?.throwIfAborted();
        await reloadConfigIfChanged(state);
        const delivered = await runInitCommand({
          directory: state.directory,
          run,
          delivery: undefined,
          // Setup intent: the scaffold must leave the agent able to load
          // the shipped skills through the host `skill` tool, so mirror
          // them into a scanned root and word the brief for host-native
          // tools (`skill` + `ask_user_question`).
          skillMirrorRoot: DSH_SKILL_ROOTS[0],
          skillAccess: "tool",
          checkAlive: () => invocation.signal?.throwIfAborted(),
          reload: () => forceReloadHookConfig(state),
          deliver: async (text) => {
            // Receiver-preserving method call: a bare-function
            // extraction would drop a `this`-dependent host
            // implementation (same class as the tools.register fix).
            const agent = invocation.agent;
            if (typeof agent.followup !== "function") {
              // Core converts a delivery throw into a precise
              // scaffold-succeeded-but-handoff-failed error (init.ts).
              throw new Error(
                "df-init: the host agent has no followup seam; setup brief could not be handed off",
              );
            }
            agent.followup(dshUserMessage(text));
          },
          note: async (level, message, extra) => {
            await safeLog(state, level, message, extra);
          },
        });
        if (!delivered) {
          return { kind: "success", text: "df-init: project already configured and clean." };
        }
        return {
          kind: "success",
          text: "df-init: scaffold complete; setup brief handed to the session.",
        };
      } catch (error) {
        return { kind: "error", text: `df-init failed: ${(error as Error)?.message ?? error}` };
      }
    },
  });

  // Producer init commands — server-side `/df-init-*` through
  // `ctx.commands.register`, with a `followup` handoff instead of
  // OpenCode's `session.prompt`. Unconditional registration (plan
  // 53): the flows live in the companion and hosts may load plugins
  // concurrently, so a setup-time presence check races the
  // companion's import side effect. The flow is resolved at invoke
  // time instead — long after every plugin has loaded — and an
  // absent flow delivers the core miss refusal (names the label,
  // writes nothing). One registrar for all four flows (review batch
  // E, following the Pi adapter's factored shape): the per-flow
  // remainder is the command name and description.
  const registerProducerInitCommand = (spec: {
    kind: "semgrep" | "tsc" | "eslint" | "manual";
    description: string;
  }): void => {
    const commandName = `df-init-${spec.kind}`;
    ctx.commands.register({
      name: commandName,
      description: spec.description,
      handler: async (invocation) => {
        try {
          invocation.signal?.throwIfAborted();
          await reloadConfigIfChanged(state);
          const initDeps: Omit<ProducerInitCommandDeps, "refresh"> = {
            directory: state.directory,
            run,
            delivery: undefined,
            signal: invocation.signal,
            checkAlive: () => invocation.signal?.throwIfAborted(),
            reload: () => forceReloadHookConfig(state),
            deliver: async (text) => {
              // Receiver-preserving method call: a bare-function
              // extraction would drop a `this`-dependent host
              // implementation (same class as the tools.register fix).
              const agent = invocation.agent;
              if (typeof agent.followup !== "function") {
                throw new Error(
                  `${commandName}: the host agent has no followup seam; setup report could not be handed off`,
                );
              }
              agent.followup(dshUserMessage(text));
            },
            note: async (level, message, extra) => {
              await safeLog(state, level, message, extra);
            },
          };
          // Invoke-time flow resolution (plan 53): setup cannot know
          // whether the companion has loaded yet, but an invocation
          // runs long after every plugin has loaded, so this read is
          // the capability check. Absent flow → the core miss refusal
          // through the normal handoff.
          const flow = getInitFlow(spec.kind);
          if (flow === undefined) {
            void safeLog(
              state,
              "info",
              `${commandName} unavailable: no ${spec.kind} init flow is registered`,
            );
            await runMissingInitFlowCommand(commandName, spec.kind, initDeps);
            return {
              kind: "success",
              text: `${commandName}: no ${spec.kind} init flow is registered — Nothing written.`,
            };
          }
          const parsed = flow.parseArgs(invocation.rawInput);
          const delivered = await flow.runCommand({
            ...initDeps,
            refresh: parsed.refresh,
            ...(parsed.manual !== undefined ? { manual: parsed.manual } : {}),
          });
          if (!delivered) {
            return { kind: "success", text: `${commandName}: already wired or nothing to do.` };
          }
          return {
            kind: "success",
            text: `${commandName}: wiring complete; setup report handed to the session.`,
          };
        } catch (error) {
          return {
            kind: "error",
            text: `${commandName} failed: ${(error as Error)?.message ?? error}`,
          };
        }
      },
    });
  };

  registerProducerInitCommand({
    kind: "semgrep",
    description:
      "Wire a Semgrep findings producer into .dev-framework.yml: check preconditions, trial-run the producer, write the attribution block (active or inert), and hand the report to the agent. Safe to re-run; reports status when already wired. --refresh re-syncs a wired block (re-detect local rules, rewrite check/producer in place).",
  });
  registerProducerInitCommand({
    kind: "tsc",
    description:
      "Wire a tsc findings producer into .dev-framework.yml: check preconditions, trial-run the producer, write the attribution block (active or inert), and hand the report to the agent. Safe to re-run; reports status when already wired. --refresh re-syncs a wired block (re-detect tsconfig/prefix, rewrite check/producer in place).",
  });
  registerProducerInitCommand({
    kind: "eslint",
    description:
      "Wire an ESLint findings producer into .dev-framework.yml: check preconditions, trial-run the producer, write the attribution block (active or inert), and hand the report to the agent. Safe to re-run; reports status when already wired. --refresh re-syncs a wired block (re-detect config/prefix, rewrite check/producer in place).",
  });
  registerProducerInitCommand({
    kind: "manual",
    description:
      'Wire a manually declared attribution entry into .dev-framework.yml: trial-run the declared producer through its declared translator, write the attribution block (active or inert), and hand the report to the agent. Declare with --check "..." --producer "..." --format <key> [--scope <dir>]. Safe to re-run; reports status when already wired. --refresh re-syncs from the re-declared quadruple.',
  });

  // Template refresh — server-side `/df-update` through
  // `ctx.commands.register`. Mirrors opencode's `/df-update` with a
  // `followup` handoff instead of `session.prompt`. The command applies
  // drift server-side and hands back the report — the invocation is the
  // consent.
  ctx.commands.register({
    name: "df-update",
    description:
      "Apply all template drift between the deployed project files and the shipped set now; hands the report to the agent. Backs up overwritten files first; safe to re-run.",
    handler: async (invocation) => {
      try {
        invocation.signal?.throwIfAborted();
        await reloadConfigIfChanged(state);
        const delivered = await runUpdateCommand({
          directory: state.directory,
          delivery: undefined,
          // The init-time mirror is maintained, not fire-and-forget: a
          // missing or edited-out-of-sync skill copy reads as drift.
          skillMirrorRoot: DSH_SKILL_ROOTS[0],
          exclude: state.config.update.exclude,
          checkAlive: () => invocation.signal?.throwIfAborted(),
          deliver: async (text) => {
            // Receiver-preserving method call: a bare-function
            // extraction would drop a `this`-dependent host
            // implementation (same class as the tools.register fix).
            const agent = invocation.agent;
            if (typeof agent.followup !== "function") {
              // Core converts a delivery throw into a precise
              // applied-but-report-failed error (update.ts).
              throw new Error(
                "df-update: the host agent has no followup seam; update report could not be delivered",
              );
            }
            agent.followup(dshUserMessage(text));
          },
        });
        if (!delivered) {
          return { kind: "success", text: "df-update: templates current, nothing to do." };
        }
        return {
          kind: "success",
          text: "df-update: drift applied; report handed to the session.",
        };
      } catch (error) {
        return { kind: "error", text: `df-update failed: ${(error as Error)?.message ?? error}` };
      }
    },
  });

  // Agent-invokable tools: the same `dev_framework_*` tools the
  // OpenCode adapter installs (verify, profile, status, init, update,
  // runtime), over the same core functions. Definitions
  // are plain objects in the host's compiled `defineTool` shape (JSON
  // Schema parameters, canonical string value schema with a text
  // renderer) — see `DshToolDefinition`. Each registration is isolated:
  // a host that rejects one definition still gets the rest.
  registerDshTool(ctx, state, {
    name: "dev_framework_verify",
    description:
      "Run the full opencode-dev-framework completion contract now (typecheck, tests, changed-file lint, peer-review state) and return the summary. The first line is DEV_FRAMEWORK_VERDICT: PASS or FAIL, reporting the raw inspection outcome. Use for a mid-session gate check without waiting for turn-stopping; unlike the gate this never steers, it only reports.",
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
    isConcurrencySafe: () => true,
    execute: async (input: unknown, signal?: AbortSignal) => {
      const args = input as { directory?: string };
      const targetDir = args.directory ?? state.directory;
      const liveState = getActiveState();
      const live = liveState !== null && liveState.directory === targetDir ? liveState : null;
      const own = state.directory === targetDir ? state : null;
      const holder = live ?? own;
      // Live tracker's changed files beat the empty default: a mid-session
      // verify scopes `changed` steps to real edits (mirror of opencode).
      const cfg = holder?.config ?? loadConfig(targetDir);
      const changed = holder !== null ? holder.tracker.getChangedFiles() : [];
      // Forwarded only when the host attaches a signal to the tool
      // execution (see registerDshTool); otherwise runs detached.
      const { summary } = await verifyGate(
        run,
        targetDir,
        cfg,
        changed,
        holder?.sessionIgnores ?? [],
        signal,
        holder ? sessionVerifyCache(holder) : undefined,
      );
      return summary;
    },
  });

  registerDshTool(ctx, state, {
    name: "dev_framework_set_profile",
    description:
      "Change the opencode-dev-framework profile (off, advisory, standard, strict) for the current project and apply it immediately.",
    parameters: {
      type: "object",
      properties: {
        profile: {
          type: "string",
          description: "New profile: off, advisory, standard, or strict",
        },
        directory: {
          type: "string",
          description: "Project directory (defaults to current project)",
        },
      },
      required: ["profile"],
      additionalProperties: false,
    },
    execute: async (input: unknown) => {
      const args = input as { profile: string; directory?: string };
      const targetDir = args.directory ?? state.directory;
      const profile = args.profile.trim().toLowerCase();
      const valid = ["off", "advisory", "standard", "strict"] as const;
      if (!(valid as readonly string[]).includes(profile)) {
        return `Invalid profile "${args.profile}". Valid values: ${valid.join(", ")}.`;
      }
      const message = await changeProfile(targetDir, profile as Profile);
      clearConfigCache();
      const newConfig = loadConfig(targetDir);
      const { constitution: newConstitution } = await loadConstitution(newConfig, targetDir);
      if (state.directory === targetDir) {
        state.config = newConfig;
        state.constitution = newConstitution;
      }
      const liveState = getActiveState();
      if (liveState !== null && liveState !== state && liveState.directory === targetDir) {
        liveState.config = newConfig;
        liveState.constitution = newConstitution;
      }
      return `${message} Change applied immediately.`;
    },
  });

  registerDshTool(ctx, state, {
    name: "dev_framework_ignore",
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
    execute: async (input: unknown) => {
      const validated = parseIgnoreToolInput(input);
      if (!validated.ok) return validated.error;
      const { directory: requestedDirectory, ...parsed } = validated.args;
      const targetDir = requestedDirectory ?? state.directory;
      const liveState = getActiveState();
      const live = liveState !== null && liveState.directory === targetDir ? liveState : null;
      const own = state.directory === targetDir ? state : null;
      const holder = live ?? own;
      if (holder === null && parsed.patterns.length > 0 && !parsed.store) {
        return (
          `No live session for ${targetDir}: session ignores have nowhere to live. ` +
          `Re-run with store:true to persist to gate.ignore instead.`
        );
      }
      const sessionIgnores = holder?.sessionIgnores ?? [];
      const cfg = holder?.config ?? loadConfig(targetDir);
      const result = await dfIgnore(targetDir, sessionIgnores, cfg, parsed);
      if (parsed.store) {
        clearConfigCache();
        const newConfig = loadConfig(targetDir);
        if (state.directory === targetDir) {
          state.config = newConfig;
        }
        if (live !== null && live !== state) {
          live.config = newConfig;
        }
      }
      let message = result.message;
      if (holder === null && result.added.length > 0) {
        message += ` (No live session for ${targetDir}: kept in config only.)`;
      }
      return message;
    },
  });

  registerDshTool(ctx, state, {
    name: "dev_framework_status",
    description:
      "Show the current opencode-dev-framework state for the project: active profile, guardrails, completion gate, on-edit behavior, tracked changed files, and block counts.",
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
    isConcurrencySafe: () => true,
    execute: async (input: unknown) => {
      const args = input as { directory?: string };
      const targetDir = args.directory ?? state.directory;
      const liveState = getActiveState();
      const live = liveState !== null && liveState.directory === targetDir ? liveState : null;
      const own = state.directory === targetDir ? state : null;
      const holder = live ?? own;
      const cfg = holder?.config ?? loadConfig(targetDir);
      // Nullable like the OpenCode tool: a foreign directory renders
      // config-only instead of misattributing our tracker data to it.
      return renderStatus(cfg, holder, {
        formatOwner: DSH_FORMAT_OWNER,
      });
    },
  });

  registerDshTool(ctx, state, {
    name: "dev_framework_init",
    description:
      "Scaffold opencode-dev-framework project files (agents, skills, commands, default config) into the current project, mirroring skills into the host-scanned skill root. Missing files are created; existing files are skipped unless overwrite is true. With wizard:true, appends a wizard brief (detection, trial-run, Makefile targets, open questions) when the scaffold changed anything, or a status note when already configured.",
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
          description: "Append a wizard brief for agent-led handoff to the project-config skill",
        },
      },
      additionalProperties: false,
    },
    execute: async (input: unknown) => {
      const args = input as { directory?: string; overwrite?: boolean; wizard?: boolean };
      const targetDir = args.directory ?? state.directory;
      const scaffold = await runInitScaffold(targetDir, run, {
        wizard: args.wizard,
        overwrite: args.overwrite,
        // Same kick-start contract as the `df-init` command: the agent
        // must be able to load the skills through the host `skill` tool.
        skillMirrorRoot: DSH_SKILL_ROOTS[0],
      });
      return scaffoldReportLines(scaffold, targetDir).join("\n");
    },
  });

  registerDshTool(ctx, state, {
    name: "dev_framework_update",
    description:
      "Apply all opencode-dev-framework template drift now (the call is the consent — no approval rounds): back up overwritten files to .dev-framework/backup/ (single backup, replaced each run), refresh every drifted bundled template and host-scanned skill mirror copy, respect update.exclude, and report. Use when the setup may be stale; one call does the whole update.",
    parameters: {
      type: "object",
      properties: {
        directory: {
          type: "string",
          description: "Target project directory (defaults to current project)",
        },
      },
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
    execute: async (input: unknown) => {
      const args = input as { directory?: string };
      const targetDir = args.directory ?? state.directory;
      const liveState = getActiveState();
      const live = liveState !== null && liveState.directory === targetDir ? liveState : null;
      const own = state.directory === targetDir ? state : null;
      const holder = live ?? own;
      const cfg = holder?.config ?? loadConfig(targetDir);
      const { applyAllTemplateUpdates } = await import("../../core/update.js");
      const { result, report } = await applyAllTemplateUpdates(
        targetDir,
        DSH_SKILL_ROOTS[0],
        cfg.update.exclude,
      );
      for (const file of result.applied) {
        holder?.tracker.add(file, targetDir);
      }
      return report;
    },
  });

  registerDshTool(ctx, state, {
    name: "dev_framework_runtime",
    description:
      "Show the live framework runtime snapshot for the project (hook registration, gate continuation posture, template drift). Read-only; use to inspect gate state mid-session.",
    parameters: {
      type: "object",
      properties: {
        directory: {
          type: "string",
          description: "Target project directory (defaults to current project)",
        },
      },
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
    execute: async (input: unknown) => {
      const args = input as { directory?: string };
      const targetDir = args.directory ?? state.directory;
      const snapshot = await readRuntimeStatus(targetDir);
      return renderRuntimeStatus(snapshot);
    },
  });

  // Dispose: clear the singleton only when it is still ours — a newer
  // apply() may already have replaced it (reload race). The constitution
  // section is disposed unconditionally: it belongs to this mount, and a
  // re-apply registers its own (same name: latest wins while both live, so
  // a leaked registration would shadow nothing but never retire either).
  // Combined with the per-listener entry guards above (which `ctx.on`
  // cannot provide via unregistration), a torn-down mount fails open on
  // new events and never double-enforces. Short-lived calls admitted
  // before teardown (pre/post guards, pre-step) complete under their
  // admitted generation; a turn-stopping gate that settles after teardown
  // drops its stamp, spawn, and steer at the post-gate generation re-check
  // instead.
  return async () => {
    try {
      disposeConstitutionSection?.();
    } catch {
      // Best-effort: a throwing disposer must not break teardown.
    }
    if (getActiveState() === state) {
      setActiveState(null);
    }
    // Drain in-flight runtime snapshot writes (the mount stamp is
    // fire-and-forget) so callers removing the project dir after awaiting
    // dispose never race a landing mkdir/writeFile. Sync callers that do
    // not await still get immediate ownership/section cleanup above.
    await drainRuntimeStatusWrites(state.directory);
  };
}
