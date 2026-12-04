/**
 * Shared per-project template-update flow: the `/df-update` server command
 * brings a deployment's shipped files current with per-file approval.
 *
 * Detection runs in code (`statusTemplates` — the same comparison `df init`
 * uses); diffing, presenting, and applying stay with the agent, which hands
 * each drifted file to the user before touching it. There is no auto-apply
 * path by construction. The user config (`.dev-framework.yml`, or the legacy
 * `.opencode-dev-framework.yml`) is structurally out of scope: it was never
 * in the template set.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TemplateStatus } from "./installer.js";
import {
  DSH_SKILL_ROOTS,
  readFileSafe,
  statusMirror,
  statusTemplates,
  TEMPLATES_DIR,
} from "./installer.js";
import type { TemplateState } from "./runtime-status.js";

export interface TemplateDrift {
  /** Shipped files present and identical. */
  current: string[];
  /** Shipped files present with different content — offer refresh. */
  refresh: string[];
  /** Shipped files absent — offer add (reads as botched/partial install). */
  add: string[];
  /** True when no templates are installed at all — redirect to `/df-init`.
   * Mirror copies never count: they are derived output, not the install. */
  empty: boolean;
}

/**
 * In-flight drift scans by `directory + mirror-root` (plan 33 WP-09.1):
 * concurrent identical `checkTemplateUpdates` calls share one scan and
 * one result. The entry is removed in `finally`, so only concurrent work
 * shares — a later sequential call rescans live files, and a failed scan
 * is never cached as current (the rejection propagates to all waiters
 * and the next call retries with a fresh scan). No TTL, no
 * "templates current" memo: staleness would mask real drift.
 */
const inFlightScans = new Map<string, Promise<TemplateDrift>>();

function scanKey(directory: string, skillMirrorRoot?: string): string {
  return `${directory}\0${skillMirrorRoot ?? ""}`;
}

export async function checkTemplateUpdates(
  directory: string,
  skillMirrorRoot?: string,
): Promise<TemplateDrift> {
  const key = scanKey(directory, skillMirrorRoot);
  const inFlight = inFlightScans.get(key);
  if (inFlight !== undefined) {
    return inFlight;
  }
  const scan = runTemplateScan(directory, skillMirrorRoot);
  inFlightScans.set(key, scan);
  try {
    return await scan;
  } finally {
    if (inFlightScans.get(key) === scan) {
      inFlightScans.delete(key);
    }
  }
}

async function runTemplateScan(
  directory: string,
  skillMirrorRoot?: string,
): Promise<TemplateDrift> {
  const status: TemplateStatus = await statusTemplates(directory);
  const drift: TemplateDrift = {
    current: [...status.present],
    refresh: [...status.different],
    add: [...status.missing],
    // Deliberately template-only: the mirror is derived output, not the
    // install. A populated mirror must never mask missing templates and
    // suppress the /df-init redirect — an unloadable setup with no
    // templates needs reinstalling, not mirror diffing.
    empty: status.present.length === 0 && status.different.length === 0,
  };
  // Mirror maintenance: a host-scanned skill copy that is missing or
  // edited-out-of-sync leaves the setup unloadable, so it reads as drift
  // exactly like a template file. Unset means no mirror to maintain.
  if (skillMirrorRoot !== undefined) {
    const mirror = await statusMirror(directory, skillMirrorRoot);
    drift.current.push(...mirror.present);
    drift.refresh.push(...mirror.different);
    drift.add.push(...mirror.missing);
  }
  return drift;
}

/** One drifted file with its server-side unified diff (fast path). */
export interface TemplateFileDiff {
  /** Deployment-relative path (mirror path for DSH skill copies). */
  file: string;
  /** Unified diff (deployed → shipped), or new-file preview for adds. */
  diff: string;
  /** True when the diff was capped and the tail omitted. */
  truncated: boolean;
  /** True for adds (file absent — preview of shipped content). */
  isAdd: boolean;
}

/** Max diff lines rendered per file (fast path stays scannable). */
export const MAX_TEMPLATE_DIFF_LINES = 80;

/** Max diff characters across all files in one prompt. */
export const MAX_TEMPLATE_DIFF_CHARS = 12000;

/** Map a deployment path to its shipped-template path. Mirror copies
 * (`.dsh/skills/<name>/SKILL.md`) map back to their
 * `.opencode/skills/<name>/SKILL.md` source; everything else ships
 * under the same relative path. */
