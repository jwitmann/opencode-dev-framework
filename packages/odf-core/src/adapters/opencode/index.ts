/**
 * opencode-dev-framework V2 plugin entry point.
 *
 * V2 framework (opencode v2): Plugin.define({ id, setup(ctx) })
 * - ctx.session.hook("context"/"compaction", ...) -> constitution injection
 * - ctx.permission.hook("evaluate", ...) -> native permission layer (Phase 25;
 *   enforcing mapper; sole guardrail backstop for Code Mode `file()`/`Bun` writes)
 * - ctx.tool.hook("execute.before", ...) -> guardrails (backstop from Phase 25)
 * - ctx.tool.hook("execute.after", ...) -> per-edit lint + change tracking
 *   (covers `edit`/`write`/`patch`; `filesystem.changed` is a best-effort
 *   fallback only — core emits it for `.git/HEAD` and `fs.watch` targets, not
 *   ordinary tool edits)
 * - ctx.event.subscribe({ types }) -> session.created/deleted bookkeeping,
 *   user-interrupt gate abort (`session.execution.interrupted`), and gate
 *   enforcement net on `session.execution.succeeded` (real v2 terminal event;
 *   `session.idle`/`session.status` never published on v2 bus)
 * - ctx.tool.transform(...) -> custom tools
 * - ctx.command.transform(...) -> server-side `/df-goal` verified-goal
 *   wrapper (thin adapter delegating to native `/goal`; see src/core/goal.ts)
 * - ctx.command.transform(...) -> server-side `/df-init` project setup
 *   (deterministic scaffold in code, handoff back via session.prompt;
 *   see src/core/init.ts)
 * - ctx.command.transform(...) -> server-side `/df-update` template update
 *   (backup, apply all drift, report via session.prompt; see src/core/update.ts)
 *
 * Gate enforcement: no synchronous pre-stop veto. On `experimental.idle`
 * (same execution) we run the gate and if it fails inside budget we admit
 * `ctx.session.synthetic({ sessionID, text: stoppingMessage })` — the
 * continuation runs before the session goes idle (see
 * docs/plans/12-idle-hook-cutover.md). While own subagent/codemode jobs are
 * still running (`event.background`) we defer so their completion wakes the
 * session first, and a user interrupt (`session.execution.interrupted`)
 * aborts in-flight gate evaluation and blocks post-interrupt continuation.
 * State is tracked per Location (`location-state.ts`), never one global.
 */

import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Plugin } from "@opencode/plugin";
import type { Context } from "@opencode/plugin/promise/plugin";
import {
  getInitFlow,
  type ProducerInitCommandDeps,
  runMissingInitFlowCommand,
} from "../../core/attribution.js";
import { createBlockStore, createStuckSnapshotStore } from "../../core/block-store.js";
import { isPathWithin, normalizeProjectPath, toAbsolutePath } from "../../core/command-utils.js";
import { CONFIG_FILE_PRECEDENCE, loadConfig } from "../../core/config.js";
import { createChangedFileTracker } from "../../core/gate.js";
import type { GoalDelegate } from "../../core/goal.js";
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
import { runCommand } from "../../core/host.js";
import { createLintLimiter } from "../../core/lint.js";
import { createLogger } from "../../core/logger.js";
import { PREFLIGHT_ARTIFACT_REL, PREFLIGHT_RELS } from "../../core/paths.js";
import {
  checkToolCall,
  decideFileGuard,
  extractCommand,
  extractFilePaths,
  extractRedirectTargets,
  FILE_TOOLS,
  guardErrorDecision,
  SHELL_TOOLS,
  toPermissionGuard,
} from "../../core/protect.js";
import {
  clearSessionDirectory,
  hasSeenSessionStart,
  markSessionStartSeen,
  primeChildSessionDutyExempt,
  resolveChildSession,
} from "../../core/registry.js";
import { findRosterIndex, renderDutyRoster, rosterPresent } from "../../core/roster.js";
import { constitutionPresent, loadConstitution } from "../../core/rules.js";
import {
  actOnVerdict,
  forceReloadHookConfig,
  type HookState,
  reloadConfigIfChanged,
  runCompletion,
  runPerEditLint,
  safeLog,
  setFallbackLog,
  stampIdleHandled,
  stampRuntimeStatus,
  wasIdleHandledRecently,
} from "../../core/run-hooks.js";
import type { IdleHookVia } from "../../core/runtime-status.js";
import { drainRuntimeStatusWrites } from "../../core/runtime-status.js";
import {
  clearSessionActivity,
  markSessionCreated,
  markSessionToolStarted,
  type SessionToolEffect,
} from "../../core/session-activity.js";
import type { ResolvedConfig } from "../../core/types.js";
import { checkTemplateUpdates, driftMentionLine } from "../../core/update.js";
import { snapshotEnforceable } from "../../core/weakening.js";
import {
  findLiveStateForDirectory,
  getLocationState,
  isLiveLocationState,
  liveStatesForDirectory,
  openCodeLocationKey,
  registerLocationState,
  releaseLocationState,
  resolveOpenCodeProjectDirectory,
} from "./location-state.js";
import { OdfNotifications, type OdfToast } from "./notifications.js";
import { hasSideThreadToolsMarker } from "./side-session.js";

/**
 * Build the host session lookup for child detection, defensively: older
 * cores (and stub contexts in tests) may not expose `session.get`, in
 * which case every session reads as top-level and behavior is unchanged.
 * The lookup is cached per sessionID inside `resolveChildSession`, so the
 * steady state pays one walk per session lifetime.
 */
function childSessionGetter(
  ctx: Context,
): ((id: string) => Promise<{ parentID?: string | null }>) | undefined {
  const session = ctx.session as unknown as {
    get: (input: { sessionID: string }) => Promise<{ parentID?: string | null }>;
  };
  if (typeof session.get !== "function") return undefined;
  // Called as a method so the receiver is preserved (a detached `get`
  // could throw on `this`-dependent adapters and fail open to top-level).
  return (id: string) => session.get({ sessionID: id });
}

// Helpers to normalize V2 event shapes (data vs properties vs direct)
function getEventSessionID(event: unknown): string | undefined {
  const e = event as Record<string, unknown>;
  // try common locations
  if (typeof e.sessionID === "string") return e.sessionID;
  const data = (e.data ?? e.properties ?? e.payload) as Record<string, unknown> | undefined;
  if (data && typeof data.sessionID === "string") return data.sessionID;
  if (data && typeof data.session_id === "string") return data.session_id as string;
  const info = data?.info ?? data?.session;
  if (info && typeof (info as Record<string, unknown>).id === "string") {
    return (info as Record<string, unknown>).id as string;
  }
  // session.status carries sessionID at data.sessionID
  if (e.properties && typeof (e.properties as Record<string, unknown>).sessionID === "string") {
    return (e.properties as Record<string, unknown>).sessionID as string;
  }
  return undefined;
}

function getEventFilePath(event: unknown): string | undefined {
  const e = event as Record<string, unknown>;
  const data = (e.data ?? e.properties ?? e.payload) as Record<string, unknown> | undefined;
  if (data && typeof data.file === "string") return data.file;
  if (data && typeof data.filePath === "string") return data.filePath as string;
  if (typeof e.file === "string") return e.file as string;
  return undefined;
}

function isIdleEvent(event: { type: string; data?: unknown; properties?: unknown }): boolean {
  // Real OpenCode v2 settled-execution terminal event (published when drain
  // completes without admitted continuation input). `session.idle` and
  // `session.status` schemas remain in the server manifest for compatibility
  // but core never publishes them (verified 2.6.0..2.7.0..dev 2026-12-31).
  if (event.type === "session.execution.succeeded") return true;
  if (event.type === "session.idle") return true;
  if (event.type === "session.status") {
    const d = (event as { data?: { status?: { type?: string } | string } }).data;
    const p = (event as { properties?: { status?: { type?: string } | string } }).properties;
    if (typeof d?.status === "string") return d.status === "idle";
    if (typeof p?.status === "string") return p.status === "idle";
    const statusType = d?.status?.type ?? (p?.status as { type?: string } | undefined)?.type;
    return statusType === "idle";
  }
  return false;
}

function isFilesystemChangedEvent(type: string): boolean {
  // Only `filesystem.changed` is public on the server bus; `file.edited` is V1
  // non-public and `file.changed` does not exist upstream.
  return type === "filesystem.changed";
}

function isSessionDeletedEvent(type: string): boolean {
  return type === "session.deleted";
}

function isSessionCreatedEvent(type: string): boolean {
  return type === "session.created";
}

/**
 * Background kinds owned by this session whose completion wakes this session
 * with a notice and re-fires `experimental.idle` (upstream `SessionIdle` JSDoc
 * and `plugin/goal.ts` idle deferral rule): subagent, image, video, codemode.
 * Background shells are intentionally NOT deferred on (a dev server may run
 * indefinitely; upstream shows them to `/goal` rather than waiting), and
 * descendant-owned work wakes its own parent, not this session.
 */
const IDLE_BLOCKING_BACKGROUND_KINDS = new Set(["subagent", "image", "video", "codemode"]);

function hasOwnBlockingBackground(background: unknown, sessionID: string): boolean {
  if (!Array.isArray(background)) return false;
  return background.some((work) => {
    if (work === null || typeof work !== "object") return false;
    const w = work as { kind?: unknown; sessionID?: unknown };
    return (
      typeof w.kind === "string" &&
      IDLE_BLOCKING_BACKGROUND_KINDS.has(w.kind) &&
      w.sessionID === sessionID
    );
  });
}

