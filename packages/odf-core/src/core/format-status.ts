import { getInitFlow, initFlowLabels } from "./attribution.js";
import { PREFLIGHT_ARTIFACT_REL } from "./paths.js";
import type { HookState } from "./registry.js";
import type { RuntimeStatus, TemplateState } from "./runtime-status.js";
import type { ResolvedConfig } from "./types.js";

/**
 * One-line template drift state for `/df-runtime`: up to date, drifted
 * (run `/df-update`), or nothing installed (run `/df-init`). Absent
 * state (older snapshot) renders as unknown, never as current.
 */
export function renderTemplateState(templates: TemplateState | undefined): string {
  if (templates === undefined) {
    return "Templates: state unknown (no report yet)";
  }
  if (templates.state === "empty") {
    return "Templates: not installed — run /df-init";
  }
  if (templates.state === "current") {
    return `Templates: up to date (${templates.current}/${templates.total} match)`;
  }
  return (
    `Templates: drifted (${templates.refresh} to refresh, ${templates.add} to add) ` +
    "— run /df-update"
  );
}

function formatCommandMap(
  map: ResolvedConfig["commands"]["lint"] | undefined,
  indent: string,
): string {
  if (map === undefined) {
    return `${indent}(not configured)`;
  }
  if (typeof map === "string") {
    return `${indent}${map}`;
  }
  const entries = Object.entries(map);
  if (entries.length === 0) {
    return `${indent}(not configured)`;
  }
  return entries.map(([ext, cmd]) => `${indent}${ext}: ${cmd}`).join("\n");
}

function formatRules(rules: ResolvedConfig["rules"] | undefined): string {
  if (rules === undefined) {
    return "  (bundled rules)";
  }
  const lines = [`  mode: ${rules.mode}`];
  if (rules.files.length === 0) {
    lines.push("  files: (none)");
  } else {
    lines.push("  files:");
    for (const file of rules.files) {
      lines.push(`    - ${file}`);
    }
  }
  return lines.join("\n");
}

/**
 * Render the config-only portion of the status summary.
 *
 * This is shared between the server-side `/df-status` tool and the TUI plugin,
 * which does not have access to live hook state.
 *
 * `formatOwner` names who runs the configured formatter, because it differs
 * by host: OpenCode core formats (the plugin only lints), while the DSH
 * adapter formats in post-execute. Closed vocabulary (mirroring the
 * `skillAccess` capability flag in `init.ts`): core owns both wordings, so
 * no caller can inject display prose into shared output. The default
 * preserves the OpenCode text so existing callers read unchanged.
 */
export function renderConfigStatus(
  config: ResolvedConfig,
  options?: { formatOwner?: "core" | "adapter" },
): string {
  const adapterFormats = options?.formatOwner === "adapter";
  const lines: string[] = [];
  lines.push(`opencode-dev-framework status`);
  lines.push("");
  lines.push(`Profile: ${config.profile}`);
  lines.push(`Config: ${config.configPath ?? "(none — defaults to off)"}`);
  lines.push("");
  lines.push("Guardrails:");
  lines.push(`  protect_mode: ${config.protect_mode}`);
  lines.push(`  protect_off: ${config.protect_off}`);
  if (config.protect.length === 0) {
    lines.push("  protected paths: (none)");
  } else {
    lines.push("  protected paths:");
    for (const pattern of config.protect) {
      lines.push(`    - ${pattern}`);
    }
  }
  lines.push("");
  lines.push("On edit:");
  lines.push(
    `  format: ${config.on_edit.format} (${adapterFormats ? "run by this adapter — format-then-lint in post-execute" : "ignored — formatting is OpenCode core's job"})`,
  );
  lines.push(`  lint: ${config.on_edit.lint}`);
  lines.push(`  precommit: ${config.precommit}`);
  lines.push("");
  lines.push("Completion gate:");
  lines.push(`  run_typecheck: ${config.gate.run_typecheck}`);
  lines.push(`  run_tests: ${config.gate.run_tests}`);
  lines.push(`  lint_changed: ${config.gate.lint_changed}`);
  lines.push(`  require_review: ${config.gate.require_review}`);
  lines.push(`  block_on_failure: ${config.gate.block_on_failure}`);
  lines.push(`  skip_unchanged: ${config.gate.skip_unchanged}`);
  lines.push(`  scope: ${config.gate.scope}`);
  lines.push(`  timeout: ${config.gate.timeout ?? "(default)"}`);
  lines.push(`  max_blocks: ${config.gate.max_blocks}`);
  lines.push("");
  lines.push("Pre-flight:");
  if (config.preflight.length === 0) {
    lines.push("  (disabled — no preflight tasks configured)");
  } else {
    lines.push(`  artifact: ${PREFLIGHT_ARTIFACT_REL}`);
    lines.push("  tasks:");
    for (const task of config.preflight) {
      lines.push(`    - ${task}`);
    }
  }
  lines.push("");
  lines.push("Commands:");
  lines.push("  typecheck:");
  lines.push(formatCommandMap(config.commands.typecheck, "    "));
  lines.push("  test:");
  lines.push(formatCommandMap(config.commands.test, "    "));
  lines.push("  test_changed:");
  lines.push(
    config.commands.test_changed ? `    ${config.commands.test_changed}` : "    (not configured)",
  );
  lines.push("  lint:");
  lines.push(formatCommandMap(config.commands.lint, "    "));
  lines.push(
    adapterFormats
      ? "  format: (run by this adapter — format-then-lint in post-execute)"
      : "  format: (ignored — formatting is OpenCode core's job)",
  );
  lines.push(formatCommandMap(config.commands.format, "    "));
  lines.push("");
  lines.push("Constitution rules:");
  lines.push(formatRules(config.rules));
  if (config.style_guide) {
    lines.push(`  style_guide: ${config.style_guide}`);
  }

  return lines.join("\n");
}