export function shippedTemplatePath(file: string, skillMirrorRoot?: string): string {
  if (skillMirrorRoot !== undefined) {
    const prefix = skillMirrorRoot.replace(/\/$/, "");
    if (file === prefix || file.startsWith(`${prefix}/`)) {
      const rest = file === prefix ? "" : file.slice(prefix.length + 1);
      return `.opencode/skills/${rest}`;
    }
  }
  for (const root of DSH_SKILL_ROOTS) {
    if (file.startsWith(`${root}/`)) {
      return `.opencode/skills/${file.slice(root.length + 1)}`;
    }
  }
  return file;
}

/** Minimal line diff: common prefix/suffix trimmed, the middle emitted
 * as removed then added with 3 context lines. O(n), dependency-free —
 * exact minimality is not needed for approval review. */
export function unifiedFileDiff(oldText: string, newText: string, file: string): string {
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const ctx = 3;
  const from = Math.max(0, prefix - ctx);
  const toOld = oldLines.length - suffix;
  const toNew = newLines.length - suffix;
  const out = [`--- deployed/${file}`, `+++ shipped/${file}`];
  for (let i = from; i < prefix; i++) {
    out.push(` ${oldLines[i]}`);
  }
  for (let i = prefix; i < toOld; i++) {
    out.push(`-${oldLines[i]}`);
  }
  for (let i = prefix; i < toNew; i++) {
    out.push(`+${newLines[i]}`);
  }
  const tailFrom = Math.min(Math.max(toOld, oldLines.length - suffix), oldLines.length);
  const tailEnd = Math.min(tailFrom + ctx, oldLines.length);
  for (let i = tailFrom; i < tailEnd; i++) {
    out.push(` ${oldLines[i]}`);
  }
  return out.join("\n");
}

function capLines(text: string, maxLines: number): { text: string; truncated: boolean } {
  const lines = text.split("\n");
  if (lines.length <= maxLines) {
    return { text, truncated: false };
  }
  return {
    text: [...lines.slice(0, maxLines), "(truncated — full file in shipment)"].join("\n"),
    truncated: true,
  };
}

/**
 * Load server-side diffs for every drifted file (refresh + add). Reads
 * both sides directly — no agent bash discovery. Caps per-file lines
 * and total characters; excess sets `truncated` rather than throwing.
 * Unreadable pairs are skipped (the file list above still names them).
 */
export async function loadTemplateDiffs(
  directory: string,
  drift: TemplateDrift,
  skillMirrorRoot?: string,
): Promise<TemplateFileDiff[]> {
  const diffs: TemplateFileDiff[] = [];
  let chars = 0;
  const push = (entry: TemplateFileDiff) => {
    if (chars + entry.diff.length > MAX_TEMPLATE_DIFF_CHARS && diffs.length > 0) {
      const keep = Math.max(0, MAX_TEMPLATE_DIFF_CHARS - chars);
      entry = {
        ...entry,
        diff: `${entry.diff.slice(0, keep)}\n(truncated — budget exhausted)`,
        truncated: true,
      };
    }
    chars += entry.diff.length;
    diffs.push(entry);
  };
  for (const file of [...drift.refresh].sort()) {
    const deployed = await readFileSafe(join(directory, file));
    const shipped = await readFileSafe(
      join(TEMPLATES_DIR, shippedTemplatePath(file, skillMirrorRoot)),
    );
    if (deployed === null || shipped === null) {
      continue;
    }
    if (deployed === shipped) {
      continue;
    }
    const capped = capLines(unifiedFileDiff(deployed, shipped, file), MAX_TEMPLATE_DIFF_LINES);
    push({ file, diff: capped.text, truncated: capped.truncated, isAdd: false });
  }
  for (const file of [...drift.add].sort()) {
    const shipped = await readFileSafe(
      join(TEMPLATES_DIR, shippedTemplatePath(file, skillMirrorRoot)),
    );
    if (shipped === null) {
      continue;
    }
    const preview = capLines(
      `(new file — first lines of shipped content)\n${shipped}`,
      MAX_TEMPLATE_DIFF_LINES,
    );
    push({ file, diff: preview.text, truncated: preview.truncated, isAdd: true });
  }
  return diffs;
}

/**
 * Result of a server-side template apply.
 */
export interface ApplyTemplatesResult {
  /** Deployment paths overwritten or created from shipment. */
  applied: string[];
  /** Requested paths written to nothing, with the reason. */
  skipped: { file: string; reason: string }[];
}

/**
 * Apply refresh/add for exactly the listed deployment paths: copy the
 * shipped content over the deployment (mirror paths stay where they
 * are). Structural safety, not prompt discipline: only files present in
 * the *current* drift refresh/add lists are written — config, current,
 * and unknown paths can only ever land in `skipped`, never on disk.
 * Returns the outcome plus a re-check line so one call both applies and
 * verifies (`templates current` when nothing remains).
 */