/**
 * Event types requested from `ctx.event.subscribe({ types })`. Every entry is
 * in `EventManifest.Server` so host `bus.subscribe` subscribes typed PubSubs
 * (filtering at the bus before our queue, instead of buffering every
 * `session.text.delta` in an unbounded PubSub during long gate runs).
 */
const GATE_EVENT_SUBSCRIBE_TYPES = [
  "session.created",
  "session.deleted",
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.idle",
  "session.status",
  "filesystem.changed",
] as const;

const NEUTRAL_SESSION_TOOLS = new Set([
  "read",
  "grep",
  "glob",
  "list",
  "ls",
  "webfetch",
  "websearch",
  "todoread",
  "todowrite",
  "question",
  "skill",
  "dev_framework_status",
  "dev_framework_runtime",
  "dev_framework_verify",
  "dev_framework_init",
  "dev_framework_set_profile",
  "dev_framework_update",
  "dev_framework_ignore",
]);

/** Shell, delegation, and unknown tools remain uncertain; no command-string guesses. */
function sessionToolEffect(toolName: string): SessionToolEffect {
  if (FILE_TOOLS.has(toolName)) return "mutating";
  return NEUTRAL_SESSION_TOOLS.has(toolName) ? "neutral" : "unknown";
}

/** Logging must never reject into the host (a rejected Promise hook becomes an Effect defect that fails the step). */
async function safeLogQuietly(
  state: HookState | null,
  level: Parameters<typeof safeLog>[1],
  message: string,
  extra?: Record<string, unknown>,
): Promise<void> {
  try {
    await safeLog(state, level, message, extra);
  } catch {
    // best-effort only — never throw from logging
  }
}

/**
 * True when `resource` (relative to the session's Location directory) resolves
 * to an existing directory under `base`.
 */
function resolvesToDirectory(resource: string, base: string): boolean {
  try {
    return statSync(toAbsolutePath(resource, base)).isDirectory();
  } catch {
    // Missing path: a file target, not an existing directory.
    return false;
  }
}

// ---------------------------------------------------------------------------
// V2 Plugin definition
// ---------------------------------------------------------------------------

