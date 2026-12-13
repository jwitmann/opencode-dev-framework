/**
 * opencode-dev-framework V2 plugin entry point.
 *
 * V2 framework (opencode v2): Plugin.define({ id, setup(ctx) })
 * - ctx.session.hook("context"/"generate"/"compaction"/"title", ...) -> constitution injection
 * - ctx.permission.hook("evaluate", ...) -> native permission layer (Phase 25;
 *   observe-only spike in 25.1, enforcing mapper from 25.2)
 * - ctx.tool.hook("execute.before", ...) -> guardrails (backstop from Phase 25)
 * - ctx.tool.hook("execute.after", ...) -> per-edit lint + change tracking
 *   (`filesystem.changed` stays as a fallback this release; see Phase 24)
 * - ctx.event.subscribe() -> file tracking + gate enforcement via re-prompt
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
 * docs/plans/12-idle-hook-cutover.md). The `event.subscribe` idle net
 * stays as a deduped fallback for the boundaries the hook skips.
 */

import { stat } from "node:fs/promises";
import { join } from "node:path";
import { Plugin } from "@opencode/plugin";
import type { Context } from "@opencode/plugin/promise/plugin";
import { getInitFlow, type ProducerInitCommandDeps } from "../../core/attribution.js";
import { createBlockStore, createStuckSnapshotStore } from "../../core/block-store.js";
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
  extractCommand,
  extractFilePath,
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
  resolveChildSession,
} from "../../core/registry.js";
import { findRosterIndex, renderDutyRoster, rosterPresent } from "../../core/roster.js";
import { constitutionPresent, loadConstitution } from "../../core/rules.js";
import {
  actOnVerdict,
  forceReloadHookConfig,
  getActiveState,
  type HookState,
  reloadConfigIfChanged,
  runCompletion,
  runPerEditLint,
  safeLog,
  setActiveState,
  setFallbackLog,
  stampIdleHandled,
  stampRuntimeStatus,
  wasIdleHandledRecently,
} from "../../core/run-hooks.js";
import type { IdleHookVia } from "../../core/runtime-status.js";
import {
  clearSessionActivity,
  markSessionCreated,
  markSessionToolStarted,
  type SessionToolEffect,
} from "../../core/session-activity.js";
import type { ResolvedConfig } from "../../core/types.js";
import { checkTemplateUpdates, driftMentionLine } from "../../core/update.js";
import { snapshotEnforceable } from "../../core/weakening.js";
import { OdfNotifications, type OdfToast } from "./notifications.js";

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
  if (event.type === "session.idle") return true;
  if (event.type === "session.status") {
    const d = (event as { data?: { status?: { type?: string } } }).data;
    const p = (event as { properties?: { status?: { type?: string } } }).properties;
    const statusType =
      d?.status?.type ??
      p?.status?.type ??
      (event as unknown as { status?: { type?: string } }).status?.type;
    return statusType === "idle";
  }
  if (event.type === "session.status") {
    // also handle flattened shape where data is {status: "idle"}? check
    const d2 = (event as { data?: { status?: string } }).data;
    if (d2?.status === "idle") return true;
  }
  return false;
}

function isFilesystemChangedEvent(type: string): boolean {
  return type === "filesystem.changed" || type === "file.edited" || type === "file.changed";
}

function isSessionDeletedEvent(type: string): boolean {
  return type === "session.deleted";
}

function isSessionCreatedEvent(type: string): boolean {
  return type === "session.created";
}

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

// ---------------------------------------------------------------------------
// V2 Plugin definition
// ---------------------------------------------------------------------------