export async function applyTemplateUpdates(
  directory: string,
  files: string[],
  skillMirrorRoot?: string,
): Promise<{ result: ApplyTemplatesResult; recheck: string }> {
  const drift = await checkTemplateUpdates(directory, skillMirrorRoot);
  const writable = new Set([...drift.refresh, ...drift.add]);
  const result: ApplyTemplatesResult = { applied: [], skipped: [] };
  const seen = new Set<string>();
  for (const raw of files) {
    const file = String(raw).replace(/\\/g, "/").replace(/^\.\//, "");
    if (file === "" || seen.has(file)) {
      continue;
    }
    seen.add(file);
    if (file.startsWith("/") || file.includes("..")) {
      result.skipped.push({ file, reason: "outside the project tree — left alone" });
      continue;
    }
    if (!writable.has(file)) {
      result.skipped.push({ file, reason: "not in drift refresh/add — left alone" });
      continue;
    }
    const shipped = await readFileSafe(
      join(TEMPLATES_DIR, shippedTemplatePath(file, skillMirrorRoot)),
    );
    if (shipped === null) {
      result.skipped.push({ file, reason: "shipped source unreadable — left alone" });
      continue;
    }
    const destination = join(directory, file);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, shipped, "utf8");
    result.applied.push(file);
    writable.delete(file);
  }
  const lines = [
    `Applied ${result.applied.length} file(s)${result.skipped.length > 0 ? `, skipped ${result.skipped.length}` : ""}.`,
  ];
  for (const file of result.applied) {
    lines.push(`- ${file} — refreshed to shipped`);
  }
  for (const entry of result.skipped) {
    lines.push(`- ${entry.file} — skipped (${entry.reason})`);
  }
  const remaining = await checkTemplateUpdates(directory, skillMirrorRoot);
  lines.push(
    remaining.refresh.length === 0 && remaining.add.length === 0
      ? "templates current"
      : `remaining drift: ${remaining.refresh.length} to refresh, ${remaining.add.length} to add`,
  );
  return { result, recheck: lines.join("\n") };
}

/**
 * Compose the prompt text the `/df-update` command submits back to the
 * session. An installed-but-current tree reports status; an empty tree
 * redirects to `/df-init`; a drifted tree hands the agent the lists plus
 * standing instructions (present per file, apply only what is approved).
 *
 * When `diffs` are supplied (the fast path — `loadTemplateDiffs` reads
 * both sides server-side), they render inline and the agent applies via
 * a second `dev_framework_update` call with `apply` — no bash discovery,
 * no manual copies. When omitted, the prompt falls back to the
 * self-serve diff instruction.
 */
export function composeUpdatePrompt(
  drift: TemplateDrift,
  directory: string,
  diffs?: TemplateFileDiff[],
): string {
  const total = drift.current.length + drift.refresh.length + drift.add.length;
  if (drift.empty) {
    return [
      `No opencode-dev-framework templates are installed in ${directory}.`,
      "Run /df-init for the full first-time setup instead of adding files piecemeal.",
    ].join("\n");
  }
  if (drift.refresh.length === 0 && drift.add.length === 0) {
    return [
      `opencode-dev-framework templates in ${directory} are current: ` +
        `${drift.current.length}/${total} shipped files match.`,
      "Nothing to do.",
    ].join("\n");
  }
  const lines = [
    `opencode-dev-framework template drift in ${directory}: ` +
      `${drift.current.length}/${total} current, ` +
      `${drift.refresh.length} to refresh, ${drift.add.length} to add.`,
  ];
  if (drift.refresh.length > 0) {
    lines.push("", "Refresh (differs from shipped):", ...drift.refresh.map((f) => `- ${f}`));
  }
  if (drift.add.length > 0) {
    lines.push(
      "",
      "Add (shipped, absent — likely a partial install):",
      ...drift.add.map((f) => `- ${f}`),
    );
  }
  if (diffs !== undefined && diffs.length > 0) {
    lines.push("", "Diffs (included — do not run your own diff or bash discovery):");
    for (const entry of diffs) {
      lines.push(
        "",
        `--- ${entry.file}${entry.isAdd ? " (new file)" : ""} ---`,
        "```diff",
        entry.diff,
        "```",
      );
    }
    lines.push(
      "",
      "Ask exactly ONE approval question (multi-select, one option per file, " +
        "all selected by default) and apply by calling dev_framework_update again " +
        "with { apply: [...] } listing only the approved deployment paths — " +
        "the tool copies and re-verifies server-side. Never copy files yourself, " +
        "never run your own diff commands. Never touch the config file " +
        "(`.dev-framework.yml`, or legacy `.opencode-dev-framework.yml`) — it is user " +
        "config, not a shipped template (the tool refuses it structurally).",
    );
    return lines.join("\n");
  }
  lines.push(
    "",
    "Bring the deployment current from the lists above. For each refresh file, " +
      "run diff yourself against the shipped template, present the per-file diff, " +
      "and overwrite only what the user approves. For each add file, present what it " +
      "is and add only what the user approves. Never touch the config file " +
      "(`.dev-framework.yml`, or legacy `.opencode-dev-framework.yml`) — it is user " +
      "config, not a shipped template. " +
      "Report what was applied and what was left alone.",
  );
  return lines.join("\n");
}