/**
 * Render a help message listing the available dev-framework slash commands.
 * `includeGoal: false` drops `/df-goal` for hosts with no native goal
 * contract (Pi); the adapter names the gap itself so the list never
 * advertises an unregistered command.
 */
export function renderHelp(options?: { includeGoal?: boolean }): string {
  const lines: string[] = [];
  lines.push("dev-framework commands");
  lines.push("");
  lines.push("/df-status    Show the current dev-framework state");
  lines.push("/df-profile   Change the profile to off, advisory, standard, or strict");
  lines.push("/df-verify    Run the completion gate manually");
  lines.push("/df-baseline  Print, write (--write), or prune (--prune) the failure baseline");
  lines.push("/df-ignore    Ignore globs for this session (-s stores, -l lists, -r removes)");
  if (options?.includeGoal !== false) {
    lines.push("/df-goal      Start a verified native goal (verification contract + native /goal)");
  }
  lines.push("/df-init      Set up this project (scaffold, detected config, trial-run, brief)");
  // Producer commands follow the registered init flows (plan 48 slice
  // 2): a companion-less tree advertises no producer command. Command
  // names are padded to the historical width (`/df-init-semgrep` + 2).
  for (const label of initFlowLabels()) {
    const flow = getInitFlow(label);
    if (flow === undefined) continue;
    lines.push(`/df-init-${label}`.padEnd(18) + flow.helpLine);
  }
  lines.push(
    "/df-update    Apply installed-template drift now (invocation is the consent; single backup)",
  );
  lines.push("/df-help      Show this message");
  lines.push("/df-runtime   Show plugin version and live hook/gate runtime state");
  return lines.join("\n");
}

/**
 * Render a human-readable summary of the current plugin state.
 *
 * Used by the `dev_framework_status` custom tool and by the server-side
 * slash-command handler.
 */