const plugin = Plugin.define({
  id: "opencode-dev-framework",
  async setup(ctx: Context) {
    const log = createLogger();
    setFallbackLog(log);

    const directory = ctx.location.directory as string;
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
    setActiveState(state);
    // Child-session detection for the review-duty guard (plan 23 phase 1):
    // one cached host lookup per session lifetime; undefined on older
    // cores, where every session reads as top-level (behavior unchanged).
    const sessionGetter = childSessionGetter(ctx);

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
    // ({ dispose() }) per the V2 plugin API. If teardown runs without
    // disposing, the `execute.before` closure below would stay alive while
    // `activeState` is cleared — bricking every tool call (issue #1).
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

    // Stale-hook guard: every closure below captures its own `state` and
    // no-ops when it is no longer the live singleton. This covers three
    // cases disposal alone cannot: (a) teardown with no fresh setup
    // (activeState is null), (b) teardown + reload where an old
    // registration outlives disposal (activeState is a newer state —
    // the stale hook must NOT double-enforce), and (c) teardown racing
    // an in-flight handler between awaits (captured `state` stays valid
    // while the global may be cleared). See issue #1 follow-up.
    // 1) Constitution injection — per model request (session.hook("context", ...))
    trackRegistration(
      await ctx.session.hook("context", async (event) => {
        if (getActiveState() !== state) return;
        await reloadConfigIfChanged(state);
        if (state.config.profile === "off") return;
        const constitution = state.constitution;
        if (constitution) {
          // V2 system is Array<SystemPart> {type:"text", text:string}
          const already = constitutionPresent(event.system, constitution);
          if (!already) {
            event.system.push({
              type: "text",
              text: constitution,
            });
            await safeLog(state, "info", "constitution injected into system prompt");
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
            await safeLog(state, "debug", "duty roster injected into system prompt");
          }
        }
        // 1a) Startup template-drift mention — once per session, best-effort.
        // First `context` sighting of a sessionID is session startup (plugin
        // `setup()` has no session to mention into). Drifted installs get one
        // line pointing at `dev_framework_update`; current and empty trees stay silent.
        // Never throws into prompt assembly; never writes.
        const startupID = getEventSessionID(event);
        if (startupID !== undefined && !hasSeenSessionStart(startupID)) {
          markSessionStartSeen(startupID);
          try {
            const line = driftMentionLine(
              await checkTemplateUpdates(state.directory, undefined, state.config.update.exclude),
            );
            if (line !== null) {
              event.system.push({ type: "text", text: line });
              await safeLog(state, "debug", "template drift mentioned at session startup");
            }
          } catch (error) {
            await safeLog(state, "debug", "startup drift check failed silently", {
              error: String(error),
            });
          }
        }
      }),
    );

    // Also hook other request kinds so the reminder is not missed on title/generate
    // (no-op if model doesn't need it; cheap)
    for (const kind of ["generate", "compaction", "title"] as const) {
      trackRegistration(
        await ctx.session.hook(kind, async (event) => {
          if (getActiveState() !== state) return;
          const constitution = state.constitution;
          if (state.config.profile === "off" || !constitution) return;
          // generate/compaction/title also have system — inject similarly if present
          if (!event.system) return;
          const already = constitutionPresent(event.system, constitution);
          if (!already) event.system.push({ type: "text" as const, text: constitution });
        }),
      );
    }

    // 1b) Idle-first completion gate — `experimental.idle` (landed upstream
    // via anomalyco/opencode#59437; see docs/plans/12-idle-hook-cutover.md).
    // Fires where a session would otherwise go idle, inside the same
    // execution: a blocked verdict admits a synthetic continuation and the
    // runner re-checks the inbox instead of idling. Pass/stand-down admit
    // nothing. Registered defensively: on builds without core support the
    // hook is simply never dispatched, and the session.idle event net below
    // provides re-prompt enforcement instead (deduped via lastIdleHandled).
    // Both the current `experimental.idle` key and the unprefixed `idle`
    // alias are registered so a future stabilization rename is a non-event;
    // the same-boundary double-fire guard below makes that safe. Never
    // `prompt` here — only `synthetic` keeps the same execution.
    // DEFENSIVE: any-cast because the installed @opencode/plugin may predate
    // the hook; fires only on builds dispatching it.
    // idleHookVia feeds the runtime-status snapshot (`/df-runtime`): which
    // key the core accepted, so the TUI can report the hook method.
    let idleHookVia: IdleHookVia = "none";
    const handleIdleContinuation = async (event: unknown): Promise<void> => {
      if (getActiveState() !== state) return;
      if (event === null || typeof event !== "object") return;
      // Never let a gate failure escape into core: an uncaught throw fails
      // the drain (Failed terminal), it does NOT fail open to idle. So on
      // any error — including a hostile event shape blowing up sessionID
      // resolution — abstain (admit nothing) and leave unstamped; the
      // subscriber net retries at the next idle.
      let sessionID: string | undefined;
      try {
        sessionID =
          (typeof (event as { sessionID?: unknown }).sessionID === "string" &&
            ((event as { sessionID: string }).sessionID as string)) ||
          getEventSessionID(event);
        if (!sessionID) return;
        // Child sessions owe no review duty (plan 23 phase 1): the review
        // artifact belongs to the top-level session, so a child idling on
        // a dirty tree must never be blocked or told to write it. Skip
        // before any gate work; both levers share this predicate. The
        // tripwire depth (plan 24) rides the same walk, so this costs one
        // cached lookup per session lifetime — never two.
        const child = await resolveChildSession(sessionID, sessionGetter);
        if (child.isChild) {
          // Tripwire (plan 24): log the chain depth on every child-gated
          // decision. Depth 1 is the entire world at core's default
          // `experimental.subagent_depth`; anything deeper means nesting
          // arrived via a raised limit or a non-tool creation path.
          await safeLog(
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
          await safeLog(
            state,
            "warn",
            "plugin config is incomplete (missing gate section), skipping completion gate",
            { directory: state.directory },
          );
          return;
        }
        // Same-boundary double-fire guard for the dual key registration
        // above (a future core dispatching both names for one boundary).
        // Short window on purpose: any legitimate re-fire needs a full
        // model round-trip first, which never lands inside a second.
        if (wasIdleHandledRecently(state, sessionID, 1_000)) return;
        // In-flight guard: a second lever firing while this session's gate
        // is still running sees no completion stamp yet and would start a
        // second full suite (2× commands, 2× block increments, 2× prompts).
        // Checked-and-set synchronously — no await between check and add.
        if (state.inFlightGate.has(sessionID)) return;
        state.inFlightGate.add(sessionID);
        try {
          const verdict = await runCompletion(state, sessionID);
          // A cancelled evaluation records nothing and admits nothing
          // (plan 33 WP-13.3): no verdict, no counters, no handled-stamp,
          // no continuation. The boundary stays open so a later idle
          // re-evaluates from scratch. The in-flight slot releases
          // through the finally below.
          if (verdict.decision === "cancelled") {
            return;
          }
          const message = await actOnVerdict(state, verdict);
          if (verdict.decision === "notice") {
            // Foreign dirt is a user decision, not an agent continuation.
            // Mark this boundary handled so the fallback net cannot repeat it.
            stampIdleHandled(state, sessionID);
            state.continuationLevel = "idle";
            return;
          }
          if (message === null || verdict.decision !== "blocked") {
            // Pass/stand-down: completed evaluation, nothing to admit.
            stampIdleHandled(state, sessionID);
            state.continuationLevel = "idle";
            stampRuntimeStatus(
              state.directory,
              idleHookVia,
              "idle",
              undefined,
              state.config.update.exclude,
            );
            return;
          }
          // Blocked: admit a synthetic continuation (same execution).
          // `background` is intentionally ignored — the gate evaluates the
          // working tree, it never waits on running work.
          if (typeof ctx.session.synthetic !== "function") {
            await safeLog(state, "warn", "gate blocked but no session.synthetic API available", {
              sessionID,
            });
            return;
          }
          // Stale-closure recheck: a teardown + newer setup() mid-evaluation
          // owns this boundary now — do not admit with stale state/verdict.
          if (getActiveState() !== state) return;
          await ctx.session.synthetic({ sessionID, text: message });
          stampIdleHandled(state, sessionID);
          state.continuationLevel = "idle";
          stampRuntimeStatus(
            state.directory,
            idleHookVia,
            "idle",
            undefined,
            state.config.update.exclude,
          );
          await safeLog(
            state,
            "info",
            `completion gate continued session ${sessionID} via idle hook`,
            {
              sessionID,
              blockCount: verdict.blockCount,
              maxBlocks: verdict.maxBlocks,
            },
          );
        } finally {
          state.inFlightGate.delete(sessionID);
        }
      } catch (error) {
        try {
          await safeLog(
            state,
            "warn",
            "idle continuation failed; abstaining (subscriber net retries)",
            {
              sessionID,
              error: error instanceof Error ? error.message : String(error),
            },
          );
        } catch {
          // best-effort only — the abstain itself must not throw
        }
      }
    };
    for (const name of ["experimental.idle", "idle"] as const) {
      try {
        trackRegistration(
          // biome-ignore lint/suspicious/noExplicitAny: defensive idle hook, absent from SessionHooks on older cores
          await (ctx.session as any).hook(name, handleIdleContinuation),
        );
        if (idleHookVia === "none") idleHookVia = name;
      } catch {
        await safeLog(state, "warn", `could not register session hook ${name}`, { hook: name });
      }
    }
    // Record the registration outcome for `/df-runtime` even before the
    // first dispatch: "armed" is a real state, not a missing one.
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
      "registered experimental.idle hook (+ idle alias); gate failures continue the same execution via synthetic",
    );

    // 2a) Native permission layer (Phase 25): `permission.evaluate` fires
    // with `{action, resources, effect}` (shapes recorded in the 25.1 spike,
    // docs/plans/08-notes.md — never guessed: action "edit" covers
    // edit/write/patch with resources[0] = file path; action "shell" covers
    // bash/shell with resources[0] = command).
    // The mapper only ever denies or abstains (never allows), so it can
    // never weaken host/engine enforcement. `execute.before` below stays as
    // the backstop — and is the load-bearing layer: the firing investigation
    // (08-notes) proved the pipeline runs before-hooks FIRST, so evaluate
    // only ever sees calls the backstop already passed. The native layer is
    // defense-in-depth (it still matters if core ever reorders the pipeline
    // or adds paths bypassing tool hooks). Quiet paths log at debug — in
    // particular advisory warns stay debug here because execute.before
    // already warned for the same call.
    try {
      trackRegistration(
        await ctx.permission.hook("evaluate", async (event) => {
          if (getActiveState() !== state) return;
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
            const target = resources[0];
            const baseExtra = {
              action,
              resources: [...resources],
              sessionID: event.sessionID,
            };
            // Already denied by the host/engine: abstain so its verdict and
            // message survive untouched (mirrors the backstop's hostDenies
            // stand-down; the mapper must never overwrite a denial).
            if (event.effect === "deny") {
              await safeLog(
                state,
                "debug",
                `permission.evaluate action=${action} already denied; leaving host/engine verdict untouched`,
                { ...baseExtra, message: event.message },
              );
              return;
            }
            // Pre-flight (mirrors execute.before; the artifact itself stays
            // writable). Deny/warn per profile, exactly like the backstop.
            // Eligibility first: ineligible calls skip the artifact read
            // (plan 33 WP-06.1). The host reports coarse actions here, so
            // only "edit" reaches the file-tool check, as before.
            if (
              action === "edit" &&
              preflightCheckNeeded(state.config, "edit", target, state.directory)
            ) {
              const artifact = await artifactStateFirst(state.directory, PREFLIGHT_RELS);
              const reason = preflightBlockReason(
                state.config,
                "edit",
                target,
                artifact,
                state.directory,
              );
              if (reason !== null) {
                if (state.config.profile === "advisory") {
                  // Debug, not warn: execute.before runs first and already
                  // warned for this exact call (same double-noise rule as the
                  // guardrail warn path below).
                  await safeLog(state, "debug", reason, {
                    ...baseExtra,
                    artifact: PREFLIGHT_ARTIFACT_REL,
                  });
                  return;
                }
                event.effect = "deny";
                event.message = reason;
                await safeLog(state, "error", reason, {
                  ...baseExtra,
                  artifact: PREFLIGHT_ARTIFACT_REL,
                });
                return;
              }
            }
            // Child sessions never write the parent's review artifact (plan 23
            // phase 1, defense-in-depth behind execute.before). Checked before
            // guardrails so the specific duty message wins and a future
            // pipeline reorder cannot strand this check behind a guardrail
            // early-return. Consulted only for artifact targets.
            // One command parse per evaluate call (plan 33 WP-15): the
            // shell command string is the artifact duty's input and the
            // guard seam's input — parse once, share with both.
            const shellCommand = action === "shell" ? resources[0] : undefined;
            const redirectTargets =
              shellCommand !== undefined ? extractRedirectTargets(shellCommand) : [];
            {
              let resourceHitsArtifact = false;
              if (action === "edit") {
                resourceHitsArtifact = resources.some(
                  (r) => r !== undefined && isReviewArtifact(r, state.directory),
                );
              } else if (action === "shell" && shellCommand !== undefined) {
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
                    await safeLog(state, "debug", reason, { ...baseExtra, depth: child.depth });
                  } else {
                    event.effect = "deny";
                    event.message = reason;
                    await safeLog(state, "error", reason, { ...baseExtra, depth: child.depth });
                  }
                  return;
                }
              }
            }
            const verdict = toPermissionGuard(state.config, action, resources, state.directory, {
              command: shellCommand,
              redirectTargets,
            });
            // Null verdict: the engine default wins and the host already logs
            // the call, so there is nothing to record — logging every allow
            // here produced hundreds of noise lines per session.
            if (verdict === null) {
              return;
            }
            const message = verdict.reason ?? "blocked by guardrails";
            const extra = { ...baseExtra, pattern: verdict.matchedPattern };
            if (verdict.decision === "warn") {
              // Advisory: stay silent at warn level — `execute.before` runs
              // first in the pipeline and already warned for this exact call.
              // A debug trace keeps the layer observable without double noise.
              await safeLog(state, "debug", message, extra);
              return; // leave the engine verdict untouched
            }
            event.effect = "deny";
            event.message = message;
            await safeLog(state, "error", message, extra);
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
                // host event may be frozen — the safeLog below still records
              }
              await safeLog(state, "error", guardMessage, {
                action: event.action,
                sessionID: event.sessionID,
              });
            } else {
              await safeLog(state, "warn", guardMessage, {
                action: event.action,
                sessionID: event.sessionID,
              });
            }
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
    // the call whenever it is no longer live — torn down (activeState null)
    // or superseded by a newer setup (activeState is a different instance,
    // whose own hook enforces; this one must not double-enforce). Using the
    // captured `state` throughout also closes the teardown race where the
    // global is cleared between awaits. See issue #1.
    trackRegistration(
      await ctx.tool.hook("execute.before", async (event) => {
        if (getActiveState() !== state) {
          if (getActiveState() === null) {
            await safeLog(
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
          const editTarget = extractFilePath(input);
          const shellCommand = SHELL_TOOLS.has(toolName) ? extractCommand(input) : undefined;
          const redirectTargets =
            shellCommand !== undefined ? extractRedirectTargets(shellCommand) : [];
          const writesArtifact =
            (editTarget !== undefined &&
              FILE_TOOLS.has(toolName) &&
              isReviewArtifact(editTarget, state.directory)) ||
            (shellCommand !== undefined &&
              redirectTargets.some((t) => isReviewArtifact(t, state.directory)));
          if (writesArtifact) {
            const childID = typeof sessionID === "string" ? sessionID : "";
            const child = await resolveChildSession(childID, sessionGetter);
            if (child.isChild) {
              const reason = childArtifactDenial();
              const extra = { tool: toolName, sessionID, depth: child.depth };
              if (state.config.profile === "advisory") {
                await safeLog(state, "warn", reason, extra);
              } else {
                await safeLog(state, "error", reason, extra);
                throw new Error(`[opencode-dev-framework] ${reason}`);
              }
            }
          }

          // Pre-flight harness: when `preflight:` tasks are configured, file
          // edits are denied (standard/strict) until the pre-flight artifact
          // exists. This is a true hard gate — it runs before the edit lands.
          // Eligibility first: ineligible calls skip the artifact read
          // (plan 33 WP-06.1).
          if (
            preflightCheckNeeded(state.config, toolName, extractFilePath(input), state.directory)
          ) {
            const artifact = await artifactStateFirst(state.directory, PREFLIGHT_RELS);
            const reason = preflightBlockReason(
              state.config,
              toolName,
              extractFilePath(input),
              artifact,
              state.directory,
            );
            if (reason !== null) {
              const extra = { tool: toolName, sessionID, artifact: PREFLIGHT_ARTIFACT_REL };
              if (state.config.profile === "advisory") {
                await safeLog(state, "warn", reason, extra);
              } else {
                await safeLog(state, "error", reason, extra);
                throw new Error(`[opencode-dev-framework] ${reason}`);
              }
            }
          }

          // hostPermissions: not available in V2 permission model; pass undefined (conservative — still guard)
          const result = checkToolCall(state.config, toolName, input, state.directory, undefined, {
            command: shellCommand,
            redirectTargets,
          });
          if (result.decision === "allow") return;
          const message = result.reason ?? "blocked by guardrails";
          const extra = { tool: toolName, sessionID, pattern: result.matchedPattern };
          if (result.decision === "warn") {
            await safeLog(state, "warn", message, extra);
            return;
          }
          await safeLog(state, "error", message, extra);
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
            await safeLog(state, "error", guardMessage, {
              tool: event.tool,
              sessionID: event.sessionID,
            });
            throw new Error(`[opencode-dev-framework] ${guardMessage}`);
          }
          await safeLog(state, "warn", guardMessage, {
            tool: event.tool,
            sessionID: event.sessionID,
          });
        }
      }),
    );

    // 2b) Per-edit lint — `tool.execute.after` (primary; the
    // `filesystem.changed` branch below stays as a fallback this release).
    // Edit tools with `completed` status are tracked + linted via the shared
    // flow; `error` status tracks without linting (the tool failed, so there
    // is nothing reliable to lint); read-only tools never touch the tracker.
    // The edit already landed, so this hook only reports — it never throws.
    trackRegistration(
      await ctx.tool.hook("execute.after", async (event) => {
        if (getActiveState() !== state) return;
        await reloadConfigIfChanged(state);
        if (state.config.profile === "off") return;
        const filePath = extractFilePath(event.input);
        if (!filePath) return;
        if (!FILE_TOOLS.has(event.tool)) return;
        // Out-of-tree absolute paths (sibling repos, home dir) are outside
        // the gate's jurisdiction: not tracked, not linted.
        if (!state.tracker.add(filePath, state.directory)) return;
        if (event.status !== "completed") {
          await safeLog(
            state,
            "debug",
            `tracked ${filePath} from failed ${event.tool} call (lint skipped)`,
            { tool: event.tool, sessionID: event.sessionID, filePath },
          );
          return;
        }
        await runPerEditLint(state, filePath);
      }),
    );

    // 3) Custom tools — V2: ctx.tool.transform(editor => editor.add(...))
    trackRegistration(
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "dev_framework_init",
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
            const targetDir = args.directory ?? directory;
            const scaffold = await runInitScaffold(targetDir, state.run, {
              wizard: args.wizard,
              overwrite: args.overwrite,
            });
            return { content: scaffoldReportLines(scaffold, targetDir).join("\n") };
          },
        });

        editor.add({
          name: "dev_framework_set_profile",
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
            const targetDir = args.directory ?? directory;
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
            const liveState = getActiveState();
            if (liveState && liveState !== state && liveState.directory === targetDir) {
              liveState.config = newConfig;
              liveState.constitution = newConstitution;
            }
            return { content: `${message} Change applied immediately.` };
          },
        });

        editor.add({
          name: "dev_framework_ignore",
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
            const targetDir = requestedDirectory ?? directory;
            const liveState = getActiveState();
            const live = liveState && liveState.directory === targetDir ? liveState : null;
            const own = state.directory === targetDir ? state : null;
            const holder = live ?? own;
            if (holder === null && parsed.patterns.length > 0 && !parsed.store) {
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
              if (live && live !== state && live.directory === targetDir) {
                live.config = newConfig;
                live.constitution = newConstitution;
              }
            }
            let content = result.message;
            if (holder === null && result.added.length > 0) {
              content += ` (No live session for ${targetDir}: kept in config only.)`;
            }
            return { content };
          },
        });

        editor.add({
          name: "dev_framework_verify",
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
            const { verifyGate } = await import("../../core/commands.js");
            const args = input as { directory?: string };
            const targetDir = args.directory ?? directory;
            const liveState = getActiveState();
            const live = liveState && liveState.directory === targetDir ? liveState : null;
            const own = state.directory === targetDir ? state : null;
            const holder = live ?? own;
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
            );
            return { content: summary };
          },
        });

        editor.add({
          name: "dev_framework_status",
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
            const targetDir = args.directory ?? directory;
            const liveState = getActiveState();
            const live = liveState && liveState.directory === targetDir ? liveState : null;
            const own = state.directory === targetDir ? state : null;
            const cfg = (live ?? own)?.config ?? loadConfig(targetDir);
            // renderStatus expects HookState? pass live ?? own (may be null for other dirs)
            return {
              content: renderStatus(
                cfg,
                (live ?? own) as unknown as Parameters<typeof renderStatus>[1],
              ),
            };
          },
        });

        editor.add({
          name: "dev_framework_update",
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
            const targetDir = args.directory ?? directory;
            const liveState = getActiveState();
            const live = liveState && liveState.directory === targetDir ? liveState : null;
            const own = state.directory === targetDir ? state : null;
            const holder = live ?? own;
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
            const targetDir = args.directory ?? directory;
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
              if (getActiveState() !== state) {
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
              if (getActiveState() !== state) {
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
                  if (getActiveState() !== state) {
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

    // 3c-bis) Semgrep producer setup — server-side `/df-init-semgrep`
    // through `ctx.command.transform` (same shape as `/df-init`). Runs
    // the deterministic half in code (preconditions, detection,
    // trial-run, attribution write) and submits the report back through
    // `session.prompt` with the invocation delivery, so the agent does
    // the judgment half (resolve the open questions). Conditional
    // registration: the flow lives in the companion — when the host
    // loads it before core, a present flow registers the command and
    // an absent flow offers nothing (help matches capability).
    const semgrepFlow = getInitFlow("semgrep");
    if (semgrepFlow === undefined) {
      await safeLog(
        state,
        "info",
        "df-init-semgrep unavailable: no semgrep init flow is registered",
      );
    } else {
      try {
        trackRegistration(
          await ctx.command.transform((editor) => {
            editor.add({
              name: "df-init-semgrep",
              description:
                "Wire a Semgrep findings producer into .dev-framework.yml: check preconditions, trial-run the producer, write the attribution block (active or inert), and hand the report to the agent. Safe to re-run; reports status when already wired. --refresh re-syncs a wired block (re-detect tag/rules, rewrite check/producer in place).",
              execute: async (invocation) => {
                if (getActiveState() !== state) {
                  throw new Error(
                    "Cannot wire semgrep attribution: the plugin session state changed " +
                      "(teardown or reload raced the command); retry /df-init-semgrep.",
                  );
                }
                // Interim feedback: the TUI shows nothing while the trial
                // runs, so toast first. Best-effort — a toast failure never
                // fails the wiring itself.
                if (notifyToast !== undefined) {
                  await notifyToast({
                    title: "df-init-semgrep",
                    message:
                      "df-init-semgrep: initializing — checking preconditions and trial-running semgrep…",
                    variant: "info",
                  }).catch(() => undefined);
                }
                const [{ extractObjectiveText }] = await Promise.all([
                  import("../../core/goal.js"),
                ]);
                const rawArgs = extractObjectiveText(invocation.prompt);
                const initDeps: Omit<ProducerInitCommandDeps, "refresh"> = {
                  directory: state.directory,
                  run: state.run,
                  delivery: invocation.delivery,
                  checkAlive: () => {
                    if (getActiveState() !== state) {
                      throw new Error(
                        "Semgrep wiring was superseded mid-run (teardown or reload raced the command); " +
                          "retry /df-init-semgrep — a re-run reports status without touching anything.",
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
                            title: "df-init-semgrep",
                            message: text,
                            variant: "info",
                          }).catch(() => undefined);
                        },
                  note: async (level, message, extra) => {
                    await safeLog(state, level, message, extra);
                  },
                };
                const delivered = await semgrepFlow.runCommand({
                  ...initDeps,
                  refresh: semgrepFlow.parseArgs(rawArgs).refresh,
                });
                if (!delivered) {
                  await safeLog(
                    state,
                    "info",
                    "df-init-semgrep: already wired or nothing to do, staying silent (no handoff)",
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
          "could not register df-init-semgrep command; semgrep setup unavailable",
          {
            error: String(err),
          },
        );
      }
    }

    // 3c-ter) tsc producer setup — server-side `/df-init-tsc`
    // through `ctx.command.transform` (same shape as `/df-init-semgrep`).
    // Runs the deterministic half in code (preconditions, detection,
    // trial-run, attribution write) and submits the report back through
    // `session.prompt` with the invocation delivery, so the agent does
    // the judgment half (resolve the open questions). Conditional
    // registration: the flow lives in the companion — when the host
    // loads it before core, a present flow registers the command and
    // an absent flow offers nothing (help matches capability).
    const tscFlow = getInitFlow("tsc");
    if (tscFlow === undefined) {
      await safeLog(state, "info", "df-init-tsc unavailable: no tsc init flow is registered");
    } else {
      try {
        trackRegistration(
          await ctx.command.transform((editor) => {
            editor.add({
              name: "df-init-tsc",
              description:
                "Wire a tsc findings producer into .dev-framework.yml: check preconditions, trial-run the producer, write the attribution block (active or inert), and hand the report to the agent. Safe to re-run; reports status when already wired. --refresh re-syncs a wired block (re-detect tsconfig/prefix, rewrite check/producer in place).",
              execute: async (invocation) => {
                if (getActiveState() !== state) {
                  throw new Error(
                    "Cannot wire tsc attribution: the plugin session state changed " +
                      "(teardown or reload raced the command); retry /df-init-tsc.",
                  );
                }
                // Interim feedback: the TUI shows nothing while the trial
                // runs, so toast first. Best-effort — a toast failure never
                // fails the wiring itself.
                if (notifyToast !== undefined) {
                  await notifyToast({
                    title: "df-init-tsc",
                    message:
                      "df-init-tsc: initializing — checking preconditions and trial-running tsc…",
                    variant: "info",
                  }).catch(() => undefined);
                }
                const [{ extractObjectiveText }] = await Promise.all([
                  import("../../core/goal.js"),
                ]);
                const rawArgs = extractObjectiveText(invocation.prompt);
                const initDeps: Omit<ProducerInitCommandDeps, "refresh"> = {
                  directory: state.directory,
                  run: state.run,
                  delivery: invocation.delivery,
                  checkAlive: () => {
                    if (getActiveState() !== state) {
                      throw new Error(
                        "tsc wiring was superseded mid-run (teardown or reload raced the command); " +
                          "retry /df-init-tsc — a re-run reports status without touching anything.",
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
                            title: "df-init-tsc",
                            message: text,
                            variant: "info",
                          }).catch(() => undefined);
                        },
                  note: async (level, message, extra) => {
                    await safeLog(state, level, message, extra);
                  },
                };
                const delivered = await tscFlow.runCommand({
                  ...initDeps,
                  refresh: tscFlow.parseArgs(rawArgs).refresh,
                });
                if (!delivered) {
                  await safeLog(
                    state,
                    "info",
                    "df-init-tsc: already wired or nothing to do, staying silent (no handoff)",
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
          "could not register df-init-tsc command; tsc setup unavailable",
          {
            error: String(err),
          },
        );
      }
    }

    // 3c-quater) eslint producer setup — server-side `/df-init-eslint`
    // through `ctx.command.transform` (same shape as `/df-init-tsc`).
    // Runs the deterministic half in code (preconditions, detection,
    // trial-run, attribution write) and submits the report back through
    // `session.prompt` with the invocation delivery, so the agent does
    // the judgment half (resolve the open questions). Conditional
    // registration: the flow lives in the companion — when the host
    // loads it before core, a present flow registers the command and
    // an absent flow offers nothing (help matches capability).
    const eslintFlow = getInitFlow("eslint");
    if (eslintFlow === undefined) {
      await safeLog(state, "info", "df-init-eslint unavailable: no eslint init flow is registered");
    } else {
      try {
        trackRegistration(
          await ctx.command.transform((editor) => {
            editor.add({
              name: "df-init-eslint",
              description:
                "Wire an ESLint findings producer into .dev-framework.yml: check preconditions, trial-run the producer, write the attribution block (active or inert), and hand the report to the agent. Safe to re-run; reports status when already wired. --refresh re-syncs a wired block (re-detect config/prefix, rewrite check/producer in place).",
              execute: async (invocation) => {
                if (getActiveState() !== state) {
                  throw new Error(
                    "Cannot wire eslint attribution: the plugin session state changed " +
                      "(teardown or reload raced the command); retry /df-init-eslint.",
                  );
                }
                // Interim feedback: the TUI shows nothing while the trial
                // runs, so toast first. Best-effort — a toast failure never
                // fails the wiring itself.
                if (notifyToast !== undefined) {
                  await notifyToast({
                    title: "df-init-eslint",
                    message:
                      "df-init-eslint: initializing — checking preconditions and trial-running eslint…",
                    variant: "info",
                  }).catch(() => undefined);
                }
                const [{ extractObjectiveText }] = await Promise.all([
                  import("../../core/goal.js"),
                ]);
                const rawArgs = extractObjectiveText(invocation.prompt);
                const initDeps: Omit<ProducerInitCommandDeps, "refresh"> = {
                  directory: state.directory,
                  run: state.run,
                  delivery: invocation.delivery,
                  checkAlive: () => {
                    if (getActiveState() !== state) {
                      throw new Error(
                        "eslint wiring was superseded mid-run (teardown or reload raced the command); " +
                          "retry /df-init-eslint — a re-run reports status without touching anything.",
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
                            title: "df-init-eslint",
                            message: text,
                            variant: "info",
                          }).catch(() => undefined);
                        },
                  note: async (level, message, extra) => {
                    await safeLog(state, level, message, extra);
                  },
                };
                const delivered = await eslintFlow.runCommand({
                  ...initDeps,
                  refresh: eslintFlow.parseArgs(rawArgs).refresh,
                });
                if (!delivered) {
                  await safeLog(
                    state,
                    "info",
                    "df-init-eslint: already wired or nothing to do, staying silent (no handoff)",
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
          "could not register df-init-eslint command; eslint setup unavailable",
          {
            error: String(err),
          },
        );
      }
    }

    // 3c-quinquies) manual producer setup — server-side
    // `/df-init-manual` through `ctx.command.transform` (same shape as
    // `/df-init-tsc`). Nothing is detected: the operator declares the
    // scope/check/producer/format quadruple in the invocation, the
    // flow trial-runs the declared producer through the declared
    // translator, and writes the block. Conditional registration: the
    // flow lives in the companion — when the host loads it before
    // core, a present flow registers the command and an absent flow
    // offers nothing (help matches capability).
    const manualFlow = getInitFlow("manual");
    if (manualFlow === undefined) {
      await safeLog(state, "info", "df-init-manual unavailable: no manual init flow is registered");
    } else {
      try {
        trackRegistration(
          await ctx.command.transform((editor) => {
            editor.add({
              name: "df-init-manual",
              description:
                'Wire a manually declared attribution entry into .dev-framework.yml: trial-run the declared producer through its declared translator, write the attribution block (active or inert), and hand the report to the agent. Declare with --check "..." --producer "..." --format <key> [--scope <dir>]. Safe to re-run; reports status when already wired. --refresh re-syncs from the re-declared quadruple.',
              execute: async (invocation) => {
                if (getActiveState() !== state) {
                  throw new Error(
                    "Cannot wire manual attribution: the plugin session state changed " +
                      "(teardown or reload raced the command); retry /df-init-manual.",
                  );
                }
                // Interim feedback: the TUI shows nothing while the trial
                // runs, so toast first. Best-effort — a toast failure never
                // fails the wiring itself.
                if (notifyToast !== undefined) {
                  await notifyToast({
                    title: "df-init-manual",
                    message: "df-init-manual: initializing — trial-running the declared producer…",
                    variant: "info",
                  }).catch(() => undefined);
                }
                const [{ extractObjectiveText }] = await Promise.all([
                  import("../../core/goal.js"),
                ]);
                const rawArgs = extractObjectiveText(invocation.prompt);
                const initDeps: Omit<ProducerInitCommandDeps, "refresh"> = {
                  directory: state.directory,
                  run: state.run,
                  delivery: invocation.delivery,
                  checkAlive: () => {
                    if (getActiveState() !== state) {
                      throw new Error(
                        "manual wiring was superseded mid-run (teardown or reload raced the command); " +
                          "retry /df-init-manual — a re-run reports status without touching anything.",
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
                            title: "df-init-manual",
                            message: text,
                            variant: "info",
                          }).catch(() => undefined);
                        },
                  note: async (level, message, extra) => {
                    await safeLog(state, level, message, extra);
                  },
                };
                const parsed = manualFlow.parseArgs(rawArgs);
                const delivered = await manualFlow.runCommand({
                  ...initDeps,
                  refresh: parsed.refresh,
                  manual: parsed.manual,
                });
                if (!delivered) {
                  await safeLog(
                    state,
                    "info",
                    "df-init-manual: already wired or nothing to do, staying silent (no handoff)",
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
          "could not register df-init-manual command; manual setup unavailable",
          {
            error: String(err),
          },
        );
      }
    }

    // 3d) Template refresh — server-side `/df-update` through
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
              if (getActiveState() !== state) {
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
                  if (getActiveState() !== state) {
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

    // 4) Event subscription — file tracking + gate enforcement net.
    // Runs the gate on `session.idle` for the boundaries the §1b hook
    // skipped (interruption, failure, steer-parked drains) or for builds
    // without the hook. Skips when the hook just handled the same boundary
    // (dedup map). Synthetic-first admit: after the execution ended, a
    // synthetic message is the quietest wake; prompt is the fallback.
    const controller = new AbortController();
    const eventLoop = (async () => {
      try {
        for await (const rawEvent of ctx.event.subscribe({ signal: controller.signal })) {
          // Stale-loop guard: a previous setup's loop must exit rather than
          // hijack a newer setup's state (duplicate gate re-prompts / lint).
          if (getActiveState() !== state) return;
          const event = rawEvent as { type: string; data?: unknown; properties?: unknown } & Record<
            string,
            unknown
          >;
          const type = event.type;

          if (isSessionCreatedEvent(type)) {
            const sid = getEventSessionID(event);
            if (sid) markSessionCreated(state.sessionActivity, sid);
            continue;
          }

          if (isSessionDeletedEvent(type)) {
            // session.deleted: cleanup block counts + stuck snapshots
            // (memory + storage), the idle dedup stamp, and the startup
            // registries (directory mapping + drift-mention seen-set).
            const sid = getEventSessionID(event);
            if (sid) {
              await state.blocks.clear(sid);
              await state.stuckSnapshots.clear(sid);
              state.lastIdleHandled.delete(sid);
              state.noticeKeys.delete(sid);
              clearSessionActivity(state.sessionActivity, sid);
              if (state.lastNotice?.sessionID === sid) state.lastNotice = undefined;
              clearSessionDirectory(sid);
            }
            continue;
          }

          if (isFilesystemChangedEvent(type)) {
            if (getActiveState() !== state) return;
            await reloadConfigIfChanged(state);
            if (state.config.profile === "off") continue;
            const filePath = getEventFilePath(event);
            if (!filePath) continue;
            // Fallback path (primary is `execute.after` since Phase 24): the
            // tracker is add-idempotent, so a file already seen via
            // `execute.after` just logs at debug instead of linting twice.
            if (state.tracker.has(filePath, state.directory)) {
              await safeLog(
                state,
                "debug",
                `already tracked ${filePath} (skipping fallback lint; execute.after is primary)`,
                { filePath },
              );
              continue;
            }
            state.tracker.add(filePath, state.directory);
            await runPerEditLint(state, filePath);
            continue;
          }

          if (isIdleEvent(event as { type: string; data?: unknown; properties?: unknown })) {
            if (getActiveState() !== state) return;
            await reloadConfigIfChanged(state);
            if (state.config.profile === "off") continue;
            if (!state.config.gate) {
              await safeLog(
                state,
                "warn",
                "plugin config is incomplete (missing gate section), skipping completion gate",
                {
                  directory: state.directory,
                },
              );
              continue;
            }
            const sessionID = getEventSessionID(event);
            if (!sessionID) continue;
            // Same child-session skip as the hook lever above: no duty, no
            // verdict, no re-prompt — the parent answers for the tree.
            const child = await resolveChildSession(sessionID, sessionGetter);
            if (child.isChild) {
              await safeLog(
                state,
                "debug",
                "completion gate skipped: child session owes no review duty",
                { sessionID, depth: child.depth },
              );
              continue;
            }
            // The §1b hook completed an evaluation for this boundary — one
            // boundary, one gate run. (Deliberately not stamped here: only
            // the hook stamps, so a hook that never fires can never be
            // starved by the net.)
            if (wasIdleHandledRecently(state, sessionID)) continue;
            // In-flight guard (mirrors the hook lever): a hook evaluation
            // still running for this session means this boundary is already
            // being evaluated — do not start a second suite. Held through
            // the admit below: a hook firing mid-admit must see this
            // boundary as in-flight, not start a second suite.
            if (state.inFlightGate.has(sessionID)) continue;
            state.inFlightGate.add(sessionID);
            try {
              const verdict: CompletionVerdict = await runCompletion(state, sessionID);
              // Cancelled evaluations abstain like hook throws (plan 33
              // WP-13.3): unstamped, so a later boundary retries.
              if (verdict.decision === "cancelled") {
                continue;
              }
              if (verdict.decision === "notice") {
                await actOnVerdict(state, verdict);
                continue;
              }
              if (state.continuationLevel === undefined) {
                state.continuationLevel = "fallback";
                stampRuntimeStatus(
                  state.directory,
                  idleHookVia,
                  "fallback",
                  undefined,
                  state.config.update.exclude,
                );
              }
              const message = await actOnVerdict(state, verdict);
              if (message === null) continue;
              const blockInfo =
                verdict.decision === "blocked"
                  ? ` (block ${verdict.blockCount}/${verdict.maxBlocks})`
                  : "";
              // blocked -> admit a continuation (net for the boundaries the
              // hook skipped: interruption, failure, steer-parked drains).
              try {
                // Stale-loop recheck: a teardown + newer setup() mid-gate owns
                // this boundary now — do not admit with stale state/verdict.
                if (getActiveState() !== state) return;
                // Prefer synthetic (quiet wake, no user turn); fallback to prompt if synthetic not available
                if (typeof ctx.session.synthetic === "function") {
                  await ctx.session.synthetic({ sessionID, text: message });
                } else if (typeof ctx.session.prompt === "function") {
                  await ctx.session.prompt({ sessionID, text: message });
                } else {
                  await safeLog(
                    state,
                    "error",
                    `gate blocked but no session prompt API available: ${message}`,
                  );
                }
                await safeLog(
                  state,
                  "info",
                  `completion gate re-prompted session ${sessionID}${blockInfo}`,
                );
              } catch (err) {
                await safeLog(
                  state,
                  "error",
                  `failed to re-prompt session ${sessionID} after gate block: ${String(err)}`,
                  {
                    sessionID,
                  },
                );
              }
            } finally {
              state.inFlightGate.delete(sessionID);
            }
          }
        }
      } catch (err) {
        if ((err as Error)?.name === "AbortError") {
          // normal on dispose
          return;
        }
        await safeLog(state, "error", `event loop error: ${String(err)}`);
      }
    })();

    // Ensure the loop doesn't block setup
    void eventLoop;

    return async () => {
      controller.abort();
      // Unregister every hook/transform registered by this setup() so a
      // teardown/reload (e.g. session_move into a worktree) does not leave
      // stale closures alive. Disposal failures are ignored — the
      // stale-hook guard (`getActiveState() !== state` → no-op / fail-open) keeps
      // the session usable regardless.
      for (const registration of registrations) {
        try {
          await registration.dispose();
        } catch {
          // ignore — stale-hook guard is the safety net
        }
      }
      // Only clear the singleton if it is still ours; a newer setup() may
      // already have replaced it (reload race).
      if (getActiveState() === state) {
        setActiveState(null);
      }
    };
  },
});

export default plugin;