/**
 * Summarize drift for the runtime snapshot (`/df-runtime` renders one of
 * three states: up to date, drifted, nothing installed). Pure; counts
 * only, no file lists.
 */
export function summarizeDrift(drift: TemplateDrift): TemplateState {
  const total = drift.current.length + drift.refresh.length + drift.add.length;
  if (drift.empty) {
    return { state: "empty", current: 0, total, refresh: 0, add: drift.add.length };
  }
  if (drift.refresh.length === 0 && drift.add.length === 0) {
    return { state: "current", current: drift.current.length, total, refresh: 0, add: 0 };
  }
  return {
    state: "drifted",
    current: drift.current.length,
    total,
    refresh: drift.refresh.length,
    add: drift.add.length,
  };
}

/**
 * Whether the drift needs an agent handoff (a turn). Drifted trees do
 * (the agent must diff, present per file, and get approval), and empty
 * trees do too (the `/df-init` redirect guides someone who just invoked
 * the command while exploring — silence would leave zero feedback that
 * anything ran). Current trees ("nothing to do") stay silent: an empty
 * tree's missing files already read as `add`, so the two length checks
 * below cover all three cases with no special-casing.
 */
export function needsAgentHandoff(drift: TemplateDrift): boolean {
  return drift.refresh.length > 0 || drift.add.length > 0;
}

/**
 * One-line startup mention for template drift, or null when there is
 * nothing to say. Installed-but-current and empty trees stay silent: the
 * mention covers drift only (an empty tree is `/df-init` territory, and
 * the command itself already redirects there — no new nag is invented).
 *
 * Deliberately FYI-only, never an instruction: the mention shares the
 * turn with the user's real request, so acting on it would hijack that
 * request for housekeeping. The agent handles the user's request first,
 * notes drift briefly at the end, and starts the update only when the
 * user asks (explicit `/df-update` / `dev_framework_update`).
 */
export function driftMentionLine(drift: TemplateDrift): string | null {
  if (drift.empty || (drift.refresh.length === 0 && drift.add.length === 0)) {
    return null;
  }
  const parts: string[] = [];
  if (drift.refresh.length > 0) {
    parts.push(`${drift.refresh.length} to refresh`);
  }
  if (drift.add.length > 0) {
    parts.push(`${drift.add.length} to add`);
  }
  return (
    `opencode-dev-framework templates have drifted (${parts.join(", ")}). ` +
    `Do not start the update now — handle the user's request first, mention ` +
    `drift briefly at the end, and update only if the user asks (explicit ` +
    `/df-update or dev_framework_update).`
  );
}

export interface UpdateCommandDeps {
  directory: string;
  delivery: unknown;
  /**
   * Skill mirror root to include in drift (same capability as
   * `skillMirrorRoot` on the init side). Unset: drift covers the
   * template set only.
   */
  skillMirrorRoot?: string;
  /** Throws when the owning setup/state went stale mid-check. */
  checkAlive: () => void;
  /** Deliver the report to the session; throws on transport failure. */
  deliver: (text: string, delivery: unknown) => Promise<void>;
}

/**
 * Execute the `/df-update` command with injected dependencies (pure policy,
 * testable without a plugin context). Check, re-check liveness across the
 * await, then deliver — but only when the drift needs an agent handoff.
 * A current tree returns `false` without delivering: the server command
 * API returns void, so any delivery costs a full agent turn, and a
 * "nothing to do" turn is pure waste. A delivery failure throws: the check
 * succeeded, only the handoff back failed, and the message says how to
 * recover. Returns whether the handoff was delivered.
 */
export async function runUpdateCommand(deps: UpdateCommandDeps): Promise<boolean> {
  const drift = await checkTemplateUpdates(deps.directory, deps.skillMirrorRoot);
  deps.checkAlive();
  if (!needsAgentHandoff(drift)) {
    return false;
  }
  const diffs = await loadTemplateDiffs(deps.directory, drift, deps.skillMirrorRoot);
  const text = composeUpdatePrompt(drift, deps.directory, diffs);
  try {
    await deps.deliver(text, deps.delivery);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `df-update detected drift (${drift.refresh.length} to refresh, ${drift.add.length} to add) ` +
        `but the handoff back to the session failed (${detail}); retry /df-update — it only reads, never writes.`,
    );
  }
  return true;
}