export function renderStatus(
  config: ResolvedConfig,
  state?: HookState | null,
  options?: {
    formatOwner?: "core" | "adapter";
    /**
     * Replace the continuation block verbatim. Hosts whose gate does not
     * continue through the OpenCode idle hook pass their own honest line
     * (Pi: settlement continuation); unset keeps the idle/fallback
     * wording for the hosts that own it.
     */
    continuationLine?: string;
  },
): string {
  const lines: string[] = [renderConfigStatus(config, options)];

  if (state) {
    // Enforcement level: the `experimental.idle` hook (same-execution
    // synthetic continuation) once it has completed an evaluation, else
    // the `event.subscribe` idle re-prompt net.
    lines.push("");
    if (options?.continuationLine !== undefined) {
      lines.push(options.continuationLine);
    } else if (state.continuationLevel === "idle") {
      lines.push(
        `Continuation (idle): active — gate failures continue the same execution via synthetic`,
      );
    } else {
      lines.push(`Continuation (idle): not dispatched — event-subscribe fallback`);
    }

    if (config.precommit === "auto") {
      lines.push(
        `  pre-commit binary available: ${state.precommitAvailable === true ? "yes" : state.precommitAvailable === false ? "no" : "not checked yet"}`,
      );
    }

    const changedFiles = state.tracker.getChangedFiles();
    lines.push("");
    lines.push(`Changed files tracked: ${changedFiles.length}`);
    if (changedFiles.length > 0) {
      for (const file of changedFiles) {
        lines.push(`  - ${file}`);
      }
    }

    if (state.attributionRows?.rows !== undefined && state.attributionRows.rows.length > 0) {
      lines.push("");
      lines.push("Attribution blocks (last gate evaluation):");
      for (const row of state.attributionRows.rows) {
        lines.push(`  ${row}`);
      }
    }

    if (state.lastNotice !== undefined) {
      lines.push("");
      lines.push("Last dirty-tree notice (unverified; user action required):");
      for (const file of state.lastNotice.changedFiles) {
        lines.push(`  - ${file}`);
      }
    }

    if (state.blockCounts.size > 0) {
      lines.push("");
      lines.push("Completion gate blocks this session:");
      for (const [sessionID, count] of state.blockCounts) {
        lines.push(`  ${sessionID}: ${count}/${config.gate.max_blocks}`);
      }
    }

    if (state.seams !== undefined) {
      lines.push("");
      lines.push("Host seams:");
      lines.push(
        `  tools: ${state.seams.tools ? "available (agent tools live)" : "unavailable (commands only)"}`,
      );
      lines.push(
        `  goals: ${state.seams.goals ? "available" : "unavailable (df-goal degrades to error text)"}`,
      );
      lines.push(
        `  approval: ${state.seams.approval ? "available (warns ask the human)" : "unavailable (warns allow + log)"}`,
      );
      lines.push(
        `  subagents: ${state.seams.subagents ? "available (specialists dispatch as children)" : "unavailable (review runs inline)"}`,
      );
      lines.push(
        `  presets: ${state.seams.agentPresets ? "available (reviewers run read-only)" : "unavailable (prompt-level restriction + guards)"}`,
      );
      lines.push(
        `  sessionQuery: ${state.seams.sessionQuery ? "available (continuity probe reads the session log)" : "unavailable (continuity unknown)"}`,
      );
    }
  }

  return lines.join("\n");
}

/**
 * Render the runtime snapshot for the TUI `/df-runtime` command: plugin
 * version, which session-hook method the core accepted, dispatch
 * history, and template drift state. A null snapshot (server hasn't
 * reported yet) renders as such — never as a negative claim about the
 * hook. A snapshot without template state (older server) says unknown.
 */
/**
 * One-block runtime summary for the `df status` CLI (outside any
 * session, so it can diagnose the case the in-session renderers
 * cannot: the plugin never loaded for this directory at all). The
 * plugin stamps the snapshot at every setup(), so an absent snapshot
 * means no running backend has loaded the plugin here — most often
 * because a shared backend started from another project is serving
 * this one. Stated as a possibility to check, never as a verdict:
 * a project that simply has not run a session yet looks identical.
 */
export function renderRuntimeStatusLine(snapshot: RuntimeStatus | null): string[] {
  if (snapshot === null) {
    return [
      "Runtime: no snapshot recorded for this directory — the server plugin has not loaded here yet.",
      "  If sessions ran in this project with no framework activity, a shared opencode",
      "  backend started from another project is the likely cause: start OpenCode from",
      "  this project instead (headless runs: add --standalone).",
    ];
  }
  const hook =
    snapshot.idleHookVia === "none"
      ? "idle hook: none (event-subscribe fallback only)"
      : `idle hook: ${snapshot.idleHookVia}`;
  return [
    `Runtime: framework v${snapshot.frameworkVersion} (snapshot as of ${snapshot.updatedAt}; ${hook})`,
  ];
}

export function renderRuntimeStatus(snapshot: RuntimeStatus | null): string {
  const lines: string[] = ["dev-framework runtime", ""];
  if (snapshot === null) {
    lines.push("No runtime snapshot reported yet — open a session in this");
    lines.push("project so the server plugin can record hook state.");
    return lines.join("\n");
  }
  lines.push(`Framework: v${snapshot.frameworkVersion} (snapshot as of ${snapshot.updatedAt})`);
  lines.push(renderTemplateState(snapshot.templates));
  lines.push(
    snapshot.idleHookVia === "none"
      ? "Idle hook: not registered — event-subscribe fallback only"
      : snapshot.idleHookVia === "turn-stopping"
        ? "Turn-stopping hook: pre-terminal — standard/strict red gates block stopping until pass or stand-down"
        : snapshot.idleHookVia === "settlement"
          ? "Settlement hook: agent_before_settle — standard/strict red gates request one continuation until pass or stand-down"
          : `Idle hook: registered via ${snapshot.idleHookVia}`,
  );
  if (snapshot.continuation === "idle") {
    lines.push("Continuation: active — gate failures continue the same execution");
  } else if (snapshot.continuation === "fallback") {
    lines.push("Continuation: event-subscribe fallback fired for a skipped boundary");
  } else {
    lines.push("Continuation: armed — registered, not yet dispatched");
  }
  return lines.join("\n");
}
