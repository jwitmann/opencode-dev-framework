/**
 * Shared per-project template-update flow: the `/df-update` server command
 * and the `dev_framework_update` tool back up, apply, and report in one
 * call. The trigger is the consent — there is no per-file approval —
 * and the single backup under `.dev-framework/backup/` is the safety net.
 * Excluded paths (`update.exclude`) never reach the scan results. The user
 * config (`.dev-framework.yml`, or the legacy `.opencode-dev-framework.yml`)
 * is structurally out of scope: it was never in the template set.
 */

import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { compileGlobMatchers } from "./command-utils.js";
import {
  DSH_SKILL_ROOTS,
  ensureBaselineGitignore,
  readFileSafe,
  statusMirror,
  statusTemplates,
  TEMPLATES_DIR,
  type TemplateStatus,
} from "./installer.js";
import { FRAMEWORK_DIR } from "./paths.js";
import type { TemplateState } from "./runtime-status.js";

export interface TemplateDrift {
  /** Shipped files present and identical. */
  current: string[];
  /** Shipped files present with different content — refresh on update. */
  refresh: string[];
  /** Shipped files absent — add on update (reads as botched/partial install). */
  add: string[];
  /** Drifted files left alone by `update.exclude` — never reported, never written. */
  excluded: string[];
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

function scanKey(directory: string, skillMirrorRoot?: string, exclude?: readonly string[]): string {
  return `${directory}\0${skillMirrorRoot ?? ""}\0${exclude?.join("\n") ?? ""}`;
}

export async function checkTemplateUpdates(
  directory: string,
  skillMirrorRoot?: string,
  exclude?: readonly string[],
): Promise<TemplateDrift> {
  const key = scanKey(directory, skillMirrorRoot, exclude);
  const inFlight = inFlightScans.get(key);
  if (inFlight !== undefined) {
    return inFlight;
  }
  const scan = runTemplateScan(directory, skillMirrorRoot, exclude);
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
  exclude?: readonly string[],
): Promise<TemplateDrift> {
  const status: TemplateStatus = await statusTemplates(directory);
  const matchers = (exclude ?? []).length > 0 ? compileGlobMatchers(exclude ?? []) : [];
  const isExcluded = (file: string): boolean => matchers.some((matcher) => matcher.match(file));
  const excluded: string[] = [];
  const keep = (file: string): boolean => {
    if (isExcluded(file)) {
      excluded.push(file);
      return false;
    }
    return true;
  };
  const drift: TemplateDrift = {
    current: status.present.filter(keep),
    refresh: status.different.filter(keep),
    add: status.missing.filter(keep),
    excluded,
    // Deliberately template-only: the mirror is derived output, not the
    // install. A populated mirror must never mask missing templates and
    // suppress the /df-init redirect — an unloadable setup with no
    // templates needs reinstalling, not mirror diffing.
    empty: status.present.length === 0 && status.different.length === 0,
  };
  // Mirror maintenance: a host-scanned skill copy that is missing or
  // edited-out-of-sync leaves the setup unloadable, so it reads as drift
  // exactly like a template file. Unset means no mirror to maintain.
  // Exclusion applies here too: the same matcher set filters mirror drift.
  if (skillMirrorRoot !== undefined) {
    const mirror = await statusMirror(directory, skillMirrorRoot);
    drift.current.push(...mirror.present.filter(keep));
    drift.refresh.push(...mirror.different.filter(keep));
    drift.add.push(...mirror.missing.filter(keep));
  }
  return drift;
}

/** Single backup directory holding the overwritten files from the last
 * update (`.dev-framework/backup/`). One backup only, replaced on each
 * run — history would be clutter for an explicitly triggered operation. */
export const UPDATE_BACKUP_DIR = `${FRAMEWORK_DIR}/backup`;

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

/**
 * Result of a server-side template apply-all.
 */
export interface ApplyTemplatesResult {
  /** Deployment paths overwritten or created from shipment. */
  applied: string[];
  /** Drifted paths skipped with the reason (unreadable shipment only —
   * exclusion is filtered at scan time and reported via `excluded`). */
  skipped: { file: string; reason: string }[];
  /** Files left alone by `update.exclude`, from the pre-apply scan. */
  excluded: string[];
  /** Overwritten files saved, or 0 when nothing was overwritten. */
  backupCount: number;
}

/**
 * Serialize backup+apply per directory: two overlapping updates on the
 * same tree would otherwise interleave clear-and-fill on the single
 * backup dir while each report claims its own saves. The drift scan
 * stays shareable (`inFlightScans`); only the write sequence serializes.
 */
const applyLocks = new Map<string, Promise<void>>();

async function withApplyLock<T>(directory: string, fn: () => Promise<T>): Promise<T> {
  const prior = applyLocks.get(directory) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prior.then(() => current);
  applyLocks.set(directory, tail);
  await prior;
  try {
    return await fn();
  } finally {
    release();
    void tail.then(() => {
      if (applyLocks.get(directory) === tail) {
        applyLocks.delete(directory);
      }
    });
  }
}

/**
 * Save live contents under `.dev-framework/backup/`, clearing the
 * previous backup first — but only when at least one file actually
 * needs saving. A run that backs up nothing leaves the previous
 * backup untouched, so invoking the update on a current tree never
 * destroys the last real safety net.
 */
async function createBackup(
  directory: string,
  live: ReadonlyMap<string, string | null>,
): Promise<{ dest: string; cleared: boolean; saved: Set<string>; count: number }> {
  const dest = join(directory, UPDATE_BACKUP_DIR);
  const state = { dest, cleared: false, saved: new Set<string>(), count: 0 };
  for (const [file, content] of [...live].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (content === null) {
      continue;
    }
    if (!state.cleared) {
      await rm(dest, { recursive: true, force: true });
      await mkdir(dest, { recursive: true });
      state.cleared = true;
    }
    const target = join(dest, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
    state.saved.add(file);
    state.count += 1;
  }
  return state;
}

/**
 * Apply every drifted file: the trigger is the consent, so there is no
 * per-file approval and no `files` list. Live contents are backed up
 * first (single backup, replaced only when something is actually saved);
 * excluded files never reach this point — the scan filters them. Config
 * is structurally out of scope: it was never in the template set.
 * Returns the outcome plus a re-check line so one call both applies and
 * verifies (`templates current` when nothing remains).
 */
export async function applyAllTemplateUpdates(
  directory: string,
  skillMirrorRoot?: string,
  exclude?: readonly string[],
): Promise<{ result: ApplyTemplatesResult; report: string }> {
  return withApplyLock(directory, async () => {
    const drift = await checkTemplateUpdates(directory, skillMirrorRoot, exclude);
    // Snapshot live contents before writing: every target that exists
    // is saved, whether the scan saw it as refresh or as add. A file
    // that appears between scan and write is caught by the per-write
    // re-check below instead.
    const live = new Map<string, string | null>();
    for (const file of [...drift.refresh, ...drift.add]) {
      live.set(file, await readFileSafe(join(directory, file)));
    }
    const backup = await createBackup(directory, live);
    const result: ApplyTemplatesResult = {
      applied: [],
      skipped: [],
      excluded: drift.excluded,
      backupCount: backup.count,
    };
    for (const file of [...drift.refresh, ...drift.add].sort()) {
      const shipped = await readFileSafe(
        join(TEMPLATES_DIR, shippedTemplatePath(file, skillMirrorRoot)),
      );
      if (shipped === null) {
        result.skipped.push({ file, reason: "shipped source unreadable — left alone" });
        continue;
      }
      const destination = join(directory, file);
      // Late arrival: an add target created after the backup pass still
      // holds user content — save it before overwriting.
      if (!backup.saved.has(file)) {
        const nowLive = await readFileSafe(destination);
        if (nowLive !== null) {
          if (!backup.cleared) {
            await rm(backup.dest, { recursive: true, force: true });
            await mkdir(backup.dest, { recursive: true });
            backup.cleared = true;
          }
          const target = join(backup.dest, file);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, nowLive, "utf8");
          backup.saved.add(file);
          backup.count += 1;
          result.backupCount = backup.count;
        }
      }
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, shipped, "utf8");
      result.applied.push(file);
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
    if (result.backupCount > 0) {
      lines.push(
        `Previous versions of ${result.backupCount} overwritten file(s) saved to ` +
          `${UPDATE_BACKUP_DIR}/ (single backup, replaced on each update).`,
      );
    }
    if (result.excluded.length > 0) {
      lines.push(
        `${result.excluded.length} file(s) left alone by update.exclude: ` +
          result.excluded.join(", "),
      );
    }
    const remaining = await checkTemplateUpdates(directory, skillMirrorRoot, exclude);
    lines.push(
      remaining.refresh.length === 0 && remaining.add.length === 0
        ? "templates current"
        : `remaining drift: ${remaining.refresh.length} to refresh, ${remaining.add.length} to add`,
    );
    return { result, report: lines.join("\n") };
  });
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
  /** Deployment-relative globs the update leaves alone (`update.exclude`). */
  exclude?: readonly string[];
  /** Throws when the owning setup/state went stale mid-check. */
  checkAlive: () => void;
  /** Deliver the report to the session; throws on transport failure. */
  deliver: (text: string, delivery: unknown) => Promise<void>;
}

/**
 * Execute the `/df-update` command with injected dependencies (pure policy,
 * testable without a plugin context). Check, re-check liveness across the
 * await, then back up, apply every drifted file, and deliver the report —
 * but only when there is drift. A current tree returns `false` without
 * delivering: the server command API returns void, so any delivery costs
 * a full agent turn, and a "nothing to do" turn is pure waste. A delivery
 * failure throws: the apply succeeded, only the report-back failed, and
 * the message says how to recover. Returns whether the report was
 * delivered.
 */
export async function runUpdateCommand(deps: UpdateCommandDeps): Promise<boolean> {
  const drift = await checkTemplateUpdates(deps.directory, deps.skillMirrorRoot, deps.exclude);
  deps.checkAlive();
  // Framework-dir hygiene rides every update run (drift or not): the
  // invocation already consents to framework-dir management (backup/),
  // and the file is behaviorless ignore scaffolding. Silent when
  // current — the drift report below covers template changes only.
  await ensureBaselineGitignore(deps.directory);
  if (drift.refresh.length === 0 && drift.add.length === 0) {
    return false;
  }
  const { result, report } = await applyAllTemplateUpdates(
    deps.directory,
    deps.skillMirrorRoot,
    deps.exclude,
  );
  try {
    await deps.deliver(report, deps.delivery);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `df-update applied drift (${drift.refresh.length} refreshed, ${drift.add.length} added) ` +
        `but the report back to the session failed (${detail}); re-run /df-update to confirm ` +
        `the tree is current — applied files are in place` +
        (result.backupCount > 0 ? `, previous versions are in ${UPDATE_BACKUP_DIR}/.` : "."),
    );
  }
  return true;
}