const plugin = Plugin.define({
  id: "opencode-dev-framework",
  async setup(ctx: Context) {
    const log = createLogger();
    setFallbackLog(log);

    const rawLocation = ctx.location as unknown as {
      directory: string;
      workspaceID?: unknown;
      project?: { directory?: unknown } | null;
    };
    const locationDirectory = resolve(rawLocation.directory);
    const locationKey = openCodeLocationKey(rawLocation);
    const directory = resolveOpenCodeProjectDirectory(rawLocation);
    let config: ResolvedConfig;
    try {
      config = loadConfig(directory);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await log("error", message, { directory });
      return;
    }

    const { constitution, warning } = await loadConstitution(config, directory);
    if (warning) {
      await log("warn", warning);
    }

    let configMtime: number | undefined;
    for (const name of CONFIG_FILE_PRECEDENCE) {
      try {
        const mtimeMs = (await stat(join(directory, name))).mtimeMs;
        if (configMtime === undefined || mtimeMs > configMtime) {
          configMtime = mtimeMs;
        }
      } catch {
        // name absent
      }
    }

    const tracker = createChangedFileTracker();
    const blockCounts = new Map<string, number>();
    const blocks = createBlockStore(ctx.storage, blockCounts);
    const stuckSnapshots = createStuckSnapshotStore(ctx.storage);

    const state: HookState = {
      directory,
      config,
      initialEnforceable: snapshotEnforceable(config),
      log,
      run: runCommand,
      tracker,
      sessionActivity: new Map(),
      noticeKeys: new Map<string, string>(),
      constitution,
      blockCounts,
      blocks,
      stuckSnapshots,
      configMtime,
      lintLimiter: createLintLimiter(),
      passCache: createPassCache(),
      failureMemo: createFailureMemo(),
      sessionIgnores: [],
      lastConfigCheck: 0,
      lastIdleHandled: new Map<string, number>(),
      inFlightGate: new Set<string>(),
    };
    registerLocationState(locationKey, state);
    // Per-location stale-hook guard: a closure is stale only when its own
    // Location has torn down or been replaced by a newer setup() for the SAME
    // location key. Sibling Locations never silence each other.
    const isLive = () => isLiveLocationState(locationKey, state);
    // Child-session detection for the review-duty guard (plan 23 phase 1):
    // one cached host lookup per session lifetime; undefined on older
    // cores, where every session reads as top-level (behavior unchanged).
    const sessionGetter = childSessionGetter(ctx);
    // Permission `resources`, shell redirects, and tool `input.path` strings
    // are relative to the session's Location directory (`ctx.location.directory`),
    // while guards, tracker, and lint work in project-root coordinates
    // (`state.directory`, resolved via `resolveOpenCodeProjectDirectory`).
    // `projectPath` maps an incoming path through the Location base into a
    // root-relative form; absolute paths pass through and out-of-tree paths
    // become `../…` (rejected by tracker containment).
    const projectPath = (filePath: string): string =>
      normalizeProjectPath(toAbsolutePath(filePath, locationDirectory), state.directory);
    // Exact Location match only: `ctx.event.subscribe` is global across
    // Locations, and a root + subdirectory Location can share one project
    // `state.directory` — matching that would let both claim the same event.
    const isEventForThisLocation = (event: unknown): boolean => {
      const loc = (event as { location?: { directory?: unknown } | null } | null)?.location;
      if (loc && typeof loc.directory === "string" && loc.directory !== "") {
        return resolve(loc.directory) === locationDirectory;
      }
      return true;
    };
    // Ownership check for net gate runs when envelope `location` is absent
    // (`ctx.event.subscribe` is global across locations for Promise plugins
    // because plugin activation strips ambient `Location.Service`). Called
    // only right before an actual net evaluation after cheap dedup checks.
    const sessionDomain = ctx.session as unknown as {
      get?: (input: { sessionID: string }) => Promise<unknown>;
    };
    const sessionGet =
      typeof sessionDomain.get === "function" ? sessionDomain.get.bind(ctx.session) : undefined;
    const sessionBelongsToThisLocation = async (sessionID: string): Promise<boolean> => {
      if (sessionGet === undefined) return true;
      try {
        const info = (await sessionGet({ sessionID })) as {
          location?: { directory?: unknown };
        } | null;
        const ownerDir = info?.location?.directory;
        if (typeof ownerDir !== "string" || ownerDir === "") return true;
        // Exact Location ownership only (see `isEventForThisLocation`): a
        // root + subdirectory Location share `state.directory`.
        return resolve(ownerDir) === locationDirectory;
      } catch {
        // Lookup failure: do not block net fallback when ownership unknown.
        return true;
      }
    };
    // Per-location gate lifecycle bookkeeping (never shared across Locations).
    const gateAbortControllers = new Map<string, AbortController>();
    const interruptEpoch = new Map<string, number>();
    const deferredBackgroundSessions = new Set<string>();

    // Surface a broken storage backend early (best-effort, never thrown).
    // With the stop-level hydration gone there is no setup-time storage
    // read left, so this rarely fires here — the store still degrades
    // lazily on first use and reports via isDegraded().
    if (blocks.isDegraded() || stuckSnapshots.isDegraded()) {
      await log(
        "warn",
        "ctx.storage is unavailable; gate block counts are in-memory only and reset on reload",
        { directory },
      );
    }

    // Track hook/transform registrations so teardown can unregister them.
    // `ctx.*.hook()` / `ctx.*.transform()` resolve to a `Registration`
    // ({ dispose() }) per the V2 plugin API. If teardown ran without
    // disposing, closures would stay registered until their `isLive()` check
    // caught up; explicit disposal keeps teardown clean (issue #1).
    interface DisposableRegistration {
      dispose: () => Promise<void> | void;
    }
    const registrations: DisposableRegistration[] = [];
    function trackRegistration(value: unknown): void {
      if (
        value !== null &&
        typeof value === "object" &&
        "dispose" in (value as Record<string, unknown>) &&
        typeof (value as { dispose?: unknown }).dispose === "function"
      ) {
        registrations.push(value as DisposableRegistration);
      }
    }

    // Server→TUI toast channel (`rpc.<id>.toast`, rendered by tui.tsx).
    // Best-effort and guarded: older cores without `ctx.rpc` run the
    // server commands with no interim feedback, behavior unchanged.
    let notifyToast: ((toast: OdfToast) => Promise<void>) | undefined;
    try {
      const register = (ctx.rpc as unknown as { register?: unknown } | undefined)?.register;
      if (typeof register === "function") {
        const notifications = await (
          ctx.rpc as unknown as {
            register: (
              definition: typeof OdfNotifications,
              handlers: Record<string, never>,
            ) => Promise<{
              dispose: () => Promise<void>;
              events: { emit: (...args: readonly unknown[]) => Promise<void> };
            }>;
          }
        ).register(OdfNotifications, {});
        trackRegistration(notifications);
        notifyToast = async (toast: OdfToast) => {
          await notifications.events.emit("toast", toast);
        };
      }
    } catch (error) {
      await log(
        "warn",
        "could not register toast notifications; server commands run without interim feedback",
        { error: String(error) },
      );
    }

    // Per-location stale-hook guard: every closure captures its own `state`
    // and no-ops via `isLive()` when THIS Location's map entry was released
    // or replaced by a newer setup() for the same location key — never when a
    // sibling Location sets up. Sibling Location setups cannot silence it,
    // and an in-flight handler checks `isLive()` again after awaits.
    // 1) Constitution injection — per model request (session.hook("context", ...))
    trackRegistration(
      await ctx.session.hook("context", async (event) => {
        if (!isLive()) return;
        await reloadConfigIfChanged(state);
        if (state.config.profile === "off") return;
        const startupID = getEventSessionID(event);
        // Persistent `/btw` side threads owe no gate/review duty on their
        // tree (plan 57). Core computes `side` from SQLite on each primary
        // model request and offers `handoff` (when policy allows it) via a
        // synthesized `Message.tools` system message in `event.messages`
        // (never persisted, so never copied by manual `fork`, and re-emitted
        // at index 0 after compaction). Priming is a synchronous cache
        // overwrite — it never joins or waits on an in-flight `session.get`
        // walk, and overwrites any pre-priming cached top-level verdict.
        if (startupID !== undefined && hasSideThreadToolsMarker(event.messages)) {
          primeChildSessionDutyExempt(startupID);
        }
        const constitution = state.constitution;
        if (constitution) {
          // V2 system is Array<SystemPart> {type:"text", text:string}
          const already = constitutionPresent(event.system, constitution);
          if (!already) {
            event.system.push({
              type: "text",
              text: constitution,
            });
            await safeLogQuietly(state, "info", "constitution injected into system prompt");
          }
        }
        const roster = renderDutyRoster(state.config);
        if (roster) {
          if (!rosterPresent(event.system, roster)) {
            const at = findRosterIndex(event.system);
            if (at >= 0) {
              (event.system[at] as { text: string }).text = roster;
            } else {
              event.system.push({ type: "text", text: roster });
            }
            await safeLogQuietly(state, "debug", "duty roster injected into system prompt");
          }
        }
        // 1a) Startup template-drift mention — once per session, best-effort.
        // First `context` sighting of a sessionID is session startup (plugin
        // `setup()` has no session to mention into). Drifted installs get one
        // line pointing at `dev_framework_update`; current and empty trees stay silent.
        // Never throws into prompt assembly; never writes.
        if (startupID !== undefined && !hasSeenSessionStart(startupID)) {
          markSessionStartSeen(startupID);
          try {
            const line = driftMentionLine(
              await checkTemplateUpdates(state.directory, undefined, state.config.update.exclude),
            );
            if (line !== null) {
              event.system.push({ type: "text", text: line });
              await safeLogQuietly(state, "debug", "template drift mentioned at session startup");
            }
          } catch (error) {
            await safeLogQuietly(state, "debug", "startup drift check failed silently", {
              error: String(error),
            });
          }
        }
      }),
    );

    // Compaction carries project conventions into the session's ongoing summary.
    // Auxiliary `generate` and `title` are never the agent loop (upstream
    // SessionRequestKind separates auxiliary requests from "primary"): `generate`
    // serves one-shot non-agentic calls — /btw Q&A, native /goal's strict-JSON verdict
    // judge (core/src/plugin/goal.ts), and cache-warming pings — where review/test/
    // delegation rules conflict with output instructions or add noise, and `title`
    // only summarizes a session name. Main turns use `context` above.
    trackRegistration(
      await ctx.session.hook("compaction", async (event) => {
        if (!isLive()) return;
        const constitution = state.constitution;
        if (state.config.profile === "off" || !constitution) return;
        if (!event.system) return;
        const already = constitutionPresent(event.system, constitution);
        if (!already) event.system.push({ type: "text" as const, text: constitution });
      }),
    );

    // 1b) Completion gate levers — `experimental.idle` hook (same execution)
    // plus `event.subscribe` net on real terminal events (`session.execution.succeeded`
    // on v2). Shared `evaluateAndContinue` so both levers use identical verdict,
    // cancel, interrupt-epoch, and stale-state guards. Never `prompt` in the hook —
    // only `synthetic` keeps the same execution.
    let idleHookVia: IdleHookVia = "none";
    const evaluateAndContinue = async (
      sessionID: string,
      lever: "idle" | "fallback",
      startEpoch: number,
    ): Promise<void> => {
      if (!isLive()) return;
      // User Esc landed while this boundary was still awaiting its pre-gate
      // checks: never start a gate (or admit a continuation) for that turn.
      if ((interruptEpoch.get(sessionID) ?? 0) !== startEpoch) return;
      // Checked-and-set synchronously — no await between check and add.
      if (state.inFlightGate.has(sessionID)) return;
      state.inFlightGate.add(sessionID);
      const gateController = new AbortController();
      gateAbortControllers.set(sessionID, gateController);
      const wasInterrupted = () =>
        gateController.signal.aborted ||
        (interruptEpoch.get(sessionID) ?? 0) !== startEpoch ||
        !isLive();
      try {
        const verdict: CompletionVerdict = await runCompletion(
          state,
          sessionID,
          gateController.signal,
        );
        // Cancelled/interrupted evaluations record nothing, admit nothing, and
        // stay unstamped: after user Esc nothing re-prompts; non-interrupt host
        // cancellations leave the boundary open for the next boundary.
        if (verdict.decision === "cancelled" || wasInterrupted()) {
          return;
        }
        const message = await actOnVerdict(state, verdict);
        if (wasInterrupted()) return;
        if (verdict.decision === "notice") {
          stampIdleHandled(state, sessionID);
          state.continuationLevel = lever;
          return;
        }
        if (message === null || verdict.decision !== "blocked") {
          stampIdleHandled(state, sessionID);
          state.continuationLevel = lever;
          stampRuntimeStatus(
            state.directory,
            idleHookVia,
            lever,
            undefined,
            state.config.update.exclude,
          );
          return;
        }
        // Blocked: admit continuation. Hook uses `synthetic` only (same execution);
        // net prefers `synthetic` (quiet wake) with `prompt` fallback.
        const canSynthetic = typeof ctx.session.synthetic === "function";
        const canPrompt = typeof ctx.session.prompt === "function";
        if (lever === "idle" ? !canSynthetic : !canSynthetic && !canPrompt) {
          await safeLogQuietly(
            state,
            "warn",
            "gate blocked but no session continuation API available",
            {
              sessionID,
              lever,
            },
          );
          return;
        }
        if (wasInterrupted()) return;
        if (canSynthetic) {
          await ctx.session.synthetic({ sessionID, text: message });
        } else {
          await ctx.session.prompt({ sessionID, text: message });
        }
        stampIdleHandled(state, sessionID);
        state.continuationLevel = lever;
        stampRuntimeStatus(
          state.directory,
          idleHookVia,
          lever,
          undefined,
          state.config.update.exclude,
        );
        await safeLogQuietly(
          state,
          "info",
          lever === "idle"
            ? `completion gate continued session ${sessionID} via idle hook`
            : `completion gate continued session ${sessionID} via execution-event net`,
          {
            sessionID,
            blockCount: verdict.blockCount,
            maxBlocks: verdict.maxBlocks,
            lever,
          },
        );
      } finally {
        if (gateAbortControllers.get(sessionID) === gateController) {
          gateAbortControllers.delete(sessionID);
        }
        state.inFlightGate.delete(sessionID);
      }
    };

    const handleIdleContinuation = async (event: unknown): Promise<void> => {
      if (!isLive()) return;
      // Never let a gate failure escape into core: session hook errors are
      // Effect defects that fail the drain rather than failing open to idle.
      // Abstain unstamped so the `session.execution.succeeded` net retries.
      let sessionID: string | undefined;
      try {
        if (event === null || typeof event !== "object") return;
        sessionID =
          (typeof (event as { sessionID?: unknown }).sessionID === "string" &&
            ((event as { sessionID: string }).sessionID as string)) ||
          getEventSessionID(event);
        if (!sessionID || !isEventForThisLocation(event)) return;
        // Snapshot the interrupt epoch before any await: an Esc during the
        // pre-gate lookups must suppress this boundary (checked in
        // `evaluateAndContinue`).
        const startEpoch = interruptEpoch.get(sessionID) ?? 0;
        // Child sessions owe no review duty (plan 23 phase 1) — includes
        // primed `/btw` side threads. Parent answers for the tree.
        const child = await resolveChildSession(sessionID, sessionGetter);
        if (child.isChild) {
          await safeLogQuietly(
            state,
            "debug",
            "completion gate skipped: child session owes no review duty",
            {
              sessionID,
              depth: child.depth,
            },
          );
          return;
        }
        await reloadConfigIfChanged(state);
        if (state.config.profile === "off") return;
        if (!state.config.gate) {
          await safeLogQuietly(
            state,
            "warn",
            "plugin config is incomplete (missing gate section), skipping completion gate",
            { directory: state.directory },
          );
          return;
        }
        if (wasIdleHandledRecently(state, sessionID, 1_000)) return;
        // Defer while the session's OWN subagent/codemode jobs are still
        // running: their completion wakes the session and re-fires this hook
        // with fresh work done. Do NOT stamp `lastIdleHandled` (net must not
        // run on the interim `session.execution.succeeded` either — it skips
        // via `deferredBackgroundSessions`). This is the upstream `SessionIdle`
        // contract, mirrored from upstream `plugin/goal.ts`.
        if (hasOwnBlockingBackground((event as { background?: unknown }).background, sessionID)) {
          deferredBackgroundSessions.add(sessionID);
          await safeLogQuietly(
            state,
            "debug",
            "completion gate deferred: own background subagent/codemode work still running",
            { sessionID },
          );
          return;
        }
        deferredBackgroundSessions.delete(sessionID);
        await evaluateAndContinue(sessionID, "idle", startEpoch);
      } catch (error) {
        await safeLogQuietly(
          state,
          "warn",
          "idle continuation failed; abstaining (subscriber net retries)",
          {
            sessionID,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      }
    };
    // Register `experimental.idle` (the hook core triggers). The unprefixed
    // `idle` key is kept as an inert defensive registration for hypothetical
    // future cores — on current cores `hooks.register` never validates names
    // and nothing triggers `session.idle`, so it never fires (never double-runs).
    for (const name of ["experimental.idle", "idle"] as const) {
      try {
        trackRegistration(
          // biome-ignore lint/suspicious/noExplicitAny: defensive idle hook, absent from SessionHooks on older cores
          await (ctx.session as any).hook(name, handleIdleContinuation),
        );
        if (idleHookVia === "none") idleHookVia = name;
      } catch {
        await safeLogQuietly(state, "warn", `could not register session hook ${name}`, {
          hook: name,
        });
      }
    }
    stampRuntimeStatus(
      state.directory,
      idleHookVia,
      "armed",
      undefined,
      state.config.update.exclude,
    );
    await safeLog(
      state,
      "info",
      "registered experimental.idle hook; gate failures continue the same execution via synthetic",
    );

    // 2a) Native permission layer (Phase 25): `permission.evaluate` fires
    // with `{action, resources, effect}`: action "edit" covers
    // edit/write/patch AND Code Mode `file()`/`Bun` writes via
    // `FileWrite.authorize` (`resources` = all target paths); action "shell"
    // carries `resources` = per-segment command strings (`ShellPermissions`).
    // The mapper only ever denies or abstains (never allows), so it can
    // never weaken host/engine enforcement. For direct tool calls
    // `execute.before` runs first and is load-bearing; for Code Mode
    // `file()`/`Bun` writes (no tool hooks) `permission.evaluate` is the SOLE
    // ODF guardrail layer. Quiet paths log at debug so advisory warns do not
    // double-noise where execute.before already warned.
    try {
      trackRegistration(
        await ctx.permission.hook("evaluate", async (event) => {
          if (!isLive()) return;
          // Whole body guarded: `permission.hook` runs callbacks in `Effect.promise`
          // (failure channel `NoFailures`), so a rejected Promise is an Effect
          // defect that fails the model step rather than a typed error.
          try {
            await reloadConfigIfChanged(state);
            if (state.config.profile === "off") return;
            try {
              // Host shape guard: a core build dispatching `evaluate` without
              // `resources` (or with non-string entries) must abstain, never
              // throw into the host pipeline.
              const resources = Array.isArray(event.resources)
                ? event.resources.filter((r): r is string => typeof r === "string")
                : [];
              if (resources.length === 0) return;
              const action = event.action;
              const baseExtra = {
                action,
                resources: [...resources],
                sessionID: event.sessionID,
              };
              // Already denied by the host/engine: abstain so its verdict and
              // message survive untouched (mirrors the backstop's hostDenies
              // stand-down; the mapper must never overwrite a denial).
              if (event.effect === "deny") {
                await safeLogQuietly(
                  state,
                  "debug",
                  `permission.evaluate action=${action} already denied; leaving host/engine verdict untouched`,
                  { ...baseExtra, message: event.message },
                );
                return;
              }
              // `permission.evaluate` is the SOLE backstop for Code Mode `file()`/`Bun`
              // writes (which never fire tool hooks), and multi-file `patch`
              // asserts all targets in one request — check EVERY resource.
              // Exclude existing directories: `worktree_create`/`worktree_remove`
              // assert `action:"edit"` on a directory path (`opencode.ts`).
              const fileResources =
                action === "edit"
                  ? resources.filter((r) => !resolvesToDirectory(r, locationDirectory))
                  : [];
              const editCandidates = [
                ...new Set(fileResources.map((r) => toAbsolutePath(r, locationDirectory))),
              ];
              // Child sessions never write the parent's review artifact.
              // Checked before pre-flight, matching execute.before: a child
              // artifact write must report the child duty even when a mixed
              // batch would also trip pre-flight. Shell: parse every segment's
              // redirects once, resolved through the Location base; later
              // pipeline segments stay visible to both the artifact duty and
              // the guard below.
              const shellSegments =
                action === "shell"
                  ? resources.map((segment) => ({
                      segment,
                      redirectTargets: extractRedirectTargets(segment).map(projectPath),
                    }))
                  : [];
              const redirectTargets = shellSegments.flatMap((s) => s.redirectTargets);
              {
                let resourceHitsArtifact = false;
                if (action === "edit") {
                  resourceHitsArtifact = editCandidates.some((c) =>
                    isReviewArtifact(c, state.directory),
                  );
                } else if (action === "shell") {
                  resourceHitsArtifact = redirectTargets.some((t) =>
                    isReviewArtifact(t, state.directory),
                  );
                }
                if (resourceHitsArtifact) {
                  const childID = typeof event.sessionID === "string" ? event.sessionID : "";
                  const child = await resolveChildSession(childID, sessionGetter);
                  if (child.isChild) {
                    const reason = childArtifactDenial();
                    if (state.config.profile === "advisory") {
                      await safeLogQuietly(state, "debug", reason, {
                        ...baseExtra,
                        depth: child.depth,
                      });
                    } else {
                      event.effect = "deny";
                      event.message = reason;
                      await safeLogQuietly(state, "error", reason, {
                        ...baseExtra,
                        depth: child.depth,
                      });
                    }
                    return;
                  }
                }
              }
              // Pre-flight (mirrors execute.before; the artifact itself stays
              // writable, but a batch containing other in-project targets is
              // still gated). Evaluate on resolved in-project candidates so a
              // relative `..` path reaching the root artifact from a subdirectory
              // session is exempt (out-of-root candidates never map to it).
              // Eligibility first: ineligible calls skip the artifact read.
              const inProjectCandidates = editCandidates.filter((c) =>
                isPathWithin(c, state.directory),
              );
              const preflightTargets = inProjectCandidates.filter((c) =>
                preflightCheckNeeded(state.config, "edit", c, state.directory),
              );
              const preflightNeeded =
                action === "edit" &&
                editCandidates.length > 0 &&
                (inProjectCandidates.length > 0
                  ? preflightTargets.length > 0
                  : preflightCheckNeeded(
                      state.config,
                      "edit",
                      editCandidates[0] as string,
                      state.directory,
                    ));
              if (preflightNeeded) {
                const artifact = await artifactStateFirst(state.directory, PREFLIGHT_RELS);
                const reason = preflightBlockReason(
                  state.config,
                  "edit",
                  preflightTargets[0] ?? editCandidates[0],
                  artifact,
                  state.directory,
                );
                if (reason !== null) {
                  if (state.config.profile === "advisory") {
                    await safeLogQuietly(state, "debug", reason, {
                      ...baseExtra,
                      artifact: PREFLIGHT_ARTIFACT_REL,
                    });
                    return;
                  }
                  event.effect = "deny";
                  event.message = reason;
                  await safeLogQuietly(state, "error", reason, {
                    ...baseExtra,
                    artifact: PREFLIGHT_ARTIFACT_REL,
                  });
                  return;
                }
              }
              let verdict: ReturnType<typeof toPermissionGuard> = null;
              if (action === "edit") {
                verdict = toPermissionGuard(state.config, "edit", editCandidates, state.directory);
              } else {
                // Per segment: the shared mapper applies a preparsed shell
                // only to its first resource, and each segment's redirect
                // targets are Location-resolved above.
                for (const { segment, redirectTargets: segmentTargets } of shellSegments) {
                  verdict = toPermissionGuard(state.config, action, [segment], state.directory, {
                    command: segment,
                    redirectTargets: segmentTargets,
                  });
                  if (verdict !== null) break;
                }
              }
              if (verdict === null) {
                return;
              }
              const message = verdict.reason ?? "blocked by guardrails";
              const extra = { ...baseExtra, pattern: verdict.matchedPattern };
              if (verdict.decision === "warn") {
                await safeLogQuietly(state, "debug", message, extra);
                return;
              }
              event.effect = "deny";
              event.message = message;
              await safeLogQuietly(state, "error", message, extra);
            } catch (error) {
              // Evaluation failure (not a verdict): profile-dependent, like
              // DSH/Pi via `guardErrorDecision` — advisory reports and allows,
              // standard/strict fail closed.
              const guardMessage = `permission.evaluate guard error: ${error instanceof Error ? error.message : String(error)}`;
              if (guardErrorDecision(state.config.profile) === "deny") {
                try {
                  event.effect = "deny";
                  event.message = guardMessage;
                } catch {
                  // host event may be frozen — the log below still tries (and never throws)
                }
                await safeLogQuietly(state, "error", guardMessage, {
                  action: event.action,
                  sessionID: event.sessionID,
                });
              } else {
                await safeLogQuietly(state, "warn", guardMessage, {
                  action: event.action,
                  sessionID: event.sessionID,
                });
              }
            }
          } catch (outerError) {
            await safeLogQuietly(
              state,
              "warn",
              `permission.evaluate outer guard contained an error: ${outerError instanceof Error ? outerError.message : String(outerError)}`,
              { sessionID: (event as { sessionID?: string } | null)?.sessionID },
            );
          }
        }),
      );
    } catch {
      await safeLog(
        state,
        "warn",
        "could not register permission.evaluate hook; guardrails use execute.before only",
      );
    }

    // 2) Guardrails — tool execution blocking (ctx.tool.hook("execute.before", ...))
    // Stale-hook fail-open: the closure captures its own `state` and allows
    // the call when it is no longer live for THIS Location — torn down
    // (no map entry) or superseded by a newer setup for this Location (the
    // newer hook enforces; this one must not double-enforce). Sibling
    // Locations' states never trigger this branch. See issue #1.
    trackRegistration(
      await ctx.tool.hook("execute.before", async (event) => {
        if (!isLive()) {
          if (getLocationState(locationKey) === undefined) {
            await safeLogQuietly(
              null,
              "warn",
              "[opencode-dev-framework] plugin state is not available; allowing tool call (fail-open after teardown)",
              { tool: event.tool },
            );
          }
          return;
        }
        if (typeof event.sessionID === "string") {
          markSessionToolStarted(
            state.sessionActivity,
            event.sessionID,
            sessionToolEffect(event.tool),
          );
        }
        await reloadConfigIfChanged(state);
        if (state.config.profile === "off") return;
        try {
          // V2 event shapes: { tool, sessionID, agent, messageID, id, input: unknown }
          const toolName = event.tool;
          const input = event.input;
          const sessionID = event.sessionID;

          // Child sessions never write the parent's review artifact (plan 23
          // phase 1). Checked only for artifact targets so ordinary calls pay
          // zero lookup cost. Covers edit tools by target path and shell tools
          // by redirect/`tee` target: a bare mention of the path in a command
          // (grep, cat without redirect) is not a write and stays allowed.
          // One command parse per execute.before call (plan 33 WP-15):
          // the shell command string feeds the artifact duty and the
          // guardrail seam — parse once, share with both.
          const editTargets = FILE_TOOLS.has(toolName) ? extractFilePaths(input) : [];
          const editCandidates = [
            ...new Set(editTargets.map((t) => toAbsolutePath(t, locationDirectory))),
          ];
          const shellCommand = SHELL_TOOLS.has(toolName) ? extractCommand(input) : undefined;
          const redirectTargets =
            shellCommand !== undefined ? extractRedirectTargets(shellCommand).map(projectPath) : [];
          const writesArtifact =
            editCandidates.some((c) => isReviewArtifact(c, state.directory)) ||
            (shellCommand !== undefined &&
              redirectTargets.some((t) => isReviewArtifact(t, state.directory)));
          if (writesArtifact) {
            const childID = typeof sessionID === "string" ? sessionID : "";
            const child = await resolveChildSession(childID, sessionGetter);
            if (child.isChild) {
              const reason = childArtifactDenial();
              const extra = { tool: toolName, sessionID, depth: child.depth };
              if (state.config.profile === "advisory") {
                await safeLogQuietly(state, "warn", reason, extra);
              } else {
                await safeLogQuietly(state, "error", reason, extra);
                throw new Error(`[opencode-dev-framework] ${reason}`);
              }
            }
          }

          // Pre-flight harness: when `preflight:` tasks are configured, file
          // edits are denied (standard/strict) until the pre-flight artifact
          // exists. Every non-artifact target keeps the gate active (a patch
          // whose first hunk is the artifact still gates its other files).
          const inProjectCandidates = editCandidates.filter((c) =>
            isPathWithin(c, state.directory),
          );
          const nonExemptPreflight = inProjectCandidates.filter((c) =>
            preflightCheckNeeded(state.config, toolName, c, state.directory),
          );
          const preflightNeeded =
            editCandidates.length > 0
              ? inProjectCandidates.length > 0
                ? nonExemptPreflight.length > 0
                : preflightCheckNeeded(state.config, toolName, editCandidates[0], state.directory)
              : preflightCheckNeeded(state.config, toolName, undefined, state.directory);
          if (preflightNeeded) {
            const artifact = await artifactStateFirst(state.directory, PREFLIGHT_RELS);
            const reason = preflightBlockReason(
              state.config,
              toolName,
              nonExemptPreflight[0] ?? editCandidates[0],
              artifact,
              state.directory,
            );
            if (reason !== null) {
              const extra = { tool: toolName, sessionID, artifact: PREFLIGHT_ARTIFACT_REL };
              if (state.config.profile === "advisory") {
                await safeLogQuietly(state, "warn", reason, extra);
              } else {
                await safeLogQuietly(state, "error", reason, extra);
                throw new Error(`[opencode-dev-framework] ${reason}`);
              }
            }
          }

          // hostPermissions: not available in V2 permission model; pass undefined (conservative — still guard)
          let result: ReturnType<typeof checkToolCall> = { decision: "allow" };
          if (FILE_TOOLS.has(toolName)) {
            for (const candidate of editCandidates) {
              const fileVerdict = decideFileGuard(
                state.config,
                candidate,
                state.directory,
                undefined,
                toolName,
              );
              if (fileVerdict.decision !== "allow") {
                result = fileVerdict;
                break;
              }
            }
          } else {
            result = checkToolCall(state.config, toolName, input, state.directory, undefined, {
              command: shellCommand,
              redirectTargets,
            });
          }
          if (result.decision === "allow") return;
          const message = result.reason ?? "blocked by guardrails";
          const extra = { tool: toolName, sessionID, pattern: result.matchedPattern };
          if (result.decision === "warn") {
            await safeLogQuietly(state, "warn", message, extra);
            return;
          }
          await safeLogQuietly(state, "error", message, extra);
          throw new Error(`[opencode-dev-framework] ${message}`);
        } catch (error) {
          // Evaluation failure (not a verdict): profile-dependent, like
          // DSH/Pi via `guardErrorDecision` — advisory reports and allows,
          // standard/strict fail closed. Thrown guard verdicts above pass
          // through untouched (they already carry the denial).
          if (error instanceof Error && error.message.startsWith("[opencode-dev-framework] ")) {
            throw error;
          }
          const guardMessage = `execute.before guard error: ${error instanceof Error ? error.message : String(error)}`;
          if (guardErrorDecision(state.config.profile) === "deny") {
            await safeLogQuietly(state, "error", guardMessage, {
              tool: event.tool,
              sessionID: event.sessionID,
            });
            throw new Error(`[opencode-dev-framework] ${guardMessage}`);
          }
          await safeLogQuietly(state, "warn", guardMessage, {
            tool: event.tool,
            sessionID: event.sessionID,
          });
        }
      }),
    );

    // 2b) Per-edit lint — `tool.execute.after` (primary; the
    // `filesystem.changed` branch below is a best-effort fallback only — core
    // publishes `filesystem.changed` for `.git/HEAD` and explicit `fs.watch`
    // subscriptions, not ordinary tool edits).
    // File tools (including `patch`, whose paths come from `patchText` headers)
    // with `completed` status are tracked + linted via the shared flow; `error`
    // status tracks without linting. Never throws into the host: `execute.after`
    // is wrapped in `Effect.promise` by the adapter, so a rejection is a defect
    // that fails the model step AFTER the edit has already landed.
    trackRegistration(
      await ctx.tool.hook("execute.after", async (event) => {
        if (!isLive()) return;
        try {
          await reloadConfigIfChanged(state);
          if (state.config.profile === "off") return;
          if (!FILE_TOOLS.has(event.tool)) return;
          const filePaths = extractFilePaths(event.input);
          for (const rawPath of filePaths) {
            // Tool inputs are relative to the Location directory; tracker and
            // lint work in project-root coordinates.
            const filePath = projectPath(rawPath);
            try {
              // Out-of-tree paths become `../…` and are outside the gate's
              // jurisdiction: `tracker.add` returns false for them.
              if (!state.tracker.add(filePath, state.directory)) continue;
              if (event.status !== "completed") {
                await safeLogQuietly(
                  state,
                  "debug",
                  `tracked ${filePath} from failed ${event.tool} call (lint skipped)`,
                  { tool: event.tool, sessionID: event.sessionID, filePath },
                );
                continue;
              }
              await runPerEditLint(state, filePath);
            } catch (error) {
              await safeLogQuietly(
                state,
                "warn",
                `per-edit lint error for ${filePath} (ignored after edit): ${error instanceof Error ? error.message : String(error)}`,
                { tool: event.tool, sessionID: event.sessionID, filePath },
              );
            }
          }
        } catch (error) {
          await safeLogQuietly(
            state,
            "warn",
            `execute.after hook error (ignored after edit): ${error instanceof Error ? error.message : String(error)}`,
            { tool: event.tool, sessionID: event.sessionID },
          );
        }
      }),
    );

    // 3) Custom tools — V2: ctx.tool.transform(editor => editor.add(...))
    trackRegistration(
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "dev_framework_init",
          options: { codemode: false },
          description:
            "Scaffold opencode-dev-framework project files (agents, skills, commands, default config) into the current project. Missing files are created; existing files are skipped unless overwrite is true. With wizard:true, appends a wizard brief (detection, trial-run, Makefile targets, open questions) when the scaffold changed anything, or a status note when already configured — follow the project-config skill to resolve it and present the config for review.",
          input: {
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
                description:
                  "Append a wizard brief for agent-led handoff to the project-config skill",
              },
            },
            additionalProperties: false,
          },
          async execute(input: unknown) {
            const { runInitScaffold, scaffoldReportLines } = await import("../../core/init.js");
            const args = input as { directory?: string; overwrite?: boolean; wizard?: boolean };
            const targetDir = resolve(args.directory ?? directory);
            const scaffold = await runInitScaffold(targetDir, state.run, {
              wizard: args.wizard,
              overwrite: args.overwrite,
            });
            return { content: scaffoldReportLines(scaffold, targetDir).join("\n") };
          },
        });

        editor.add({
          name: "dev_framework_set_profile",
          options: { codemode: false },
          description:
            "Change the opencode-dev-framework profile (off, advisory, standard, strict) for the current project and apply it immediately without restarting OpenCode.",
          input: {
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
          async execute(input: unknown) {
            const { clearConfigCache: ccc, loadConfig: lc } = await import("../../core/config.js");
            const { changeProfile } = await import("../../core/commands.js");
            const { loadConstitution: lc2 } = await import("../../core/rules.js");
            const args = input as { profile: string; directory?: string };
            const targetDir = resolve(args.directory ?? directory);
            const profile = args.profile.trim().toLowerCase() as ResolvedConfig["profile"];
            const valid = ["off", "advisory", "standard", "strict"] as const;
            if (!(valid as readonly string[]).includes(profile)) {
              return {
                content: `Invalid profile "${args.profile}". Valid values: ${valid.join(", ")}.`,
              };
            }
            const message = await changeProfile(targetDir, profile);
            ccc();
            const newConfig = lc(targetDir);
            const { constitution: newConstitution } = await lc2(newConfig, targetDir);
            if (state.directory === targetDir) {
              state.config = newConfig;
              state.constitution = newConstitution;
            }
            for (const liveState of liveStatesForDirectory(targetDir)) {
              if (liveState !== state) {
                liveState.config = newConfig;
                liveState.constitution = newConstitution;
              }
            }
            return { content: `${message} Change applied immediately.` };
          },
        });

        editor.add({
          name: "dev_framework_ignore",
          options: { codemode: false },
          description:
            "Add glob patterns to the completion-gate ignore hotlist (e.g. scratch notes, generated output) so the gate skips them. Session-scoped by default; pass store:true to persist to gate.ignore in the config file. Use list:true to show session and stored patterns, or remove:[...] to drop session patterns (removals never touch stored config).",
          input: {
            type: "object",
            properties: {
              patterns: {
                type: "array",
                items: { type: "string" },
                description: "Glob patterns to ignore (e.g. ['scratch/**', '*.local'])",
              },
              store: {
                type: "boolean",
                description:
                  "Persist to gate.ignore in the config file (default false: session only)",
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
          async execute(input: unknown) {
            const { dfIgnore, parseIgnoreToolInput } = await import("../../core/commands.js");
            const { clearConfigCache: ccc, loadConfig: lc } = await import("../../core/config.js");
            const { loadConstitution: lc2 } = await import("../../core/rules.js");
            const validated = parseIgnoreToolInput(input);
            if (!validated.ok) return { content: validated.error };
            const { directory: requestedDirectory, ...parsed } = validated.args;
            const targetDir = resolve(requestedDirectory ?? directory);
            // Prefer this tool's own Location state: root + subdirectory
            // Locations can share one resolved project root, and a sibling
            // lookup must never answer for this Location's session.
            const own = state.directory === targetDir ? state : null;
            const live = findLiveStateForDirectory(targetDir);
            const holder = own ?? live;
            if (holder === undefined && parsed.patterns.length > 0 && !parsed.store) {
              return {
                content: `No live session for ${targetDir}: session ignores have nowhere to live. Re-run with store:true to persist to gate.ignore instead.`,
              };
            }
            const sessionIgnores = holder?.sessionIgnores ?? [];
            const cfg = holder?.config ?? lc(targetDir);
            const result = await dfIgnore(targetDir, sessionIgnores, cfg, parsed);
            if (parsed.store) {
              ccc();
              const newConfig = lc(targetDir);
              const { constitution: newConstitution } = await lc2(newConfig, targetDir);
              if (state.directory === targetDir) {
                state.config = newConfig;
                state.constitution = newConstitution;
              }
              for (const liveState of liveStatesForDirectory(targetDir)) {
                if (liveState !== state) {
                  liveState.config = newConfig;
                  liveState.constitution = newConstitution;
                }
              }
            }
            let content = result.message;
            if (holder === undefined && result.added.length > 0) {
              content += ` (No live session for ${targetDir}: kept in config only.)`;
            }
            return { content };
          },
        });

        editor.add({
          name: "dev_framework_verify",
          options: { codemode: false },
          description:
            "Run the full opencode-dev-framework completion contract now (typecheck, tests, changed-file lint, peer-review state) and return the summary. The first line is DEV_FRAMEWORK_VERDICT: PASS or FAIL, reporting the raw inspection outcome. Use for a mid-session gate check without waiting for session idle; unlike the idle gate this never re-prompts, it only reports, and it never mutates retry state.",
          input: {
            type: "object",
            properties: {
              directory: {
                type: "string",
                description: "Project directory (defaults to current project)",
              },
            },
            additionalProperties: false,
          },
          async execute(input: unknown, context?: { signal?: AbortSignal }) {
            const { sessionVerifyCache, verifyGate } = await import("../../core/commands.js");
            const args = input as { directory?: string };
            const targetDir = resolve(args.directory ?? directory);
            const own = state.directory === targetDir ? state : null;
            const live = findLiveStateForDirectory(targetDir);
            const holder = own ?? live;
            // Live tracker's changed files beat the TUI's empty default: a
            // mid-session verify scopes `changed` steps to real edits.
            const cfg = holder?.config ?? loadConfig(targetDir);
            const changed = holder ? holder.tracker.getChangedFiles() : [];
            // Cooperative stop (plugin ToolContext.signal): reading the
            // signal opts in — a stopped verify then reports `cancelled`
            // instead of being interrupted mid-run. Undefined on older
            // cores, where the verify runs detached as before.
            const { summary } = await verifyGate(
              state.run,
              targetDir,
              cfg,
              changed,
              holder?.sessionIgnores ?? [],
              context?.signal,
              holder ? sessionVerifyCache(holder) : undefined,
            );
            return { content: summary };
          },
        });

        editor.add({
          name: "dev_framework_status",
          options: { codemode: false },
          description:
            "Show the current opencode-dev-framework state for the project: active profile, guardrails, completion gate, on-edit behavior, tracked changed files, and block counts.",
          input: {
            type: "object",
            properties: {
              directory: {
                type: "string",
                description: "Project directory (defaults to current project)",
              },
            },
            additionalProperties: false,
          },
          async execute(input: unknown) {
            const { renderStatus } = await import("../../core/format-status.js");
            const args = input as { directory?: string };
            const targetDir = resolve(args.directory ?? directory);
            const own = state.directory === targetDir ? state : null;
            const live = findLiveStateForDirectory(targetDir);
            const holder = own ?? live;
            const cfg = holder?.config ?? loadConfig(targetDir);
            // renderStatus expects HookState? pass holder (may be null for other dirs)
            return {
              content: renderStatus(cfg, holder as unknown as Parameters<typeof renderStatus>[1]),
            };
          },
        });

        editor.add({
          name: "dev_framework_update",
          options: { codemode: false },
          description:
            "Apply all opencode-dev-framework template drift now (the call is the consent — no approval rounds): back up overwritten files to .dev-framework/backup/ (single backup, replaced each run), refresh every drifted bundled template including the skill set, respect update.exclude, and report. Use when the setup may be stale; one call does the whole update.",
          input: {
            type: "object",
            properties: {
              directory: {
                type: "string",
                description: "Project directory (defaults to current project)",
              },
            },
            additionalProperties: false,
          },
          async execute(input: unknown) {
            const { applyAllTemplateUpdates } = await import("../../core/update.js");
            const args = input as { directory?: string };
            const targetDir = resolve(args.directory ?? directory);
            const own = state.directory === targetDir ? state : null;
            const live = findLiveStateForDirectory(targetDir);
            const holder = own ?? live;
            const cfg =
              holder?.config ?? (await import("../../core/config.js")).loadConfig(targetDir);
            const { result, report } = await applyAllTemplateUpdates(
              targetDir,
              undefined,
              cfg.update.exclude,
            );
            for (const file of result.applied) {
              holder?.tracker.add(file, targetDir);
            }
            return { content: report };
          },
        });

        editor.add({
          name: "dev_framework_runtime",
          options: { codemode: false },
          description:
            "Show the live framework runtime snapshot for the project (hook registration, gate continuation posture, template drift). Read-only; use to inspect gate state mid-session.",
          input: {
            type: "object",
            properties: {
              directory: {
                type: "string",
                description: "Project directory (defaults to current project)",
              },
            },
            additionalProperties: false,
          },
          async execute(input: unknown) {
            const { renderRuntimeStatus } = await import("../../core/format-status.js");
            const { readRuntimeStatus } = await import("../../core/runtime-status.js");
            const args = input as { directory?: string };
            const targetDir = resolve(args.directory ?? directory);
            const snapshot = await readRuntimeStatus(targetDir);
            return { content: renderRuntimeStatus(snapshot) };
          },
        });
      }),
    );

    // 3b) Verified-goal wrapper — server-side `/df-goal` through
    // `ctx.command.transform` (see src/core/goal.ts for the pure policy). Thin
    // adapter around native `/goal`: probes native capability, checks
    // availability/profile/meaningful-checks, appends the verification
    // addendum verbatim, and delegates exactly once via the flat core
    // `session.command` shape. Defensive like the permission hook: on a
    // core without the command API the wrapper is skipped with a warning
    // and every other layer keeps working.
    try {
      trackRegistration(
        await ctx.command.transform((editor) => {
          editor.add({
            name: "df-goal",
            description:
              "Start a verified native goal: appends a dev_framework_verify contract to the objective and delegates to native /goal exactly once. Requires native /goal, a blocking profile, and at least one configured completion check.",
            execute: async (invocation) => {
              if (!isLive()) {
                throw new Error(
                  "Cannot start a verified goal: the plugin session state changed " +
                    "(teardown or reload raced the command); retry /df-goal.",
                );
              }
              await reloadConfigIfChanged(state);
              const { extractObjectiveText, isNativeGoalListed, runGoalCommand } = await import(
                "../../core/goal.js"
              );
              let nativeGoalAvailable = false;
              try {
                nativeGoalAvailable = isNativeGoalListed(await ctx.command.list());
              } catch {
                nativeGoalAvailable = false;
              }
              // Flat core protocol shape
              // (packages/protocol/src/groups/session.ts `session.command`:
              // `{ sessionID, name: string, text, ... }`). The installed
              // client types agree (indexed-access rendering resolves to
              // flat `name: string`) and core source is truth (Phase 0
              // spike receipt) — keep this cast flat.
              const sessionCommand = ctx.session.command as unknown as GoalDelegate;
              if (typeof sessionCommand !== "function") {
                throw new Error(
                  "Cannot start a verified goal: session.command is not available on this " +
                    "core. Upgrade OpenCode to a build containing native /goal, or run the " +
                    "objective without verification where native /goal exists.",
                );
              }
              const result = await runGoalCommand({
                config: state.config,
                objective: extractObjectiveText(invocation.prompt),
                sessionID: invocation.sessionID,
                nativeGoalAvailable,
                delegate: (args) => sessionCommand(args),
              });
              if (!result.delegated) {
                throw new Error(result.error);
              }
            },
          });
        }),
      );
    } catch (err) {
      await safeLog(
        state,
        "warn",
        "could not register df-goal command; verified goals unavailable",
        {
          error: String(err),
        },
      );
    }

    // 3c) Per-project setup — server-side `/df-init` through
    // `ctx.command.transform` (same shape as `/df-goal`). Runs the
    // deterministic half in code (scaffold templates, detected config,
    // trial-run, wizard brief) and submits the handoff back through
    // `session.prompt` with the invocation delivery, so the agent does
    // the judgment half (resolve the brief, draft config + hardening,
    // present the diff). Unconditional registration: a project with no
    // config file yet is exactly where init runs.
    try {
      trackRegistration(
        await ctx.command.transform((editor) => {
          editor.add({
            name: "df-init",
            description:
              "Set up opencode-dev-framework for the current project: scaffold templates, write the detected config, trial-run it, and hand the brief to the agent. Safe to re-run; reports status when already configured.",
            execute: async (invocation) => {
              if (!isLive()) {
                throw new Error(
                  "Cannot start project setup: the plugin session state changed " +
                    "(teardown or reload raced the command); retry /df-init.",
                );
              }
              const { runInitCommand } = await import("../../core/init.js");
              const delivered = await runInitCommand({
                directory: state.directory,
                run: state.run,
                delivery: invocation.delivery,
                checkAlive: () => {
                  if (!isLive()) {
                    throw new Error(
                      "Project setup was superseded mid-scaffold (teardown or reload raced the command); " +
                        "retry /df-init — a re-run reports status without touching anything.",
                    );
                  }
                },
                reload: () => forceReloadHookConfig(state),
                deliver: async (text, delivery) => {
                  await ctx.session.prompt({
                    sessionID: invocation.sessionID,
                    text,
                    delivery,
                  } as never);
                },
                note: async (level, message, extra) => {
                  await safeLog(state, level, message, extra);
                },
              });
              if (!delivered) {
                await safeLog(
                  state,
                  "info",
                  "df-init: already configured and clean, staying silent (no handoff)",
                );
              }
            },
          });
        }),
      );
    } catch (err) {
      await safeLog(
        state,
        "warn",
        "could not register df-init command; project setup unavailable",
        {
          error: String(err),
        },
      );
    }

    // 3d) Producer init commands — server-side `/df-init-*` through
    // `ctx.command.transform`. Each runs the deterministic half in
    // code (preconditions, detection, trial-run, attribution write)
    // and submits the report back through `session.prompt` with the
    // invocation delivery, so the agent does the judgment half
    // (resolve the open questions). Unconditional registration (plan
    // 53): the flows live in the companion and hosts load plugins
    // concurrently, so a setup-time presence check races the
    // companion's import side effect (seen in ~/tvmRSS: core setup ran
    // first and all four commands were skipped permanently). The flow
    // is resolved at invoke time instead — long after every plugin
    // has loaded — and an absent flow delivers the core miss refusal
    // (names the label, writes nothing) through the normal handoff.
    // Help still matches capability: `renderHelp` reads the registry
    // at render time. One registrar for all four flows (review batch
    // E, following the Pi adapter's factored shape): the per-flow
    // remainder is the command name, description, and wording labels.
    const registerProducerInitCommand = async (spec: {
      kind: "semgrep" | "tsc" | "eslint" | "manual";
      supersededLabel: string;
      toastMessage: string;
      description: string;
    }): Promise<void> => {
      const commandName = `df-init-${spec.kind}`;
      try {
        trackRegistration(
          await ctx.command.transform((editor) => {
            editor.add({
              name: commandName,
              description: spec.description,
              execute: async (invocation) => {
                if (!isLive()) {
                  throw new Error(
                    `Cannot wire ${spec.kind} attribution: the plugin session state changed ` +
                      `(teardown or reload raced the command); retry /${commandName}.`,
                  );
                }
                // Interim feedback: the TUI shows nothing while the trial
                // runs, so toast first. Best-effort — a toast failure never
                // fails the wiring itself.
                if (notifyToast !== undefined) {
                  await notifyToast({
                    title: commandName,
                    message: spec.toastMessage,
                    variant: "info",
                  }).catch(() => undefined);
                }
                const { extractObjectiveText } = await import("../../core/goal.js");
                const rawArgs = extractObjectiveText(invocation.prompt);
                const initDeps: Omit<ProducerInitCommandDeps, "refresh"> = {
                  directory: state.directory,
                  run: state.run,
                  delivery: invocation.delivery,
                  checkAlive: () => {
                    if (!isLive()) {
                      throw new Error(
                        `${spec.supersededLabel} wiring was superseded mid-run (teardown or reload raced the command); ` +
                          `retry /${commandName} — a re-run reports status without touching anything.`,
                      );
                    }
                  },
                  reload: () => forceReloadHookConfig(state),
                  deliver: async (text, delivery) => {
                    await ctx.session.prompt({
                      sessionID: invocation.sessionID,
                      text,
                      delivery,
                    } as never);
                  },
                  // Deterministic dead-ends (refusals, precheck failures)
                  // push instead of turning: the user sees the guidance,
                  // the session spends nothing.
                  notify:
                    notifyToast === undefined
                      ? undefined
                      : async (text) => {
                          await notifyToast({
                            title: commandName,
                            message: text,
                            variant: "info",
                          }).catch(() => undefined);
                        },
                  note: async (level, message, extra) => {
                    await safeLog(state, level, message, extra);
                  },
                };
                // Invoke-time flow resolution (plan 53): setup cannot
                // know whether the companion has loaded yet, but an
                // invocation runs long after every plugin has loaded,
                // so this read is the capability check. Absent flow →
                // the core miss refusal through the normal handoff.
                const flow = getInitFlow(spec.kind);
                if (flow === undefined) {
                  await safeLog(
                    state,
                    "info",
                    `${commandName} unavailable: no ${spec.kind} init flow is registered`,
                  );
                  await runMissingInitFlowCommand(commandName, spec.kind, initDeps);
                  return;
                }
                const parsed = flow.parseArgs(rawArgs);
                const delivered = await flow.runCommand({
                  ...initDeps,
                  refresh: parsed.refresh,
                  ...(parsed.manual !== undefined ? { manual: parsed.manual } : {}),
                });
                if (!delivered) {
                  await safeLog(
                    state,
                    "info",
                    `${commandName}: already wired or nothing to do, staying silent (no handoff)`,
                  );
                }
              },
            });
          }),
        );
      } catch (err) {
        await safeLog(
          state,
          "warn",
          `could not register ${commandName} command; ${spec.kind} setup unavailable`,
          {
            error: String(err),
          },
        );
      }
    };

    await registerProducerInitCommand({
      kind: "semgrep",
      supersededLabel: "Semgrep",
      toastMessage:
        "df-init-semgrep: initializing — checking preconditions and trial-running semgrep…",
      description:
        "Wire a Semgrep findings producer into .dev-framework.yml: check preconditions, trial-run the producer, write the attribution block (active or inert), and hand the report to the agent. Safe to re-run; reports status when already wired. --refresh re-syncs a wired block (re-detect local rules, rewrite check/producer in place).",
    });
    await registerProducerInitCommand({
      kind: "tsc",
      supersededLabel: "tsc",
      toastMessage: "df-init-tsc: initializing — checking preconditions and trial-running tsc…",
      description:
        "Wire a tsc findings producer into .dev-framework.yml: check preconditions, trial-run the producer, write the attribution block (active or inert), and hand the report to the agent. Safe to re-run; reports status when already wired. --refresh re-syncs a wired block (re-detect tsconfig/prefix, rewrite check/producer in place).",
    });
    await registerProducerInitCommand({
      kind: "eslint",
      supersededLabel: "eslint",
      toastMessage:
        "df-init-eslint: initializing — checking preconditions and trial-running eslint…",
      description:
        "Wire an ESLint findings producer into .dev-framework.yml: check preconditions, trial-run the producer, write the attribution block (active or inert), and hand the report to the agent. Safe to re-run; reports status when already wired. --refresh re-syncs a wired block (re-detect config/prefix, rewrite check/producer in place).",
    });
    await registerProducerInitCommand({
      kind: "manual",
      supersededLabel: "manual",
      toastMessage: "df-init-manual: initializing — trial-running the declared producer…",
      description:
        'Wire a manually declared attribution entry into .dev-framework.yml: trial-run the declared producer through its declared translator, write the attribution block (active or inert), and hand the report to the agent. Declare with --check "..." --producer "..." --format <key> [--scope <dir>]. Safe to re-run; reports status when already wired. --refresh re-syncs from the re-declared quadruple.',
    });

    // 3e) Template refresh — server-side `/df-update` through
    // `ctx.command.transform` (same shape as `/df-init`). Backs up,
    // applies every drifted template, and hands the report back through
    // `session.prompt` with the invocation delivery. The invocation is
    // the consent: no per-file approval, the backup is the safety net.
    try {
      trackRegistration(
        await ctx.command.transform((editor) => {
          editor.add({
            name: "df-update",
            description:
              "Apply all drift between the project's installed templates and the shipped set now, then report. Backs up overwritten files first.",
            execute: async (invocation) => {
              if (!isLive()) {
                throw new Error(
                  "Cannot apply updates: the plugin session state changed " +
                    "(teardown or reload raced the command); retry /df-update.",
                );
              }
              const { runUpdateCommand } = await import("../../core/update.js");
              const delivered = await runUpdateCommand({
                directory: state.directory,
                delivery: invocation.delivery,
                exclude: state.config.update.exclude,
                checkAlive: () => {
                  if (!isLive()) {
                    throw new Error(
                      "Update was superseded mid-run (teardown or reload raced the command); " +
                        "retry /df-update.",
                    );
                  }
                },
                deliver: async (text, delivery) => {
                  await ctx.session.prompt({
                    sessionID: invocation.sessionID,
                    text,
                    delivery,
                  } as never);
                },
              });
              if (!delivered) {
                await safeLog(
                  state,
                  "info",
                  "df-update: templates current, staying silent (no handoff)",
                );
              }
            },
          });
        }),
      );
    } catch (err) {
      await safeLog(
        state,
        "warn",
        "could not register df-update command; template updates unavailable",
        {
          error: String(err),
        },
      );
    }

    // 4) Event subscription (`ctx.event.subscribe({ types })`):
    // - `session.execution.interrupted`: abort in-flight gate for that session
    //   and bump its interrupt epoch so a detached post-interrupt `synthetic`
    //   is never admitted. Handled SYNCHRONOUSLY inline in the consume loop so
    //   user Esc never queues behind a running gate task.
    // - `session.execution.succeeded` (plus legacy/test `session.idle`/`status`):
    //   deduped gate net for boundaries where `experimental.idle` admitted
    //   nothing and settled (hook threw, synthetic failed, Parked drains, etc.).
    //   Never re-prompts on `interrupted` or `failed` (user/model stop stays stopped).
    // - Heavy handlers run as tracked non-blocking tasks so the consume loop
    //   keeps receiving interrupts and `session.deleted` during long gates.
    //   Promise plugins' `event.subscribe` is global across Locations (plugin
    //   activation strips ambient `Location.Service`), so every event is
    //   filtered by `event.location` (and net verifies session ownership).
    const controller = new AbortController();
    const netTasks = new Set<Promise<void>>();
    const handleBusEvent = async (
      event: { type: string; data?: unknown; properties?: unknown } & Record<string, unknown>,
    ): Promise<void> => {
      const type = event.type;
      if (!isEventForThisLocation(event)) return;

      if (isSessionDeletedEvent(type)) {
        const sid = getEventSessionID(event);
        if (sid) {
          // All synchronous cache/registry evictions BEFORE the first await:
          // `handleBusEvent` runs synchronously up to its first await when
          // dispatched, so a `session.deleted` immediately followed by a
          // session's idle event always sees the evicted registries.
          gateAbortControllers.get(sid)?.abort();
          gateAbortControllers.delete(sid);
          interruptEpoch.delete(sid);
          deferredBackgroundSessions.delete(sid);
          state.lastIdleHandled.delete(sid);
          state.noticeKeys.delete(sid);
          clearSessionActivity(state.sessionActivity, sid);
          if (state.lastNotice?.sessionID === sid) state.lastNotice = undefined;
          clearSessionDirectory(sid);
          await state.blocks.clear(sid);
          await state.stuckSnapshots.clear(sid);
        }
        return;
      }

      if (isFilesystemChangedEvent(type)) {
        if (!isLive()) return;
        await reloadConfigIfChanged(state);
        if (state.config.profile === "off") return;
        const rawPath = getEventFilePath(event);
        if (!rawPath) return;
        // Event paths may be Location-relative or absolute; map to project root.
        const norm = projectPath(rawPath);
        // `.git/HEAD` branch-switch events are the main real emitter of
        // `filesystem.changed` — never track or lint `.git` internals.
        if (norm === ".git" || norm.startsWith(".git/")) return;
        if (state.tracker.has(norm, state.directory)) {
          await safeLogQuietly(
            state,
            "debug",
            `already tracked ${norm} (skipping fallback lint; execute.after is primary)`,
            { filePath: norm },
          );
          return;
        }
        // Honor `tracker.add` containment: out-of-tree paths are neither
        // tracked nor linted.
        if (!state.tracker.add(norm, state.directory)) return;
        try {
          await runPerEditLint(state, norm);
        } catch (error) {
          await safeLogQuietly(
            state,
            "warn",
            `fallback per-edit lint error for ${norm} (ignored): ${error instanceof Error ? error.message : String(error)}`,
            { filePath: norm },
          );
        }
        return;
      }

      if (isIdleEvent(event)) {
        if (!isLive()) return;
        const sessionID = getEventSessionID(event);
        if (!sessionID) return;
        // Snapshot before any await (config reload, ownership, child lookups):
        // an Esc during those windows must suppress this boundary (see idle hook).
        const startEpoch = interruptEpoch.get(sessionID) ?? 0;
        await reloadConfigIfChanged(state);
        if (state.config.profile === "off") return;
        if (!state.config.gate) {
          await safeLogQuietly(
            state,
            "warn",
            "plugin config is incomplete (missing gate section), skipping completion gate",
            { directory: state.directory },
          );
          return;
        }
        // Hook intentionally deferred on running background work: do not
        // override that deferral on the interim `succeeded` terminal event.
        if (deferredBackgroundSessions.has(sessionID)) return;
        // Hook completed an evaluation recently — one boundary, one gate run.
        if (wasIdleHandledRecently(state, sessionID)) return;
        const child = await resolveChildSession(sessionID, sessionGetter);
        if (child.isChild) {
          await safeLogQuietly(
            state,
            "debug",
            "completion gate skipped: child session owes no review duty",
            { sessionID, depth: child.depth },
          );
          return;
        }
        if (!(await sessionBelongsToThisLocation(sessionID))) return;
        // Re-check after awaits (hook may have finished meanwhile).
        if (wasIdleHandledRecently(state, sessionID)) return;
        if (!isLive()) return;
        await evaluateAndContinue(sessionID, "fallback", startEpoch);
      }
    };

    const eventLoop = (async () => {
      try {
        for await (const rawEvent of ctx.event.subscribe({
          signal: controller.signal,
          types: [...GATE_EVENT_SUBSCRIBE_TYPES],
        })) {
          // Stale-loop guard is per Location: exits only when THIS Location's
          // state was replaced or released, never on sibling location setups.
          if (!isLive()) return;
          const event = rawEvent as { type: string } & Record<string, unknown>;
          if (!isEventForThisLocation(event)) continue;
          if (event.type === "session.execution.interrupted") {
            const sid = getEventSessionID(event);
            if (sid) {
              interruptEpoch.set(sid, (interruptEpoch.get(sid) ?? 0) + 1);
              gateAbortControllers.get(sid)?.abort();
            }
            continue;
          }
          if (isSessionCreatedEvent(event.type)) {
            const sid = getEventSessionID(event);
            if (sid) markSessionCreated(state.sessionActivity, sid);
            continue;
          }
          const task: Promise<void> = handleBusEvent(
            event as { type: string; data?: unknown; properties?: unknown } & Record<
              string,
              unknown
            >,
          ).catch((err) =>
            safeLogQuietly(state, "error", `event loop handler error: ${String(err)}`),
          );
          netTasks.add(task);
          void task.then(
            () => netTasks.delete(task),
            () => netTasks.delete(task),
          );
        }
      } catch (err) {
        if ((err as Error)?.name === "AbortError") {
          // normal on dispose
          return;
        }
        await safeLogQuietly(state, "error", `event loop error: ${String(err)}`);
      }
    })();

    // Ensure the loop doesn't block setup
    void eventLoop;

    return async () => {
      controller.abort();
      // Abort in-flight gate subprocesses started by this Location so plugin
      // teardown never leaves detached gate runs admitting into new sessions.
      for (const c of gateAbortControllers.values()) c.abort();
      gateAbortControllers.clear();
      deferredBackgroundSessions.clear();
      interruptEpoch.clear();
      // Unregister every hook/transform registered by this setup() so a
      // teardown/reload (e.g. session_move into a worktree) does not leave
      // stale closures alive. Disposal failures are ignored — the
      // per-location stale-hook guard (`!isLive()` → no-op / fail-open) keeps
      // the session usable regardless.
      for (const registration of registrations) {
        try {
          await registration.dispose();
        } catch {
          // ignore — stale-hook guard is the safety net
        }
      }
      // Drain in-flight runtime snapshot writes before returning: the
      // "armed" stamp at registration is fire-and-forget, and a landing
      // write racing the caller's directory removal surfaces as ENOTEMPTY.
      await drainRuntimeStatusWrites(state.directory);
      // Release only this Location's entry if still ours; sibling Locations
      // and a newer setup() for this Location are never disturbed.
      releaseLocationState(locationKey, state);
      await Promise.allSettled([...netTasks]);
    };
  },
});

export default plugin;
