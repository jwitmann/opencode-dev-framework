/**
 * Pre/post-flight harness.
 *
 * Two enforcement layers around the agent's work loop, mirroring the original
 * dev-framework's `preToolUse` deny and `agentStop` gate primitives:
 *
 * - **Pre-flight** (optional, config-gated): when `preflight:` tasks are
 *   configured, edit tools are denied (standard/strict) until the agent has
 *   written the pre-flight artifact. This is a true hard gate: it runs in
 *   `tool.execute.before`, before the edit lands. This is the only fully hard
 *   enforcement — the idle continuation can only steer, never deny.
 * - **Post-flight**: the completion verdict runner. It unions event-tracked
 *   changed files with `git status --porcelain` (robust against event-shape
 *   mismatches), runs the command gate, and — when `gate.require_review` is
 *   set — requires a peer-review artifact for sessions that changed files.
 *   The verdict is consumed by the `experimental.idle` hook (same-execution
 *   synthetic continuation) and the `session.execution.succeeded` event net
 *   (fallback continuation).
 */

import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  AttributionError,
  type BlameInfo,
  blameLineKey,
  type Finding,
  type FindingSplit,
  findingKey,
  formatForeignFinding,
  getAttributionEvaluator,
} from "./attribution.js";
import { armedAttributionEntries, selectAttributionEntries } from "./attribution-selection.js";
import {
  type BaselineEntry,
  checkIdentity,
  entryChecks,
  formatAcceptanceNote,
  formatStaleNotice,
  fullyStaleEntries,
  gateFailureSignature,
  loadBaselineFile,
  matchBaselinePair,
  writeBaselineFile,
} from "./baseline.js";
import type { BlockStore, StuckSnapshot, StuckSnapshotStore } from "./block-store.js";
import { matchGlobPatterns, normalizeProjectPath } from "./command-utils.js";
import {
  ATTRIBUTION_OUT_OF_SCOPE_VERDICT,
  ATTRIBUTION_STEP_NAME,
  attributionScopeLabel,
  attributionStepName,
  type ChangedFileTracker,
  DEFAULT_GATE_TIMEOUT_SECONDS,
  describeStepOutcome,
  formatAttributionRow,
  type GateReport,
  isAttributionStepName,
  runGate,
  summarizeGate,
} from "./gate.js";
import { captureFailedStepOutputs } from "./gate-output.js";
import type { RunCommand } from "./host.js";
import { isAbortedSignal } from "./host.js";
import { type LintLimiter, MAX_CONCURRENT_LINTS, mapBounded } from "./lint.js";
import type { LogFn } from "./logger.js";
import {
  LEGACY_PREFLIGHT_ARTIFACT_REL,
  LEGACY_REVIEW_ARTIFACT_REL,
  PREFLIGHT_ARTIFACT_REL,
  PREFLIGHT_RELS,
  REVIEW_ARTIFACT_REL,
  REVIEW_FRESHNESS_REL,
  REVIEW_RELS,
  RUNTIME_STATUS_RELS,
} from "./paths.js";
import { FILE_TOOLS } from "./protect.js";
import {
  assessReviewContent,
  findUncoveredFiles,
  hasReviewSubstance,
  normalizeReviewPath,
  type ReviewArtifactAssessment,
  type ReviewState,
  reviewSkeletonPrefill,
  staleReviewMessage,
  templateReviewMessage,
  thinReviewMessage,
} from "./review.js";
import type { SessionAttribution } from "./session-activity.js";
import type { ResolvedConfig } from "./types.js";
import { diffWeakening, type EnforceableSnapshot } from "./weakening.js";

// Re-exported so existing import sites keep working: the paths module is
// the single owner, this module the historical home.
export {
  LEGACY_PREFLIGHT_ARTIFACT_REL,
  LEGACY_REVIEW_ARTIFACT_REL,
  PREFLIGHT_ARTIFACT_REL,
  REVIEW_ARTIFACT_REL,
};

/**
 * True when a tool-call target is the review artifact. Normalizes like the
 * guardrail path matcher (absolute paths resolve against the project
 * directory) plus `normalize`, so non-canonical spellings (`a/../b`,
 * `././x`) compare by where they resolve, not how they are spelled.
 * Matches the exact artifact only — never a prefix or a similarly-named
 * file.
 */
export function isReviewArtifact(filePath: string, directory?: string): boolean {
  const candidate = normalizeProjectPath(filePath, directory);
  return candidate === REVIEW_ARTIFACT_REL || candidate === LEGACY_REVIEW_ARTIFACT_REL;
}

/**
 * Shared denial text for the child-session artifact guard (plan 23): one
 * spelling, referenced from both enforcement layers so a wording fix can
 * never update one site and miss the other.
 */
export function childArtifactDenial(): string {
  return (
    `child sessions never write ${REVIEW_ARTIFACT_REL}: the review duty belongs ` +
    `to the top-level session — report back as text and let the orchestrator ` +
    `write the artifact`
  );
}

/**
 * Consecutive no-progress repeats before early stand-down (docs/plans/14-stuck-detection.md): the
 * third identical blocked evaluation (two repeats) stands down. One
 * investigate-then-fix cycle — a repeat with no edits while the agent
 * reads logs or runs diagnostics — still blocks. Hardcoded, not a config
 * key: the profile stays the single enforcement axis.
 */
export const NO_PROGRESS_REPEATS = 2;

/**
 * Standdown memory budget (plan 35): consecutive silent reuses served from
 * a recorded standdown fingerprint before a forced full re-run. Bounds the
 * flaky-command risk (a failure that would pass on re-run is delayed at most
 * this many idles); review-stale suppressions share the cap so a rewritten
 * review always forces re-evaluation. Hardcoded like `NO_PROGRESS_REPEATS`:
 * the profile stays the single enforcement axis.
 */
export const MAX_STANDDOWN_REUSES = 2;

export type ArtifactState = "missing" | "empty" | "present";

/**
 * Inspect artifact files, new location first: present (non-trivial
 * content), empty, or missing. The first non-missing candidate wins, so
 * an agent mid-migration (both files present) answers from the new one.
 * Never throws — unreadable files count as missing.
 */
export async function artifactStateFirst(
  directory: string,
  rels: readonly string[],
): Promise<ArtifactState> {
  for (const rel of rels) {
    const state = await artifactState(directory, rel);
    if (state !== "missing") {
      return state;
    }
  }
  return "missing";
}

/**
 * Inspect an artifact file: present (non-trivial content), empty, or missing.
 * Never throws — unreadable files count as missing.
 */
export async function artifactState(directory: string, relPath: string): Promise<ArtifactState> {
  try {
    const content = await readFile(join(directory, relPath), "utf8");
    return content.trim() === "" ? "empty" : "present";
  } catch {
    return "missing";
  }
}

/** Selected review artifact content plus the location that supplied it. */
interface ReviewSnapshot {
  content: string;
  rel: string;
}

/**
 * Read the review artifact, new location first. Undefined when neither
 * location is readable — callers report that path as `missing`, never
 * `stale`. Writers always use the new location.
 */
async function readReviewSnapshot(directory: string): Promise<ReviewSnapshot | undefined> {
  for (const rel of REVIEW_RELS) {
    try {
      return { content: await readFile(join(directory, rel), "utf8"), rel };
    } catch {
      // try the next (legacy) location
    }
  }
  return undefined;
}

async function readReviewContent(directory: string): Promise<string | undefined> {
  return (await readReviewSnapshot(directory))?.content;
}

/** Version of the on-disk fresh-review content record. */
const REVIEW_FRESHNESS_RECORD_VERSION = 1;

/**
 * Best-effort read of the identity recorded for the last content state proven
 * fresh. Missing, corrupt, or unknown-version records return null so the
 * caller falls back to the mtime comparison (fail-safe direction).
 */
async function readFreshReviewIdentity(directory: string): Promise<string | null> {
  try {
    const raw = await readFile(join(directory, REVIEW_FRESHNESS_REL), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown; identity?: unknown };
    if (parsed.version !== REVIEW_FRESHNESS_RECORD_VERSION || typeof parsed.identity !== "string") {
      return null;
    }
    return parsed.identity;
  } catch {
    return null;
  }
}

/** Best-effort write; a failed record never decides a gate verdict. */
async function recordFreshReviewIdentity(directory: string, identity: string): Promise<void> {
  try {
    const target = join(directory, REVIEW_FRESHNESS_REL);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(
      target,
      `${JSON.stringify({ version: REVIEW_FRESHNESS_RECORD_VERSION, identity }, null, 2)}\n`,
      "utf8",
    );
  } catch {
    // Best-effort only: the mtime rule remains the fallback.
  }
}

/**
 * Content identity of everything a review assessment observes: the review
 * artifact candidates (including absence, so selection changes differ) and
 * every covered changed file. Equal identities mean the review and the files
 * it must cover are byte-identical — only metadata (mtime) may differ.
 * Returns null when an input is unreadable: unknown state can never prove the
 * tree unchanged, so callers fall back to the mtime rule.
 */
async function reviewContentIdentity(
  directory: string,
  covered: readonly string[],
): Promise<string | null> {
  const review = await fingerprintArtifactRels(directory, REVIEW_RELS);
  if (review === null) return null;
  const coveredFiles = await fingerprintArtifactRels(directory, [...covered].sort());
  if (coveredFiles === null) return null;
  return createHash("sha256").update(`${review}\n${coveredFiles}`).digest("hex");
}

/**
 * Metadata freshness fallback: a review with no recorded fresh content
 * identity must be written after the latest existing covered edit. Deleted
 * files have no current mtime, so they retain the filename-coverage check.
 * Unknown stat results fail stale rather than representing unproven ordering
 * as fresh. Equal timestamps pass for coarse-resolution filesystems.
 */
async function reviewPredatesChanges(
  directory: string,
  reviewRel: string,
  changedFiles: string[],
): Promise<boolean> {
  let reviewMtimeMs: number;
  try {
    reviewMtimeMs = (await stat(join(directory, reviewRel))).mtimeMs;
  } catch {
    return true;
  }

  // Independent per-file stats, read concurrently and reduced after: the
  // max is order-independent, so parallel completion order cannot change
  // the verdict. Deleted files keep the filename-coverage check (skipped
  // here, like the sequential read); any other unreadable state still
  // fails stale, never represents unproven ordering as fresh.
  const freshness = await mapBounded(changedFiles, MAX_FINGERPRINT_PARALLEL, async (file) => {
    try {
      return { mtimeMs: (await stat(join(directory, file))).mtimeMs } as const;
    } catch (error) {
      if ((error as { code?: unknown })?.code === "ENOENT") {
        return "deleted" as const;
      }
      return "unreadable" as const;
    }
  });
  if (freshness.includes("unreadable")) {
    return true;
  }
  let latestChangeMs: number | undefined;
  for (const entry of freshness) {
    if (typeof entry === "object") {
      latestChangeMs = Math.max(latestChangeMs ?? entry.mtimeMs, entry.mtimeMs);
    }
  }
  return latestChangeMs !== undefined && reviewMtimeMs < latestChangeMs;
}

/**
 * Grade one artifact snapshot including substance (plan 17 §3) and freshness
 * (plan 18) without losing secondary diagnostics to the primary-state short
 * circuit. A substantive review of the wrong task reports `stale` unless it
 * names every changed file. Never throws — unreadable files count as missing.
 * Substantive template-marked content also receives coverage/freshness checks;
 * thin or empty content gets one concise rewrite request instead of a noisy
 * list of every omitted file.
 */
export async function readReviewAssessment(
  directory: string,
  changedFiles: string[] = [],
  signal?: AbortSignal,
): Promise<ReviewArtifactAssessment> {
  const review = await readReviewSnapshot(directory);
  if (review === undefined) {
    return { state: "missing", uncovered: [], predatesChanges: false };
  }
  const substance = assessReviewContent(review.content);
  const checkFreshness =
    substance === "present" || (substance === "template" && hasReviewSubstance(review.content));
  if (!checkFreshness) {
    return { state: substance, uncovered: [], predatesChanges: false };
  }

  const covered = coverableChangedFiles(directory, changedFiles);
  const uncovered = findUncoveredFiles(review.content, covered);
  let identity: string | null = null;
  let recordedFresh = false;
  let predatesChanges = false;
  if (covered.length > 0) {
    identity = await reviewContentIdentity(directory, covered);
    const recorded = identity === null ? null : await readFreshReviewIdentity(directory);
    if (recorded !== null && recorded === identity) {
      // Byte-identical to a content state already proven fresh: metadata-only
      // mtime movement (a scanner using git reset --hard rewriting identical
      // bytes, a formatter, a touch) is not a new edit.
      recordedFresh = true;
    } else {
      predatesChanges = await reviewPredatesChanges(directory, review.rel, covered);
    }
  }
  const state =
    substance !== "present"
      ? substance
      : uncovered.length > 0 || predatesChanges
        ? "stale"
        : "present";
  if (state === "present" && identity !== null && !recordedFresh && !isAbortedSignal(signal)) {
    await recordFreshReviewIdentity(directory, identity);
  }
  return { state, uncovered, predatesChanges };
}

/** Preserve the primary-state API for policy and stuck-signature callers. */
export async function readReviewState(
  directory: string,
  changedFiles: string[] = [],
): Promise<ReviewState> {
  return (await readReviewAssessment(directory, changedFiles)).state;
}

/**
 * Files the freshness check covers: everything the session changed except
 * the plugin's own bookkeeping, which the agent did not author — the
 * review artifact itself (always tracked once written; self-reference
 * would be absurd), the fresh-review content record, and the runtime snapshot
 * (plugin-written every continuation; surfaces via git where `.opencode/` is
 * not ignored) — plus git's own internals (`.git/`, e.g. worktree admin files
 * mutated as a side effect of `git worktree` commands), which the agent
 * likewise did not author and must never be asked to "cover".
 */
export function coverableChangedFiles(directory: string, changedFiles: string[]): string[] {
  const owned = new Set([
    REVIEW_ARTIFACT_REL,
    LEGACY_REVIEW_ARTIFACT_REL,
    REVIEW_FRESHNESS_REL,
    ...RUNTIME_STATUS_RELS.map((rel) => rel),
  ]);
  return changedFiles
    .map((f) => normalizeReviewPath(f, directory))
    .filter((f) => !owned.has(f) && f !== ".git" && !f.startsWith(".git/"));
}

/**
 * Uncovered files for the stale-review message. Empty when the artifact is
 * unreadable — that path already reports `missing`, never `stale`.
 */
export async function uncoveredReviewFiles(
  directory: string,
  changedFiles: string[],
): Promise<string[]> {
  const content = await readReviewContent(directory);
  if (content === undefined) {
    return [];
  }
  return findUncoveredFiles(content, coverableChangedFiles(directory, changedFiles));
}

/**
 * Parse `git status --porcelain=v1 -z` output into repo-relative changed
 * paths. NUL-delimited entries remove quoting and separator ambiguity:
 * `XY path\0`, with rename/copy entries carrying the destination first and
 * the origin next (`XY new\0old\0`). Keeps the destination, dedupes, and
 * preserves leading/trailing spaces in names. With `untrackedOnly`, returns
 * just the `??` entries (directories keep their trailing slash for prefix
 * matching) and skips tracked handling.
 */
export function parseGitStatusPorcelain(stdout: string, untrackedOnly = false): string[] {
  const files = new Set<string>();
  const entries = stdout.split("\0");
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i] ?? "";
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    if (status === "!!") continue; // ignored files are never "changed"
    const path = entry.slice(3);
    if (status.includes("R") || status.includes("C")) {
      // Consume the origin field even when only untracked entries matter.
      i += 1;
    }
    if (path === "") continue;
    if (status === "??") {
      files.add(path);
      continue;
    }
    if (untrackedOnly) continue;
    files.add(path);
  }
  return [...files].sort();
}

/**
 * List changed files via git. Returns an empty list when the directory is not
 * a git work tree or git is unavailable — the event tracker remains the
 * primary source in that case.
 */
export async function gitChangedFiles(
  run: RunCommand,
  cwd: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const result = await run(["git", "status", "--porcelain=v1", "-z", "--untracked-files=normal"], {
    cwd,
    signal,
  });
  if (result.timedOut || result.exitCode !== 0) return [];
  return parseGitStatusPorcelain(result.stdout);
}

/** Inputs for the fail-closed messaging appendix: the verdict never
 * changes here — these sections only diagnose why session findings
 * could not be blamed away. */
export interface AttributionHints {
  /** Blocking session findings (rows render separately). */
  session: Finding[];
  /** findingKey set from blameFindings: regions unverifiable at gate time. */
  raced: Set<string>;
  /** Repo-relative untracked paths (`??`; directories end with `/`). */
  untracked: string[];
  /** Work-tree probe failed: every finding above is unattributable. */
  notARepo: boolean;
}

/**
 * Diagnose unblamable session findings without touching the verdict:
 * name uncommitted files (commit them, or ignore scratch via df-ignore),
 * name files that changed while the gate ran (re-run to re-attribute),
 * and say plainly when there is no git work tree. Returns "" when there
 * is nothing to diagnose so clean blocks render exactly as before.
 */
export function formatAttributionHints(hints: AttributionHints): string {
  const sections: string[] = [];
  const uncommitted = [
    ...new Set(
      hints.session
        .map((finding) => finding.path)
        .filter((path) =>
          hints.untracked.some(
            (entry) => path === entry || (entry.endsWith("/") && path.startsWith(entry)),
          ),
        ),
    ),
  ].sort();
  if (uncommitted.length > 0) {
    sections.push(
      `Uncommitted files with blocking findings (commit them, or ignore scratch via df-ignore):\n${uncommitted
        .map((path) => `- ${path}`)
        .join("\n")}`,
    );
  }
  const racedPaths = [
    ...new Set(
      hints.session
        .filter((finding) => hints.raced.has(findingKey(finding)))
        .map((finding) => finding.path),
    ),
  ].sort();
  if (racedPaths.length > 0) {
    sections.push(
      `Files changed while the gate ran (re-run the gate to re-attribute; blocking until then):\n${racedPaths
        .map((path) => `- ${path}`)
        .join("\n")}`,
    );
  }
  if (hints.notARepo) {
    sections.push(
      "Note: not a git work tree (or git failed) — blame is unavailable for every finding above; blocking on the check's original merits.",
    );
  }
  return sections.length === 0 ? "" : `\n\n${sections.join("\n\n")}`;
}

/** Union of tracker and git changed files, sorted and deduped. */
export function mergeChangedFiles(trackerFiles: string[], gitFiles: string[]): string[] {
  return [...new Set([...trackerFiles, ...gitFiles])].sort();
}

/**
 * Match a file path against the gate-ignore patterns: permanent config
 * (`gate.ignore`) plus this session's `/df-ignore` additions. Returns the
 * matching pattern, or undefined. Semantics match `matchExclude` through the
 * shared `matchGlobPatterns` helper. The session array is mutated in place
 * by `dfIgnore`, which invalidates its cached compilation on every effective
 * change, so matching always reflects the current contents.
 */
export function matchGateIgnore(
  config: ResolvedConfig,
  sessionIgnores: readonly string[],
  filePath: string,
  directory?: string,
): string | undefined {
  const sources: readonly (readonly string[])[] = [config.gate.ignore, sessionIgnores];
  for (const patterns of sources) {
    const matched = matchGlobPatterns(patterns, filePath, directory);
    if (matched !== undefined) {
      return matched;
    }
  }
  return undefined;
}

/**
 * Drop gate-ignored files from a changed-file list. Applied once at the
 * `inspectCompletion` merge point so ignored files leave the whole gate:
 * command steps, review coverage, and the pass-cache fingerprint all read
 * the filtered list. Session additions and permanent config filter
 * identically — permanence differs, behavior does not.
 *
 * The review-freshness record is always dropped: it is derived plugin
 * bookkeeping, and if it is visible to Git (no `.dev-framework/.gitignore`)
 * including it in the gate fingerprint would let the framework's own write
 * trip the tree-stability check.
 */
export function filterGateIgnored(
  config: ResolvedConfig,
  sessionIgnores: readonly string[],
  files: string[],
  directory?: string,
): string[] {
  const visible = files.filter((f) => !isReviewFreshnessRecord(f, directory));
  if (config.gate.ignore.length === 0 && sessionIgnores.length === 0) {
    return visible;
  }
  return visible.filter((f) => matchGateIgnore(config, sessionIgnores, f, directory) === undefined);
}

/** True when a changed-file entry is the framework's review-freshness record. */
function isReviewFreshnessRecord(file: string, directory?: string): boolean {
  return normalizeReviewPath(file, directory ?? "") === REVIEW_FRESHNESS_REL;
}

/**
 * Decide whether a tool call needs a pre-flight artifact-state read at all.
 * Pure (plan 33 WP-06.1): owns the tool-name normalization (DSH
 * `apply_patch` → core `patch`) and every exemption — empty config, `off`
 * profile, non-file tools, and writes to the artifact itself — so adapters
 * and `preflightBlockReason` cannot drift into two policies. Adapters must
 * call this before `artifactStateFirst`; a false return skips the read.
 */
export function preflightCheckNeeded(
  config: ResolvedConfig,
  toolName: string,
  targetFile: string | undefined,
  directory?: string,
): boolean {
  if (config.preflight.length === 0) return false;
  if (config.profile === "off") return false;
  const normalized = toolName === "apply_patch" ? "patch" : toolName;
  if (!FILE_TOOLS.has(normalized)) return false;
  // The artifact is always writable so the agent can comply — by
  // project-relative or absolute spelling (mirrors `isReviewArtifact`:
  // compare where the path resolves, not how it is spelled).
  if (targetFile !== undefined) {
    const candidate = normalizeProjectPath(targetFile, directory);
    // Either home keeps the artifact writable (old deployments comply
    // through the legacy path until they converge on the new one).
    if (candidate === PREFLIGHT_ARTIFACT_REL || candidate === LEGACY_PREFLIGHT_ARTIFACT_REL) {
      return false;
    }
  }
  return true;
}

/**
 * Decide whether a pre-flight config blocks a tool call. Returns the denial
 * reason, or null when the call is allowed. The artifact path itself is
 * always writable so the agent can produce the artifact; read-only tools are
 * never blocked.
 *
 * Blocking only applies to standard/strict; advisory callers should treat a
 * non-null reason as a warning instead of a denial.
 */
export function preflightBlockReason(
  config: ResolvedConfig,
  toolName: string,
  targetFile: string | undefined,
  artifact: ArtifactState,
  directory?: string,
): string | null {
  if (!preflightCheckNeeded(config, toolName, targetFile, directory)) return null;
  if (artifact === "present") return null;
  const tasks = config.preflight.map((t, i) => `${i + 1}. ${t}`).join("\n");
  return (
    `opencode-dev-framework pre-flight check is not complete. Before editing product code, ` +
    `complete the following pre-flight tasks and write your findings to ${PREFLIGHT_ARTIFACT_REL}:\n\n` +
    `${tasks}\n\n` +
    `Read-only tools (read/grep/glob/bash for inspection) remain available. ` +
    `This block lifts automatically once the artifact exists.`
  );
}

// ---------------------------------------------------------------------------
// Completion verdict runner
// ---------------------------------------------------------------------------

export type CompletionVerdict =
  | { decision: "pass"; changedFiles: string[]; note?: string }
  | {
      /** Dirty files are not attributed to this session; only the user can resolve them. */
      decision: "notice";
      changedFiles: string[];
      summary: string;
      /** False when this normalized path set already produced a notice. */
      emit: boolean;
    }
  | {
      decision: "blocked";
      reason: "gate" | "review" | "preflight" | "weakened";
      summary: string;
      blockCount: number;
      maxBlocks: number;
      changedFiles: string[];
    }
  | {
      decision: "standdown";
      reason: "gate" | "review" | "preflight" | "weakened";
      summary: string;
      changedFiles: string[];
    }
  | {
      // Cancellation is not a verdict on the tree (plan 33 WP-13): no
      // failure was proven and none was cleared. Carries no reason, no
      // block count, and no cache entry — adapters must exit silently
      // (no steer, continuation, stamp, or specialist dispatch).
      decision: "cancelled";
      changedFiles: string[];
      summary: string;
    };

export interface CompletionDeps {
  run: RunCommand;
  config: ResolvedConfig;
  directory: string;
  sessionID: string;
  tracker: ChangedFileTracker;
  blockCounts: BlockStore;
  /** Last-blocked-evaluation snapshots for no-progress early stand-down. */
  stuckSnapshots: StuckSnapshotStore;
  log: LogFn;
  /** This session's `/df-ignore` additions (live `HookState.sessionIgnores`). */
  sessionIgnores?: readonly string[];
  /** Shared limiter bounding concurrent linter subprocesses. */
  lintLimiter?: LintLimiter;
  /**
   * AbortSignal threading cancellation (plan 33 WP-13). A pre-aborted
   * signal runs no gate command; an abort mid-inspection resolves the
   * report with `cancelled: true` instead of a pass/fail verdict, stores
   * nothing, and (via `evaluateCompletion`) advances no block accounting.
   * Manual verification passes the calling tool's signal, so a stopped
   * verify cancels instead of running detached.
   */
  signal?: AbortSignal;
  /** Session pass cache; skips redundant gate suites across idle boundaries. */
  passCache?: PassCache;
  /**
   * Session-start enforceable snapshot (plan 17 §2). When present, a
   * mid-session duty reduction blocks in standard/strict (reason
   * `"weakened"`) and warns in advisory. Absent (e.g. manual
   * `/df-verify`), the live contract evaluates as-is.
   */
  baseline?: EnforceableSnapshot;
  /** Live session attribution; absent or uncertain retains the existing gate. */
  sessionAttribution?: () => SessionAttribution;
  /**
   * Session-start wall-clock ms (plan 41). Feeds finding attribution;
   * absent (session never observed — e.g. DSH/Pi without session
   * tracking) fails closed: unattributable findings block.
   */
  sessionStartedAt?: () => number | undefined;
  /** Last delivered foreign-dirt path-set key per session (delivery dedupe only). */
  noticeKeys?: Map<string, string>;
  /**
   * Failure memo owned by the session state (plan 35). `evaluateCompletion`
   * forwards it to the inspection only on the blocking path, so advisory
   * and manual evaluations always run live commands.
   */
  failureMemo?: FailureMemo;
  /**
   * Last-evaluation attribution block rows (plan 49 slice 6), mutated
   * in place (pass-cache precedent) and rendered by `/df-status`.
   * The gate report seeds them; the attribution fold overwrites them
   * with verdict-aware rows. Cancellation restores the prior value —
   * a cancelled evaluation records no verdict.
   */
  attributionRows?: AttributionRowsCache;
}

/** Mutable holder for the last recorded attribution block rows. */
export interface AttributionRowsCache {
  rows: string[] | undefined;
}

function preflightOpenMessage(changedFiles: string[], tasks: string[]): string {
  const files = changedFiles.map((f) => `  - ${f}`).join("\n");
  const listed = tasks.map((t, i) => `${i + 1}. ${t}`).join("\n");
  return (
    `opencode-dev-framework pre-flight tasks are not complete. ` +
    `Working-tree changed files:\n${files}\n\n` +
    `Before finishing, complete the following pre-flight tasks and write your findings to ${PREFLIGHT_ARTIFACT_REL}:\n\n` +
    `${listed}\n\n` +
    `This block lifts automatically once the artifact exists; the gate will re-run.`
  );
}

function foreignDirtyTreeMessage(changedFiles: string[]): string {
  const files = changedFiles.map((file) => `  - ${file}`).join("\n");
  return (
    "opencode-dev-framework — uncommitted working-tree changes are not attributed to this session:\n" +
    `${files}\n\n` +
    "No completion verification or peer review was run. These changes require a user decision: " +
    "commit or stash changes you own, or explicitly configure gate.ignore / df-ignore for scratch output. " +
    "The agent must not resolve another session's uncommitted work itself."
  );
}

function reviewMissingMessage(changedFiles: string[]): string {
  const files = changedFiles.map((f) => `  - ${f}`).join("\n");
  return (
    `opencode-dev-framework completion gate — the peer-review loop has not run. ` +
    `Working-tree changed files:\n${files}\n\n` +
    `Per the delegation rule (40-delegation), before declaring done you must run the review ` +
    `cadence: style-enforcer on the changed files, then test-grounder (evidence: tests that ` +
    `fail without the change, commands that actually pass), and code-reviewer / pattern-guardian ` +
    `for correctness and drift. Resolve every blocking finding, then write a summary of the ` +
    `review findings and their resolution to ${REVIEW_ARTIFACT_REL}.\n\n` +
    `Do not re-run a specialist whose scope has not changed since its last report — ` +
    `reuse that report and only re-run what your fixes invalidate.\n\n` +
    `Investigation-only reviewers: do not ask them to edit product code.`
  );
}

/**
 * Review-state notice shared by the full inspection and the review-first
 * deferral (plan 31): one builder so a deferred block and a command-backed
 * block describe the same duty. `present` never reaches here (callers only
 * invoke it when review is unmet); it falls back to the missing-review
 * message defensively.
 */
function reviewBlockMessage(
  state: ReviewState,
  assessment: ReviewArtifactAssessment,
  changedFiles: string[],
): string {
  switch (state) {
    case "thin":
      return thinReviewMessage(changedFiles);
    case "template":
      return templateReviewMessage(changedFiles, assessment);
    case "stale":
      return staleReviewMessage(changedFiles, assessment.uncovered, assessment.predatesChanges);
    default:
      // `missing`/`empty` (and defensively `present`, which callers never pass).
      return reviewMissingMessage(changedFiles);
  }
}

/**
 * Plan 31 Proposal B: appended to a deferred review block so the message
 * never implies a PASS — commands did not run, so their status is unknown.
 * The note rides the verdict summary, so blocks and stand-downs inherit it.
 */
const DEFERRED_COMMANDS_NOTE =
  "Repository commands were deferred (review unmet): no gate command ran in this evaluation, " +
  "so command status is unknown. Fix the review duty above; the gate runs the commands on the next evaluation.";

/**
 * Side-effect-free inputs for a completion inspection, with one deliberate
 * exception: the session pass-cache write-through (`passCache.key/summary`
 * store on clean runs, clear on failures) when the caller opts in by
 * passing `passCache`. The tracker file list is a read-only snapshot:
 * inspection never clears it, never touches block counts, never logs, and
 * never admits input — those are policy decisions owned by
 * `evaluateCompletion`.
 */
export interface InspectionDeps {
  run: RunCommand;
  config: ResolvedConfig;
  directory: string;
  /** Read-only snapshot of tracker files; never mutated. */
  trackerFiles: string[];
  /**
   * Live tracker read used only to revalidate a cacheable run after its
   * awaits. Supplying the tracker itself would violate inspection's
   * read-only ownership; this snapshot callback cannot mutate it.
   */
  getTrackerFiles?: () => string[];
  /** Monotonic tracker mutation generation, checked again after the last await. */
  getTrackerGeneration?: () => number;
  /**
   * This session's `/df-ignore` additions (live `HookState.sessionIgnores`).
   * Unioned with config `gate.ignore` at the merge point; absent reads as
   * no session additions.
   */
  sessionIgnores?: readonly string[];
  /** Shared limiter bounding concurrent linter subprocesses. */
  lintLimiter?: LintLimiter;
  /**
   * AbortSignal threading cancellation (plan 33 WP-13). A pre-aborted
   * signal runs no gate command; an abort mid-inspection resolves the
   * report with `cancelled: true` instead of a pass/fail verdict, stores
   * nothing, and (via `evaluateCompletion`) advances no block accounting.
   * Manual verification passes the calling tool's signal, so a stopped
   * verify cancels instead of running detached.
   */
  signal?: AbortSignal;
  /**
   * Pass cache owned by the session state. When set and the working tree
   * still matches the last clean pass (same files, same content hashes,
   * same gate-relevant config, review artifact untouched — content
   * identity, so touches and same-tick rewrites with identical bytes hit),
   * inspection returns the cached pass without spawning any gate command.
   * Any content change, config change, or review removal misses the cache
   * and re-runs. Only genuinely clean passes are stored — advisory
   * problems and failures never are, so loud reporting is preserved.
   */
  passCache?: PassCache;
  /**
   * Write-through mode for `passCache` (manual `verifyGate` only, plan 55):
   * never take the fast-path replay — always execute the live gate — while
   * keeping post-run revalidation and the normal clean-pass store/clear
   * rules. The automatic idle gate leaves this unset and reads the cache.
   */
  passCacheWriteOnly?: boolean;
  /**
   * Session-start enforceable snapshot (plan 17 §2). When present, a
   * mid-session duty reduction fails the inspection (`ok: false`) with
   * the reductions listed in `weakenings` and leading the summary.
   * Absent (e.g. manual `/df-verify`), the live contract evaluates
   * as-is.
   */
  baseline?: EnforceableSnapshot;
  /**
   * Plan 31 Proposal B: automatic idle evaluations in a blocking profile
   * set this to evaluate the cheap duties (weakening, pre-flight, review)
   * before spawning repository commands. When review alone blocks, the
   * inspection returns a deferred verdict (`report.ran: false`) without
   * running commands. Advisory evaluations and manual verification
   * (`verifyGate`) never set this — they always run the commands.
   */
  reviewFirst?: boolean;
  /** Live session attribution, consulted again after review-first awaits. */
  sessionAttribution?: () => SessionAttribution;
  /**
   * Failure memo owned by the session state (plan 35). When set and the
   * working tree still matches the last command failure (same content
   * fingerprint the memo was recorded with), inspection replays the recorded
   * failure without spawning gate commands — same verdict, summary, and
   * reason as a live run. Any content/config/review change misses, and a
   * bounded number of consecutive replays forces a live re-run, so flaky
   * commands can still flip to pass. Absent (e.g. manual `/df-verify`), the
   * commands always run.
   *
   * Production callers wire this together with `passCache`; memo-only
   * inspections are test-only and skip revalidation (the pass-cache branch
   * owns the stability re-check), so a memo-only caller settles on the
   * pre-await file list.
   */
  failureMemo?: FailureMemo;
}

/**
 * Fingerprint of the last clean pass. `key` is null when nothing is cached;
 * a non-null key with its summary replays the pass verbatim.
 */
export interface PassCache {
  key: string | null;
  summary: string | null;
}

/** Create an empty pass cache (one per session state). */
export function createPassCache(): PassCache {
  return { key: null, summary: null };
}

/**
 * Last command failure, for redundant-suite suppression (plan 35). The key
 * is the content fingerprint the failure was recorded with; a non-null key
 * with its report replays the failure verbatim. Single slot per session
 * state (pass-cache precedent): alternating failures on different trees
 * thrash, which only costs the live runs that would have happened anyway.
 */
export interface FailureMemo {
  fingerprint: string | null;
  report: GateReport | null;
  /** Consecutive replays served from the current fingerprint so far. */
  reuses: number;
}

/**
 * Consecutive failure replays before a forced live re-run (plan 35). Bounds
 * the flaky-command risk: a failure that would pass on re-run is delayed at
 * most this many idles. Hardcoded like `NO_PROGRESS_REPEATS`: the profile
 * stays the single enforcement axis.
 */
export const MAX_FAILURE_REUSES = 2;

/** Create an empty failure memo (one per session state). */
export function createFailureMemo(): FailureMemo {
  return { fingerprint: null, report: null, reuses: 0 };
}

/**
 * Plan 31 §10 observability: what the pass cache decided during one
 * inspection. Content-free by construction — categories only, never file
 * names, contents, or summaries — so the counters are safe to log and
 * grep. `unused` means no cache was wired (e.g. manual `/df-verify`);
 * `miss` means the cache was consulted but neither hit nor stored nor
 * cleared (e.g. a vacuous pass, or an unreadable input that forced a
 * live run without touching the key).
 */
export type CacheDecision = "hit" | "stored" | "cleared" | "miss" | "unused" | "bypassed";

/**
 * Bound for parallel fingerprint/stat reads (plan 33 WP-11): four,
 * consistent with the lint bound, reusing the shared bounded mapper —
 * never a second implementation, never configuration.
 */
const MAX_FINGERPRINT_PARALLEL = 4;

interface FileFingerprintSnapshot {
  map: Map<string, string>;
  unreadable: string[];
}

/** Per-file content fingerprints for stability diff reporting (sorted, bounded). */
async function collectFileFingerprints(
  directory: string,
  files: readonly string[],
): Promise<FileFingerprintSnapshot> {
  const entries = await mapBounded([...files].sort(), MAX_FINGERPRINT_PARALLEL, async (file) => ({
    file,
    fp: await fingerprintPath(directory, file),
  }));
  const map = new Map<string, string>();
  const unreadable: string[] = [];
  for (const { file, fp } of entries) {
    if (fp === null) unreadable.push(file);
    else map.set(file, fp);
  }
  return { map, unreadable };
}

interface PassFingerprint {
  key: string | null;
  files: Map<string, string>;
  unreadable: string[];
}

/** First `max` names formatted with a remainder count for bounded diagnostic text. */
function summarizeNames(names: readonly string[], max = 5): string {
  const shown = names.slice(0, max).join(", ");
  return names.length > max ? `${shown} (+${names.length - max} more)` : shown || "none";
}

/**
 * Content fingerprint of one path for cache comparison (plan 31 §8
 * content-hash hardening). Files hash by content: a touch or same-tick
 * rewrite with identical bytes hits the cache, and only byte changes miss
 * it. Directories keep mtime/size (they have no content to hash, and entry
 * changes still bump mtime) so a shadowing directory never silently
 * disables caching. Deletions fingerprint the deletion itself. Any other
 * unreadable state returns null — an unreadable input can never prove the
 * tree unchanged, so null forces a re-run (the safe direction).
 *
 * Also reused for specialist dispatch identity (plan 33 WP-04): scope
 * content identity must never be names or mtimes alone.
 */
export async function fingerprintPath(directory: string, rel: string): Promise<string | null> {
  const full = join(directory, rel);
  let fileStat: Stats;
  try {
    fileStat = await stat(full);
  } catch (error) {
    if ((error as { code?: unknown })?.code === "ENOENT") {
      return `${rel}:deleted`;
    }
    return null;
  }
  if (fileStat.isDirectory()) {
    return `${rel}:dir:${fileStat.mtimeMs}:${fileStat.size}`;
  }
  let content: Buffer;
  try {
    content = await readFile(full);
  } catch {
    return null;
  }
  return `${rel}:sha256:${createHash("sha256").update(content).digest("hex")}`;
}

/**
 * Fingerprint the current tree state for cache comparison, returning the
 * pass key plus the per-file fingerprint map and unreadable list so failed
 * revalidation can report detail without re-hashing. The returned `key` is
 * null when any input is unreadable — an unreadable file can never prove
 * the tree unchanged, so a null key forces a re-run (the safe direction).
 * Covers every live input to `runGate` (commands, gate options, `exclude`)
 * plus the review artifact, so any behavior-changing config edit misses.
 * Files hash by content (see `fingerprintPath`); unchanged-HEAD files never
 * enter the key at all, since only tracker/Git-changed files are listed.
 */
async function buildPassFingerprint(
  config: ResolvedConfig,
  directory: string,
  changedFiles: string[],
  reviewRequired: boolean,
): Promise<PassFingerprint> {
  const gateConfig = JSON.stringify({
    commands: config.commands,
    gate: config.gate,
    exclude: config.exclude,
    // Task-list changes must invalidate the cache: a pass earned under one
    // set of duties must never replay under another.
    preflight: config.preflight,
  });
  const collected = await collectFileFingerprints(directory, changedFiles);
  const files = collected.map;
  const parts = [...files.values()];
  if (collected.unreadable.length > 0)
    return { key: null, files, unreadable: collected.unreadable };
  let review = "not-required";
  if (reviewRequired) {
    const fingerprinted = await fingerprintArtifactRels(directory, REVIEW_RELS);
    if (fingerprinted === null) return { key: null, files, unreadable: collected.unreadable };
    review = fingerprinted;
  }
  // The backstop's duty must be fingerprinted like the review's: a pass
  // earned while the artifact exists must not replay after its deletion
  // (gitignored, so invisible to file-set revalidation).
  let preflight = "not-required";
  if (config.preflight.length > 0) {
    const fingerprinted = await fingerprintArtifactRels(directory, PREFLIGHT_RELS);
    if (fingerprinted === null) return { key: null, files, unreadable: collected.unreadable };
    preflight = fingerprinted;
  }
  return {
    key: `${gateConfig}\n${parts.join("\n")}\nreview:${review}\npreflight:${preflight}`,
    files,
    unreadable: collected.unreadable,
  };
}

async function passCacheKey(
  config: ResolvedConfig,
  directory: string,
  changedFiles: string[],
  reviewRequired: boolean,
): Promise<string | null> {
  return (await buildPassFingerprint(config, directory, changedFiles, reviewRequired)).key;
}

/**
 * Standdown memory key (plan 35): fixed-size hash of the content fingerprint.
 * Null when the tree cannot be proven unchanged (unreadable input) — the
 * safe direction, matching `passCacheKey` semantics.
 */
async function stoodDownKeyFor(
  config: ResolvedConfig,
  directory: string,
  changedFiles: string[],
  reviewRequired: boolean,
): Promise<string | null> {
  const key = await passCacheKey(config, directory, changedFiles, reviewRequired);
  if (key === null) return null;
  return createHash("sha256").update(key).digest("hex");
}

/** Recover the verdict reason from a recorded stuck signature (1:1 mapping). */
function reasonFromSignature(signature: string): "weakened" | "gate" | "preflight" | "review" {
  if (signature.startsWith("weakened:")) return "weakened";
  if (signature.startsWith("gate:")) return "gate";
  if (signature === "preflight:open") return "preflight";
  return "review";
}

/**
 * Fingerprint artifact candidate locations, including absence. Files hash
 * by content (see `fingerprintPath`); directories keep mtime/size so a
 * shadowing directory never silently disables caching. Content selection
 * is first-readable; tracking only the first stat-able path could
 * fingerprint a directory while a legacy artifact supplied content, and
 * tracking only the selected path would miss creation of a new-path
 * artifact that takes precedence on the next evaluation.
 */
async function fingerprintArtifactRels(
  directory: string,
  rels: readonly string[],
): Promise<string | null> {
  const candidates: string[] = [];
  // All candidates are required and the output reassembles in rel order:
  // a slower legacy read can never override the ordered new-path-first
  // selection, and an unknown artifact state still aborts the key.
  const fingerprinted = await mapBounded([...rels], MAX_FINGERPRINT_PARALLEL, (rel) =>
    fingerprintPath(directory, rel),
  );
  for (const fingerprintedRel of fingerprinted) {
    if (fingerprintedRel === null) {
      // An unknown artifact state cannot support a cached proof.
      return null;
    }
    candidates.push(fingerprintedRel);
  }
  return candidates.join("\n");
}

/**
 * Plan 31 Proposal B — review-first deferral for automatic idle
 * evaluations in a blocking profile. Reads the cheap duties (weakening is
 * computed by the caller — pure, no awaits — then pre-flight, then review)
 * before any repository command spawns. Returns one of three outcomes:
 * a foreign-dirty-tree notice when complete live session attribution is clean
 * and review is unmet; a deferred review inspection when review alone blocks;
 * or null when the full path must run. Weakening and open pre-flight records
 * stay ahead of both early outcomes, and any source/duty/attribution mutation
 * observed around the cheap reads falls through to the full path.
 *
 * The notice deliberately preserves the pass cache and all block/review state:
 * it runs no configured verification commands and is not a PASS. The ordinary
 * deferred path clears the pass cache exactly like the full failure path: a
 * review rewrite after an earlier clean PASS cannot replay the old summary.
 * Pre-flight also stays ahead of review, preserving the weakening →
 * gate-failure → pre-flight → review precedence.
 */
async function tryReviewFirstDeferral(args: {
  run: RunCommand;
  config: ResolvedConfig;
  directory: string;
  changedFiles: string[];
  reviewRequired: boolean;
  weakenings: string[];
  sessionIgnores?: readonly string[];
  passCache?: PassCache;
  getTrackerFiles?: () => string[];
  getTrackerGeneration?: () => number;
  trackerGeneration?: number;
  sessionAttribution?: () => SessionAttribution;
  signal?: AbortSignal;
}): Promise<CompletionInspection | null> {
  const { run, config, directory, changedFiles, reviewRequired, weakenings } = args;
  if (!reviewRequired || weakenings.length > 0) return null;
  const foreignDirtyNotice = args.sessionAttribution?.() === "clean";
  if (
    config.preflight.length > 0 &&
    changedFiles.length > 0 &&
    (await artifactStateFirst(directory, PREFLIGHT_RELS)) !== "present"
  ) {
    return null;
  }
  const early = await readReviewAssessment(directory, changedFiles, args.signal);
  if (early.state === "present" || isAbortedSignal(args.signal)) return null;

  // Revalidate around the cheap awaits above. A source, review, or
  // pre-flight mutation during assessment must not settle a stale verdict
  // or advance no-progress detection from stale evidence — any movement
  // falls through to the full path and its own revalidation.
  const latestTrackerFiles = args.getTrackerFiles?.() ?? changedFiles;
  const generationStable = args.getTrackerGeneration?.() === args.trackerGeneration;
  // NB: the tracker returns insertion order while changedFiles went
  // through mergeChangedFiles (sorted) — compare as sets, not index-wise,
  // or multi-file sessions in unlucky edit order would never defer.
  const sortedLatestTrackerFiles = [...latestTrackerFiles].sort();
  const trackerStable =
    foreignDirtyNotice ||
    (sortedLatestTrackerFiles.length === changedFiles.length &&
      sortedLatestTrackerFiles.every((file, index) => file === changedFiles[index]));
  if (!generationStable || !trackerStable) return null;
  const latestGitFiles = await gitChangedFiles(run, directory, args.signal);
  if (isAbortedSignal(args.signal)) return null;
  const currentFiles = filterGateIgnored(
    config,
    args.sessionIgnores ?? [],
    mergeChangedFiles(latestTrackerFiles, latestGitFiles),
    directory,
  );
  const filesStable =
    currentFiles.length === changedFiles.length &&
    currentFiles.every((file, index) => file === changedFiles[index]);
  if (!filesStable) return null;
  if (
    config.preflight.length > 0 &&
    currentFiles.length > 0 &&
    (await artifactStateFirst(directory, PREFLIGHT_RELS)) !== "present"
  ) {
    return null;
  }
  const assessment = await readReviewAssessment(directory, currentFiles, args.signal);
  if (assessment.state === "present") return null;
  // Trailing tracker check: a same-file re-edit across the final
  // assessment await bumps generation without changing the file list, so
  // re-read synchronously and fall through rather than settling stale.
  if (args.getTrackerGeneration?.() !== args.trackerGeneration) return null;
  if (isAbortedSignal(args.signal)) return null;

  if (foreignDirtyNotice) {
    // Tool activity may have landed during discovery/review awaits. It owns
    // the normal gate now; a notice must never launder it as foreign dirt.
    if (args.sessionAttribution?.() !== "clean") return null;
    return {
      changedFiles: currentFiles,
      report: {
        ran: false,
        reason: "dirty tree outside session",
        steps: [],
        ok: false,
        failedSteps: [],
      },
      reviewRequired: true,
      reviewState: assessment.state,
      reviewMissing: true,
      preflightOpen: false,
      weakenings,
      skipped: false,
      ok: false,
      summary: foreignDirtyTreeMessage(currentFiles),
      cache: "bypassed",
      notice: true,
    };
  }

  if (args.passCache !== undefined) {
    args.passCache.key = null;
    args.passCache.summary = null;
  }
  const summary = appendFindingsBlock(
    `${reviewBlockMessage(assessment.state, assessment, currentFiles)}\n\n${DEFERRED_COMMANDS_NOTE}`,
    renderFindings({
      report: {
        ran: false,
        reason: "deferred: review unmet",
        steps: [],
        ok: false,
        failedSteps: [],
      },
      reviewState: assessment.state,
      reviewMissing: true,
      uncovered: assessment.uncovered,
      preflightOpen: false,
      preflightTasks: [],
      weakenings,
      budget: config.gate.findings_budget,
    }),
  );
  return {
    changedFiles: currentFiles,
    report: { ran: false, reason: "deferred: review unmet", steps: [], ok: false, failedSteps: [] },
    reviewRequired: true,
    reviewState: assessment.state,
    reviewMissing: true,
    preflightOpen: false,
    weakenings,
    skipped: false,
    ok: false,
    summary,
    cache: args.passCache !== undefined ? "cleared" : "unused",
  };
}

/**
 * Raw completion report. `ok` is the unadjudicated outcome (gate passed,
 * review satisfied, and contract unweakened); profiles, block counting,
 * and stand-down are applied by `evaluateCompletion`, and `verifyGate`
 * reports `ok` verbatim as its PASS/FAIL verdict.
 */
export interface CompletionInspection {
  changedFiles: string[];
  report: GateReport;
  reviewRequired: boolean;
  /** Substance- and freshness-graded review state (plans 17 §3, 18): only `present` satisfies the duty. */
  reviewState: ReviewState;
  reviewMissing: boolean;
  /**
   * True when `preflight:` tasks are configured, files changed, the profile
   * enforces, and the artifact is not present — regardless of how the edits
   * were made (edit tools, shell redirects, scripts). Settle-time backstop
   * for the `tool.execute.before` pre-flight hook.
   */
  preflightOpen: boolean;
  /** True when the gate short-circuited on `skip_unchanged` with no files. */
  skipped: boolean;
  /** Mid-session duty reductions vs the session-start snapshot (empty when intact). */
  weakenings: string[];
  /** Raw outcome: gate ok AND review satisfied AND pre-flight recorded AND contract unweakened. No profile/policy applied. */
  ok: boolean;
  /** Human- and transcript-readable summary (gate detail or review notice). */
  summary: string;
  /** What the pass cache decided this inspection (plan 31 §10 counters). */
  cache: CacheDecision;
  /**
   * True when the gate commands were replayed from the failure memo instead
   * of spawned (plan 35). Surfaced in `gate-counters` as `replayed: true`
   * so saved suites stay measurable; the verdict itself is identical.
   */
  replayed?: boolean;
  /**
   * True when the inspection was cancelled via `signal` (plan 33 WP-13).
   * Cancellation is not a verdict: `ok` is false, but no failure was
   * proven either. `evaluateCompletion` maps this to the `cancelled`
   * verdict, which bypasses policy, block accounting, cache storage, and
   * every continuation surface.
   */
  cancelled?: boolean;
  /** Foreign-dirt notice: automatic review-first only; never a manual inspection. */
  notice?: boolean;
}

/** Shared failure-signature computation (plan 38): the no-progress
 * pair check and the failure-baseline path must compute it identically. */
function failureSignature(report: GateReport, inspection: CompletionInspection): string {
  return inspection.weakenings.length > 0
    ? `weakened:${[...inspection.weakenings].sort().join("|")}`
    : report.ran && !report.ok
      ? gateFailureSignature(report.failedSteps.map((step) => step.name))
      : inspection.preflightOpen
        ? `preflight:open`
        : `review:${inspection.reviewState}`;
}

/** Lead section for a weakened-contract summary; the live gate detail follows. */
export function weakeningSection(weakenings: string[]): string {
  const lines = weakenings.map((w) => `  - ${w}`);
  return (
    `opencode-dev-framework completion contract was weakened mid-session ` +
    `(duties were reduced after the session started):\n${lines.join("\n")}`
  );
}

export interface FindingsInput {
  /** Effective gate report (stability step included when unstable). */
  report: GateReport;
  /** Artifact substance/freshness grade; named in the review row. */
  reviewState: ReviewState;
  /** Whether the review duty is unmet (gates the single review row). */
  reviewMissing: boolean;
  /** Files the artifact does not cover; suffix of the review row. */
  uncovered: string[];
  /** Whether the pre-flight record is open (gates one row per task). */
  preflightOpen: boolean;
  /** Configured pre-flight tasks, in config order. */
  preflightTasks: string[];
  /** Weakening descriptions, in detection order. */
  weakenings: string[];
  /** Rows before the overflow line; from config.gate.findings_budget (plan 40 §2.4). */
  budget: number;
}

/** Maximum uncovered files named in one review row (mirrors MAX_LINT_BLOCK_LINES). */
export const MAX_UNCOVERED_PER_ROW = 5;

/** True when a step's command is concrete (already substituted): none of
 * the substitution tokens the codebase defines survives in it. */
function isConcreteCommand(command: string[] | undefined): command is string[] {
  if (command === undefined) return false;
  return command.every(
    (token) => !token.includes("{files}") && !token.includes("{file}") && !token.includes("{dir}"),
  );
}

/** `Rerun:` line under the single-failure rule: the gate is the sole
 * reason, exactly one step failed, and that step carries a concrete
 * (already-substituted) command. Anything else yields no rerun line. */
function renderRerun(input: FindingsInput): string | undefined {
  const { report, reviewMissing, preflightOpen, weakenings } = input;
  if (!(report.ran && !report.ok)) return undefined;
  if (reviewMissing || preflightOpen || weakenings.length > 0) return undefined;
  if (report.failedSteps.length !== 1) return undefined;
  const [step] = report.failedSteps;
  if (step.skipped || !isConcreteCommand(step.command)) return undefined;
  return `Rerun: ${step.command.join(" ")}`;
}

/**
 * Machine-readable findings trailer for a non-pass inspection summary
 * (plan 40): one row per blocking reason from held fields only — step
 * names, argv, results, uncovered lists, task names, weakening strings —
 * never per-tool output parsing. Assumes non-cancelled input: a cancelled
 * report carries no verdict, so no call site invokes this on one.
 */
export function renderFindings(input: FindingsInput): string {
  const {
    report,
    reviewState,
    reviewMissing,
    uncovered,
    preflightOpen,
    preflightTasks,
    weakenings,
    budget,
  } = input;
  // Hardening (review): the config schema guarantees a positive int, but
  // the input is constructible directly — clamp so shown rows + overflow
  // always sum to the headline. Budget 0 renders the count with no rows.
  const cap = Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : 0;
  const rows: string[] = [];
  for (const step of report.failedSteps) {
    // Defensive: a non-failure never renders as blocking, regardless of
    // what the caller placed in failedSteps.
    if (step.skipped) continue;
    const result = step.result;
    if (result !== undefined && !result.timedOut && result.exitCode === 0) continue;
    rows.push(`- [gate] ${step.name} ${describeStepOutcome(step)}`);
  }
  if (preflightOpen) {
    for (const task of preflightTasks) {
      rows.push(`- [preflight] ${task} not recorded`);
    }
  }
  if (reviewMissing) {
    const shown = uncovered.slice(0, MAX_UNCOVERED_PER_ROW);
    const overflow =
      uncovered.length > shown.length ? ` (+${uncovered.length - shown.length} more)` : "";
    rows.push(
      `- [review] artifact ${reviewState}` +
        (uncovered.length > 0 ? ` — uncovered: ${shown.join(", ")}${overflow}` : ""),
    );
  }
  for (const weakening of weakenings) {
    rows.push(`- [weakened] ${weakening}`);
  }
  if (rows.length === 0) return "";
  const lines = [`Findings (${rows.length} blocking):`, ...rows.slice(0, cap)];
  if (rows.length > cap) {
    lines.push(`- +${rows.length - cap} more (see full text above)`);
  }
  // The single failure's row must be visible: behind the overflow line
  // there is no row to act on (only reachable with a degenerate budget —
  // a sole reason implies rows are all its own).
  const rerun = rows.length > cap ? undefined : renderRerun(input);
  if (rerun !== undefined) lines.push(rerun);
  return lines.join("\n");
}

/**
 * Mechanical trailer join (not a second renderer — rows come only from
 * `renderFindings`): empty findings return the summary untouched.
 */
export function appendFindingsBlock(summary: string, findings: string): string {
  return findings === "" ? summary : `${summary}\n\n${findings}`;
}

/**
 * Inspect the current completion state without mutating session state except
 * the two opted-in write-throughs (`passCache` store/clear, `failureMemo`
 * record/reuse-count): no tracker clearing, no block-count changes, no
 * logging, no input admitted. A failed evaluation also writes its steps'
 * bounded output tails under `.dev-framework/gate-output/<run>/`, and a fresh
 * review records its content identity in
 * `.dev-framework/review-freshness.json` — both best effort, filesystem
 * only, and never an input to the verdict. Both the idle
 * policy (`evaluateCompletion`) and manual verification (`verifyGate`) read
 * from here so they evaluate the same full contract.
 */
export async function inspectCompletion(deps: InspectionDeps): Promise<CompletionInspection> {
  const { run, config, directory, trackerFiles } = deps;
  const trackerGeneration = deps.getTrackerGeneration?.();

  /** Cancellation short-circuit (plan 33 WP-13): no verdict, no cache effect. */
  const cancelledInspection = (changedFiles: string[]): CompletionInspection => ({
    changedFiles,
    report: {
      ran: false,
      reason: "cancelled",
      steps: [],
      ok: false,
      failedSteps: [],
      cancelled: true,
    },
    reviewRequired: false,
    reviewState: "present",
    reviewMissing: false,
    preflightOpen: false,
    skipped: false,
    weakenings: [],
    ok: false,
    summary: "completion gate cancelled (aborted); no verdict recorded — retry the evaluation.",
    cache: "unused",
    cancelled: true,
  });

  const disabled: CompletionInspection = {
    changedFiles: [],
    report: {
      ran: false,
      reason: "completion gate disabled",
      steps: [],
      ok: true,
      failedSteps: [],
    },
    reviewRequired: false,
    reviewState: "present",
    reviewMissing: false,
    preflightOpen: false,
    skipped: false,
    weakenings: [],
    ok: true,
    summary: "completion gate disabled (profile off or no gate section)",
    cache: "unused",
  };
  if (config.profile === "off" || !config.gate) {
    return disabled;
  }

  // A pre-aborted evaluation discovers nothing: return before any gate
  // command (including the git discovery below), review read, or cache
  // decision (plan 33 WP-13).
  if (isAbortedSignal(deps.signal)) {
    return cancelledInspection(
      filterGateIgnored(config, deps.sessionIgnores ?? [], trackerFiles, directory),
    );
  }
  const gitFiles = await gitChangedFiles(run, directory, deps.signal);
  // An abort that landed during git discovery also ends the evaluation:
  // the re-read (not a cached boolean) honors aborts that arrived mid-await.
  if (isAbortedSignal(deps.signal)) {
    return cancelledInspection(
      filterGateIgnored(
        config,
        deps.sessionIgnores ?? [],
        mergeChangedFiles(trackerFiles, gitFiles),
        directory,
      ),
    );
  }
  // Gate-ignore hotlist: ignored files leave the whole gate — steps, review
  // coverage, and the fingerprint below all read this filtered list.
  let changedFiles = filterGateIgnored(
    config,
    deps.sessionIgnores ?? [],
    mergeChangedFiles(trackerFiles, gitFiles),
    directory,
  );

  if (config.gate.skip_unchanged && changedFiles.length === 0) {
    // The initial Git read awaited. Before accepting an unchanged-tree PASS,
    // prove no tracked edit landed behind that read; otherwise rebuild the
    // set and continue through the normal gate instead of clearing it.
    const latestTrackerFiles = deps.getTrackerFiles?.() ?? trackerFiles;
    const generationStable = deps.getTrackerGeneration?.() === trackerGeneration;
    const fileSetStable =
      latestTrackerFiles.length === trackerFiles.length &&
      latestTrackerFiles.every((file, index) => file === trackerFiles[index]);
    if (!generationStable || !fileSetStable) {
      changedFiles = filterGateIgnored(
        config,
        deps.sessionIgnores ?? [],
        mergeChangedFiles(latestTrackerFiles, gitFiles),
        directory,
      );
    }
  }
  if (config.gate.skip_unchanged && changedFiles.length === 0) {
    return {
      ...disabled,
      changedFiles,
      report: { ran: false, reason: "no changed files", steps: [], ok: true, failedSteps: [] },
      skipped: true,
      summary: "completion gate skipped: no changed files",
    };
  }

  const reviewRequired = config.gate.require_review && changedFiles.length > 0;

  // Mid-session duty reduction vs the session-start snapshot. Computed
  // before the pass-cache lookup: the fingerprint does not cover the
  // profile, so a weakened contract must never replay a cached pass.
  // Only evaluated when the gate actually runs — a skipped gate (no
  // changed files) has no duties to escape.
  const weakenings = deps.baseline !== undefined ? diffWeakening(deps.baseline, config) : [];
  const weakened = weakenings.length > 0;

  // Plan 31 Proposal B: automatic idle evaluations in a blocking profile
  // evaluate the cheap duties first and defer commands on a review-reason
  // block. Advisory and manual callers never set `reviewFirst`, so their
  // commands always run.
  if (deps.reviewFirst === true) {
    const deferred = await tryReviewFirstDeferral({
      run,
      config,
      directory,
      changedFiles,
      reviewRequired,
      weakenings,
      sessionIgnores: deps.sessionIgnores,
      passCache: deps.passCache,
      getTrackerFiles: deps.getTrackerFiles,
      getTrackerGeneration: deps.getTrackerGeneration,
      trackerGeneration,
      sessionAttribution: deps.sessionAttribution,
      signal: deps.signal,
    });
    if (isAbortedSignal(deps.signal)) return cancelledInspection(changedFiles);
    if (deferred !== null) return deferred;
  }

  // Fingerprint the tree the gate is about to validate, once. A hit replays
  // the cached pass; an uncached run revalidates this key after its awaits
  // before it may pass or store a cache entry.
  const initialPass =
    deps.passCache !== undefined
      ? await buildPassFingerprint(config, directory, changedFiles, reviewRequired)
      : null;
  const fingerprint = initialPass?.key ?? null;
  const initialFileFps = initialPass?.files;
  if (isAbortedSignal(deps.signal)) return cancelledInspection(changedFiles);

  // Failure-memo key (plan 35): reuse the pass fingerprint when computed so
  // an identical tree is hashed once, not twice. Computed independently when
  // no pass cache is wired (e.g. direct inspections with only a memo).
  const memoKey =
    fingerprint ??
    (deps.failureMemo !== undefined
      ? await passCacheKey(config, directory, changedFiles, reviewRequired)
      : null);
  if (isAbortedSignal(deps.signal)) return cancelledInspection(changedFiles);

  const makeStabilityStep = (detail?: string): GateReport["steps"][number] => ({
    name: "stability",
    skipped: false,
    reason: detail
      ? `working tree changed while completion checks were running (${detail})`
      : "working tree changed while completion checks were running",
  });
  const staleSummaryFor = (detail?: string): string =>
    `working tree changed while completion checks were running; the result is stale — retry the completion gate${detail ? ` (${detail})` : ""}`;

  /** Re-read every live input after an await boundary, for cache hits too. */
  const revalidate = async (): Promise<{
    stable: boolean;
    currentFiles: string[];
    detail?: string;
  }> => {
    if (deps.passCache === undefined || fingerprint === null) {
      return { stable: true, currentFiles: changedFiles };
    }
    const latestTrackerFiles = deps.getTrackerFiles?.() ?? trackerFiles;
    const latestGitFiles = await gitChangedFiles(run, directory, deps.signal);
    const currentFiles = filterGateIgnored(
      config,
      deps.sessionIgnores ?? [],
      mergeChangedFiles(latestTrackerFiles, latestGitFiles),
      directory,
    );
    if (isAbortedSignal(deps.signal)) return { stable: false, currentFiles };
    const currentPass = await buildPassFingerprint(config, directory, currentFiles, reviewRequired);
    const currentFingerprint = currentPass.key;
    // The Git/stat awaits above are themselves race windows. Read the live
    // tracker again synchronously after the last await: its generation
    // catches repeated edits to an already-tracked file, while the list
    // comparison catches additions even for callers without a generation.
    const finalTrackerFiles = deps.getTrackerFiles?.() ?? latestTrackerFiles;
    const currentTrackerGen = deps.getTrackerGeneration?.();
    const generationStable = currentTrackerGen === trackerGeneration;
    const fileSetStable =
      finalTrackerFiles.length === latestTrackerFiles.length &&
      finalTrackerFiles.every((file, index) => file === latestTrackerFiles[index]);
    const stableFiles = fileSetStable
      ? currentFiles
      : filterGateIgnored(
          config,
          deps.sessionIgnores ?? [],
          mergeChangedFiles(finalTrackerFiles, latestGitFiles),
          directory,
        );
    const stable =
      generationStable &&
      fileSetStable &&
      currentFingerprint !== null &&
      currentFingerprint === fingerprint;
    if (stable) return { stable: true, currentFiles: stableFiles };

    const details: string[] = [];
    const initialTrackerSet = new Set(trackerFiles);
    const finalTrackerSet = new Set(finalTrackerFiles);
    const trackerAddedVsInitial = finalTrackerFiles.filter((f) => !initialTrackerSet.has(f));
    const trackerRemovedVsInitial = trackerFiles.filter((f) => !finalTrackerSet.has(f));
    if (!generationStable) {
      const delta =
        trackerAddedVsInitial.length > 0 || trackerRemovedVsInitial.length > 0
          ? ` (+${summarizeNames(trackerAddedVsInitial)}, -${summarizeNames(trackerRemovedVsInitial)})`
          : ` (in-place rewrite or removal/re-add on: ${summarizeNames([...finalTrackerSet].sort())})`;
      details.push(
        `tracker generation ${String(trackerGeneration)}→${String(currentTrackerGen)}${delta}`,
      );
    }
    if (!fileSetStable) {
      const latestSet = new Set(latestTrackerFiles);
      const finalSet = new Set(finalTrackerFiles);
      const addedMidCheck = finalTrackerFiles.filter((f) => !latestSet.has(f));
      const removedMidCheck = latestTrackerFiles.filter((f) => !finalSet.has(f));
      details.push(
        `tracker set changed during recheck (+${summarizeNames(addedMidCheck)}, -${summarizeNames(removedMidCheck)})`,
      );
    }
    if (currentFingerprint === null) {
      details.push(
        currentPass.unreadable.length > 0
          ? `fingerprint unreadable: ${summarizeNames(currentPass.unreadable)}`
          : "fingerprint unreadable: review or preflight artifact path",
      );
    } else if (currentFingerprint !== fingerprint) {
      const beforeMap = initialFileFps;
      const changedPaths = new Set<string>();
      for (const [file, fp] of currentPass.files) {
        if (beforeMap?.get(file) !== fp) changedPaths.add(file);
      }
      if (beforeMap) {
        for (const file of beforeMap.keys()) {
          if (!currentPass.files.has(file)) changedPaths.add(file);
        }
      }
      const reviewTailOf = (key: string): string => key.slice(key.lastIndexOf("\nreview:"));
      const tailChanged = reviewTailOf(currentFingerprint) !== reviewTailOf(fingerprint);
      if (changedPaths.size > 0) {
        details.push(`file fingerprints changed: ${summarizeNames([...changedPaths].sort())}`);
      }
      if (tailChanged) details.push("review/preflight artifact fingerprint changed");
      if (details.length === 0) details.push("pass fingerprint key changed");
    }
    return {
      stable: false,
      currentFiles: stableFiles,
      detail: details.join("; ") || "tree state changed during gate run",
    };
  };

  // Fast path: the tree still matches the last clean pass — replay it
  // without spawning gate commands, but only after a second live read proves
  // the initial Git/fingerprint awaits did not race a new edit.
  const cachedKey = deps.passCache?.key;
  const cachedSummary = deps.passCache?.summary;
  if (
    deps.passCacheWriteOnly !== true &&
    cachedKey !== undefined &&
    cachedKey !== null &&
    cachedSummary !== undefined &&
    cachedSummary !== null &&
    !weakened
  ) {
    if (fingerprint !== null && fingerprint === cachedKey) {
      const { stable, currentFiles, detail } = await revalidate();
      if (isAbortedSignal(deps.signal)) return cancelledInspection(currentFiles);
      if (stable) {
        return {
          changedFiles,
          report: { ran: true, steps: [], ok: true, failedSteps: [] },
          reviewRequired,
          reviewState: "present",
          reviewMissing: false,
          preflightOpen: false,
          skipped: false,
          weakenings,
          ok: true,
          summary: cachedSummary,
          cache: "hit",
        };
      }
      const step = makeStabilityStep(detail);
      if (deps.passCache !== undefined) {
        deps.passCache.key = null;
        deps.passCache.summary = null;
      }
      return {
        changedFiles: currentFiles,
        report: { ran: true, steps: [step], ok: false, failedSteps: [step] },
        reviewRequired,
        reviewState: "present",
        reviewMissing: false,
        preflightOpen: false,
        skipped: false,
        weakenings,
        ok: false,
        summary: appendFindingsBlock(
          staleSummaryFor(detail),
          renderFindings({
            report: {
              ran: true,
              steps: [step],
              ok: false,
              failedSteps: [step],
            },
            reviewState: "present",
            reviewMissing: false,
            uncovered: [],
            preflightOpen: false,
            preflightTasks: [],
            weakenings,
            budget: config.gate.findings_budget,
          }),
        ),
        cache: "cleared",
      };
    }
  }

  // Failure memo (plan 35): an identical tree replays the recorded failure
  // without spawning commands. The replayed report is a copy — downstream
  // branches spread steps into new arrays, but the copy keeps the memo
  // insulated regardless. Verdict, summary, and reason are byte-identical to
  // a live run; only the process spawns disappear.
  const memo = deps.failureMemo;
  let replayedReport: GateReport | null = null;
  if (
    memo !== undefined &&
    memoKey !== null &&
    memo.fingerprint === memoKey &&
    memo.report !== null &&
    memo.reuses < MAX_FAILURE_REUSES
  ) {
    memo.reuses += 1;
    replayedReport = {
      ...memo.report,
      steps: [...memo.report.steps],
      failedSteps: [...(memo.report.failedSteps ?? [])],
    };
  }
  // A fresh review must survive a gate command that only rewrites identical
  // bytes: Semgrep's `--baseline-commit` on a clean repo resets the worktree
  // to its merge-base and back, bumping covered-file mtimes without changing
  // content. Record the content identity while the review is proven fresh
  // before commands spawn; the post-command assessment then matches that
  // record and stays fresh. A real edit during the commands changes the
  // identity and still falls through to the mtime check.
  if (reviewRequired && replayedReport === null) {
    await readReviewAssessment(directory, changedFiles, deps.signal);
    if (isAbortedSignal(deps.signal)) return cancelledInspection(changedFiles);
  }
  const report: GateReport =
    replayedReport ??
    (await runGate(run, config, changedFiles, {
      cwd: directory,
      lintLimiter: deps.lintLimiter,
      signal: deps.signal,
    }));
  const replayed = replayedReport !== null;
  // Cancellation outranks every downstream duty: a cancelled report never
  // feeds review assessment, pre-flight checks, revalidation, or the pass
  // cache (plan 33 WP-13).
  if (report.cancelled === true || isAbortedSignal(deps.signal)) {
    return cancelledInspection(changedFiles);
  }
  // Record failures, clear on passes: a memoized failure must never survive
  // the live run that disproves it. Untouched when commands did not run, the
  // tree cannot be proven identical — or this evaluation itself replayed
  // (re-recording would reset the reuse budget and the cap would never trip).
  if (replayedReport === null && memo !== undefined && memoKey !== null) {
    if (report.ran && !report.ok) {
      memo.fingerprint = memoKey;
      memo.report = report;
      memo.reuses = 0;
    } else if (report.ran && report.ok) {
      memo.fingerprint = null;
      memo.report = null;
      memo.reuses = 0;
    }
  }

  const reviewAssessment: ReviewArtifactAssessment = reviewRequired
    ? await readReviewAssessment(directory, changedFiles, deps.signal)
    : { state: "present", uncovered: [], predatesChanges: false };
  const reviewState = reviewAssessment.state;
  const reviewMissing = reviewRequired && reviewState !== "present";
  if (isAbortedSignal(deps.signal)) return cancelledInspection(changedFiles);

  // A clean command run proves only the tree it actually saw. Re-read the
  // live tracker, Git set, file stats, config inputs, and review artifact
  // after every gate/review await: an edit landing mid-run must retry, not
  // settle as PASS and store a cache entry over stale evidence.
  const { stable, currentFiles, detail } = await revalidate();
  if (isAbortedSignal(deps.signal)) return cancelledInspection(currentFiles);

  // Settle-time pre-flight backstop: the `tool.execute.before` hook gates
  // edit/write/patch, but shell redirects and scripts can change files
  // without tripping it. If tasks are configured, files changed, and no
  // artifact exists — however the edits happened — the record is still owed.
  // Read-only sessions (no changed files) never owe it. `off` and gateless
  // configs return through the disabled path above, so only presence decides
  // here. (A preflight-without-gate-section config keeps the hook nudge but
  // no settle backstop — same as before this change; the gated path that the
  // live matrix covers is what this closes.)
  const preflightOpen =
    config.preflight.length > 0 &&
    currentFiles.length > 0 &&
    (await artifactStateFirst(directory, PREFLIGHT_RELS)) !== "present";

  // An abort landing in the review/pre-flight awaits above records
  // nothing: the evidence below may describe a tree the abort already
  // invalidated (plan 33 WP-13).
  if (isAbortedSignal(deps.signal)) {
    return cancelledInspection(currentFiles);
  }

  const failedStabilityStep = makeStabilityStep(detail);
  const effectiveReport: GateReport = stable
    ? report
    : {
        ...report,
        ran: true,
        ok: false,
        steps: [...report.steps, failedStabilityStep],
        failedSteps: [...report.failedSteps, failedStabilityStep],
        // The gate rows counted files from the pre-edit snapshot;
        // dropping them keeps the previous evaluation's rows (the
        // seeding guard leaves the holder untouched) instead of
        // recording counts for a tree that no longer exists.
        attributionRows: undefined,
      };
  const gateFailed = effectiveReport.ran && !effectiveReport.ok;
  // Capture the failure text the block would otherwise only name by exit
  // code (scope, exclusion, and pruning are owned by gate-output.ts). Each
  // failing evaluation writes its own run directory, so a passing one needs
  // no cleanup: nothing is shared to go stale.
  const reported = gateFailed
    ? await captureFailedStepOutputs(directory, effectiveReport)
    : effectiveReport;
  const ok = stable && !gateFailed && !reviewMissing && !preflightOpen && !weakened;
  const baseSummary = !stable
    ? staleSummaryFor(detail)
    : gateFailed
      ? summarizeGate(reported)
      : preflightOpen
        ? preflightOpenMessage(currentFiles, config.preflight)
        : reviewMissing
          ? reviewBlockMessage(reviewState, reviewAssessment, currentFiles)
          : effectiveReport.ran
            ? `completion gate passed\n${summarizeGate(effectiveReport)}`
            : `completion gate passed (${effectiveReport.reason ?? "nothing to run"})`;
  const findings = renderFindings({
    report: reported,
    reviewState,
    reviewMissing,
    uncovered: reviewAssessment.uncovered,
    preflightOpen,
    preflightTasks: config.preflight,
    weakenings,
    budget: config.gate.findings_budget,
  });
  const summary = appendFindingsBlock(
    `${weakened ? `${weakeningSection(weakenings)}\n\n` : ""}${baseSummary}`,
    findings,
  );
  if (deps.passCache !== undefined) {
    // A cancelled evaluation stores nothing: an unreadable-at-abort tree
    // can never prove a pass (plan 33 WP-13).
    if (ok && effectiveReport.ran && fingerprint !== null && deps.signal?.aborted !== true) {
      // Only a stable, genuinely clean pass that actually ran is cached.
      // Advisory problems, missing reviews, weakened contracts, mid-run
      // edits, and vacuous passes never store a proof.
      deps.passCache.key = fingerprint;
      deps.passCache.summary = summary;
    } else if (!stable || gateFailed || reviewMissing || preflightOpen || weakened) {
      deps.passCache.key = null;
      deps.passCache.summary = null;
    }
  }
  // Mirror the branches above so the §10 counters report the decision.
  const cache: CacheDecision =
    deps.passCache === undefined
      ? "unused"
      : ok && effectiveReport.ran && fingerprint !== null
        ? "stored"
        : !stable || gateFailed || reviewMissing || preflightOpen || weakened
          ? "cleared"
          : "miss";
  return {
    changedFiles: currentFiles,
    report: reported,
    reviewRequired,
    reviewState,
    reviewMissing,
    preflightOpen,
    weakenings,
    skipped: false,
    ok,
    summary,
    cache,
    ...(replayed ? { replayed: true as const } : {}),
  };
}

/**
 * Evaluate the completion gate + review requirement and update block state.
 * Pure orchestration: both the `experimental.idle` hook and the
 * `session.execution.succeeded` event net feed their outcome from here so
 * one session's block count applies to either lever.
 */
export async function evaluateCompletion(deps: CompletionDeps): Promise<CompletionVerdict> {
  const { run, config, directory, sessionID, tracker, blockCounts, stuckSnapshots } = deps;
  const passCacheBefore =
    deps.passCache === undefined
      ? undefined
      : { key: deps.passCache.key, summary: deps.passCache.summary };
  // Failure-memo rollback (plan 35): same contract as the pass cache —
  // cancellation stores nothing and advances nothing, including replay
  // budgets consumed or recordings banked before the abort landed.
  const failureMemoBefore =
    deps.failureMemo === undefined
      ? undefined
      : {
          fingerprint: deps.failureMemo.fingerprint,
          report: deps.failureMemo.report,
          reuses: deps.failureMemo.reuses,
        };
  const attributionRowsBefore = deps.attributionRows?.rows;
  const cancelled = (changedFiles: string[]): CompletionVerdict => {
    // Inspection normally avoids cache writes on abort. Restoring the exact
    // incoming values also covers an abort racing a cache decision that had
    // just completed at the inspection/policy boundary.
    if (deps.passCache !== undefined && passCacheBefore !== undefined) {
      deps.passCache.key = passCacheBefore.key;
      deps.passCache.summary = passCacheBefore.summary;
    }
    if (deps.failureMemo !== undefined && failureMemoBefore !== undefined) {
      deps.failureMemo.fingerprint = failureMemoBefore.fingerprint;
      deps.failureMemo.report = failureMemoBefore.report;
      deps.failureMemo.reuses = failureMemoBefore.reuses;
    }
    if (deps.attributionRows !== undefined) {
      deps.attributionRows.rows = attributionRowsBefore;
    }
    return {
      decision: "cancelled",
      changedFiles,
      summary: "completion gate cancelled (aborted); no verdict recorded — retry the evaluation.",
    };
  };

  if (config.profile === "off" || !config.gate) {
    // Disarmed: clear recorded rows so status never renders a
    // previous era's attribution blocks (slice 6).
    if (deps.attributionRows !== undefined) {
      deps.attributionRows.rows = undefined;
    }
    return { decision: "pass", changedFiles: [] };
  }

  // A pre-aborted evaluation decides nothing: no inspection, no counters,
  // no block accounting, no cache effect (plan 33 WP-13).
  if (isAbortedSignal(deps.signal)) {
    return cancelled(tracker.getChangedFiles());
  }

  // Capture rollback state before inspection. In particular, PASS cleanup
  // must not add fresh awaits between inspection's stability proof and its
  // synchronous tracker commit: a same-file re-edit in that window would be
  // removed without ever having been validated.
  const policySnapshotBefore = await stuckSnapshots.get(sessionID);
  if (isAbortedSignal(deps.signal)) return cancelled(tracker.getChangedFiles());
  const policyBlockCountBefore = await blockCounts.get(sessionID);
  if (isAbortedSignal(deps.signal)) return cancelled(tracker.getChangedFiles());

  // Standdown memory (plan 35): a session that stood down on this identical
  // tree stays silent instead of re-blocking from 1. Blocking-path only —
  // advisory/manual evaluations never record memories, so they never consult
  // them (a profile switch still re-evaluates). Any fingerprint mismatch
  // (edits, config change, review rewrite) falls through to the normal path.
  //
  // The snapshot's file list reunites with the rediscovery below: the key
  // is always computed over snapshot.files, and tracker-only (gitignored)
  // files are invisible to git while the tracker was cleared at standdown —
  // without them an identical tree would key differently, miss, and fall
  // into the empty-tree skip, passing on a still-unmet requirement.
  if (config.gate.block_on_failure && policySnapshotBefore?.stoodDownKey !== undefined) {
    const memoryFiles = filterGateIgnored(
      config,
      deps.sessionIgnores ?? [],
      mergeChangedFiles(
        [...tracker.getChangedFiles(), ...policySnapshotBefore.files],
        await gitChangedFiles(run, directory, deps.signal),
      ),
      directory,
    );
    if (isAbortedSignal(deps.signal)) return cancelled(tracker.getChangedFiles());
    const memoryKey = await stoodDownKeyFor(
      config,
      directory,
      memoryFiles,
      config.gate.require_review && memoryFiles.length > 0,
    );
    if (isAbortedSignal(deps.signal)) return cancelled(tracker.getChangedFiles());
    const reuses = policySnapshotBefore.reuses ?? 0;
    if (memoryKey !== null && memoryKey === policySnapshotBefore.stoodDownKey) {
      if (reuses < MAX_STANDDOWN_REUSES) {
        await stuckSnapshots.record(sessionID, {
          ...policySnapshotBefore,
          reuses: reuses + 1,
        });
        if (isAbortedSignal(deps.signal)) {
          // Same restore as cancelPolicyMutation below (declared later, so
          // inlined here): this check removes no tracker files, so only
          // block counts and the snapshot need restoring.
          if (policyBlockCountBefore === 0) await blockCounts.clear(sessionID);
          else await blockCounts.set(sessionID, policyBlockCountBefore);
          if (policySnapshotBefore === undefined) await stuckSnapshots.clear(sessionID);
          else await stuckSnapshots.record(sessionID, policySnapshotBefore);
          return cancelled(tracker.getChangedFiles());
        }
        const memoryReason = reasonFromSignature(policySnapshotBefore.signature);
        await deps.log("debug", "standdown memory: identical tree, staying silent", {
          reason: memoryReason,
          sessionID,
          reuses: reuses + 1,
        });
        return {
          decision: "standdown",
          reason: memoryReason,
          summary:
            `opencode-dev-framework completion gate stood down earlier on this identical tree ` +
            `and is staying silent: the requirement (${policySnapshotBefore.signature}) is STILL ` +
            `unmet. Do not claim the work is complete.`,
          changedFiles: memoryFiles,
        };
      }
      // Budget exhausted: fall through to a full re-run. The normal path
      // below overwrites the memory (fresh record without the key), so a
      // confirmed failure starts a new suppression cycle.
    }
  }

  const inspection = await inspectCompletion({
    run,
    config,
    directory,
    trackerFiles: tracker.getChangedFiles(),
    getTrackerFiles: () => tracker.getChangedFiles(),
    getTrackerGeneration: () => tracker.getGeneration(),
    sessionIgnores: deps.sessionIgnores ?? [],
    lintLimiter: deps.lintLimiter,
    passCache: deps.passCache,
    baseline: deps.baseline,
    signal: deps.signal,
    // Plan 31 Proposal B: automatic idle evaluations in a blocking profile
    // evaluate the cheap duties first. Manual verification (`verifyGate`)
    // calls `inspectCompletion` directly without this option, so its
    // commands always run.
    reviewFirst: config.gate.block_on_failure,
    sessionAttribution: deps.sessionAttribution,
    // Failure memo (plan 35): blocking path only. Advisory and manual
    // evaluations always run live commands, so their reports stay loud.
    failureMemo: config.gate.block_on_failure ? deps.failureMemo : undefined,
  });
  // Cancellation bypasses verdict policy, block/no-progress accounting,
  // PASS-cache storage, specialist continuation, and runtime status
  // updates: a cancelled evaluation must not become exit 127, an
  // ordinary red gate, a skipped PASS, or an empty successful result.
  if (inspection.cancelled === true || isAbortedSignal(deps.signal)) {
    return cancelled(inspection.changedFiles);
  }
  // Seed the status rows from the gate report (step verdicts); the
  // attribution fold below overwrites them with verdict-aware rows.
  // Inspections that never ran the gate (pass-cache hit, review-first
  // deferral, foreign-dirty notice, unstable tree) carry no rows and
  // must not clear the record of the last real evaluation; only a
  // disarmed config clears. Slice 6.
  if (deps.attributionRows !== undefined) {
    if (inspection.report.attributionRows !== undefined) {
      deps.attributionRows.rows = inspection.report.attributionRows;
    } else if (armedAttributionEntries(config.gate.attribution).length === 0) {
      deps.attributionRows.rows = undefined;
    }
  }
  const { changedFiles, report } = inspection;
  const gateFailed = report.ran && !report.ok;
  const reviewMissing = inspection.reviewMissing;
  const preflightOpen = inspection.preflightOpen;
  const weakened = inspection.weakenings.length > 0;

  // A weakened contract outranks the live gate outcome: the evidence was
  // gathered against moved goalposts, so the verdict names that first.
  const reason: "gate" | "review" | "preflight" | "weakened" = weakened
    ? "weakened"
    : gateFailed
      ? "gate"
      : preflightOpen
        ? "preflight"
        : "review";

  // Plan 31 §10 observability: one content-free counter line per evaluated
  // verdict. Skipped/disabled inspections return before this point and emit
  // nothing — they ran no commands and consulted no cache. Grep the user
  // log for `gate-counters` to measure command runs and cache decisions
  // instead of inferring them from absent block messages. Categories and
  // counts only: never file names, contents, or summaries.
  const emitCounters = (
    decision: "pass" | "blocked" | "standdown" | "notice",
    counterReason: string,
    extra?: { baselined?: true; attributed?: true },
  ): Promise<void> =>
    deps.log("info", "gate-counters", {
      outcome: decision,
      reason: counterReason,
      sessionID,
      commandsExecuted: report.steps.filter((step) => step.result !== undefined).length,
      cache: inspection.cache,
      review: inspection.reviewRequired ? inspection.reviewState : "not-required",
      ...(inspection.replayed === true ? { replayed: true as const } : {}),
      ...(extra?.baselined === true ? { baselined: true as const } : {}),
      ...(extra?.attributed === true ? { attributed: true as const } : {}),
    });

  /**
   * Shared notice-dedupe helper (plan 41 seam fix): read the previous
   * key for this session, compare, conditionally set, and return a
   * restore closure for stale/cancelled paths. Both notice domains
   * (foreign-dirty, foreign-findings) share one `noticeKeys` map with
   * namespaced key domains — one helper, never a copied block.
   */
  const dedupeNoticeKey = (noticeKey: string): { emit: boolean; restoreNoticeKey: () => void } => {
    const previousNoticeKey = deps.noticeKeys?.get(sessionID);
    const emit = previousNoticeKey !== noticeKey;
    if (emit) deps.noticeKeys?.set(sessionID, noticeKey);
    const restoreNoticeKey = (): void => {
      if (!emit || deps.noticeKeys === undefined) return;
      if (previousNoticeKey === undefined) deps.noticeKeys.delete(sessionID);
      else deps.noticeKeys.set(sessionID, previousNoticeKey);
    };
    return { emit, restoreNoticeKey };
  };

  if (inspection.notice === true) {
    const noticeKey = [...changedFiles].sort().join("\n");
    const { emit, restoreNoticeKey } = dedupeNoticeKey(noticeKey);
    await emitCounters("notice", "foreign-dirty-tree");
    if (isAbortedSignal(deps.signal)) {
      restoreNoticeKey();
      return cancelled(changedFiles);
    }
    // Attribution is monotonic within a session. If a tool starts during the
    // counter await, this inspection is stale: restore dedupe and evaluate the
    // ordinary gate instead of delivering a notice for session-owned changes.
    if (deps.sessionAttribution?.() !== "clean") {
      restoreNoticeKey();
      // The notice inspection seeded nothing (row-less report guard
      // above), but restore the outer record anyway so the recursive
      // evaluation's own cancelled() snapshots the true prior rows.
      if (deps.attributionRows !== undefined) {
        deps.attributionRows.rows = attributionRowsBefore;
      }
      return evaluateCompletion(deps);
    }
    return { decision: "notice", changedFiles, summary: inspection.summary, emit };
  }

  const restoreAccounting = async (
    count: number,
    snapshot: StuckSnapshot | undefined,
  ): Promise<void> => {
    if (count === 0) {
      await blockCounts.clear(sessionID);
    } else {
      await blockCounts.set(sessionID, count);
    }
    if (snapshot === undefined) {
      await stuckSnapshots.clear(sessionID);
    } else {
      await stuckSnapshots.record(sessionID, snapshot);
    }
  };
  const cancelPolicyMutation = async (
    count: number,
    snapshot: StuckSnapshot | undefined,
    trackedBefore?: string[],
  ): Promise<CompletionVerdict> => {
    // Re-add only entries this evaluation actually removed. Edits that
    // arrived concurrently remain tracked, and Git-only files never become
    // synthetic tracker entries merely because a pass was rolled back.
    for (const file of trackedBefore ?? []) {
      if (!tracker.has(file, directory)) tracker.add(file, directory);
    }
    await restoreAccounting(count, snapshot);
    return cancelled(changedFiles);
  };

  if (!gateFailed && !reviewMissing && !preflightOpen && !weakened) {
    const trackedBefore = tracker.getChangedFiles();
    // Per-session verdict on a shared per-directory tracker: remove only
    // the evaluated snapshot so other sessions' not-yet-evaluated files
    // survive the pass. Git-tracked files re-merge on the next inspection
    // anyway; this matters for gitignored tracker-only files.
    tracker.removeFiles(changedFiles, directory);
    await blockCounts.clear(sessionID);
    if (isAbortedSignal(deps.signal)) {
      return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
    }
    await stuckSnapshots.clear(sessionID);
    if (isAbortedSignal(deps.signal)) {
      return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
    }
    // A live pass disproves any recorded failure — including one observed on
    // a path that never consults the memo (e.g. an advisory pass after a
    // blocking failure). Blocking passes already cleared it inside the
    // inspection; this is a no-op for them. Manual `/df-verify` never sees
    // the session memo, so its passes cannot clear it (documented in plan 35
    // §5; the reuse budget still bounds the stale window to two idles).
    if (deps.failureMemo !== undefined) {
      deps.failureMemo.fingerprint = null;
      deps.failureMemo.report = null;
      deps.failureMemo.reuses = 0;
    }
    // Failure-baseline staleness on the pass path (plan 38 §4 step 0): a
    // clean pass never accepts anything, but without this a fully-fixed
    // tree would never surface its stale entries. Read-only reporting
    // plus opt-in auto-prune; never a verdict change. Advisory/off never
    // reach here (returned above).
    let baselineStaleNotice: string | undefined;
    if (
      config.gate.baseline !== undefined &&
      config.gate.block_on_failure &&
      !inspection.skipped &&
      report.ran
    ) {
      const baselinePath = resolve(directory, config.gate.baseline.file);
      let stale: BaselineEntry[] = [];
      try {
        const baselineFile = await loadBaselineFile(baselinePath);
        if (baselineFile !== null) {
          stale = fullyStaleEntries(baselineFile.entries, report);
          if (stale.length > 0 && (config.gate.baseline.prune ?? "manual") === "auto") {
            const kept = baselineFile.entries.filter((entry) => !stale.includes(entry));
            await writeBaselineFile(baselinePath, { version: 1, entries: kept });
            for (const entry of stale) {
              await deps.log("info", `baseline entry no longer fails, pruned: ${entry.signature}`, {
                reason,
                sessionID,
              });
            }
            stale = [];
          }
        }
      } catch {
        await deps.log(
          "error",
          `baseline file unreadable, continuing pass unchanged: ${baselinePath}`,
          { reason, sessionID },
        );
      }
      if (isAbortedSignal(deps.signal)) {
        return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
      }
      if (stale.length > 0) {
        baselineStaleNotice = formatStaleNotice(stale);
      }
    }
    // Skipped evaluations stay silent: they ran no commands and consulted
    // no cache, so there is nothing to count (and the skip path asserts
    // zero log entries).
    if (!inspection.skipped) {
      await emitCounters("pass", "none");
      if (isAbortedSignal(deps.signal)) {
        return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
      }
    }
    const passNote = report.ran || inspection.skipped ? inspection.summary : undefined;
    return {
      decision: "pass",
      changedFiles,
      // Preserve the historical note shape: detailed on run, skip note on
      // skip, absent when the gate never ran for any other reason. A stale
      // baseline notice appends without reshaping it.
      note:
        baselineStaleNotice === undefined || passNote === undefined
          ? passNote
          : `${passNote}\n\n${baselineStaleNotice}`,
    };
  }

  // Advisory: report loudly, never block. A weakened contract in advisory
  // lands here too — visible in the log and the pass note, never a block.
  if (!config.gate.block_on_failure) {
    const advisorySummary = inspection.summary;
    await deps.log(
      "error",
      `completion gate (advisory — not blocking) saw problems:\n${advisorySummary}`,
    );
    if (isAbortedSignal(deps.signal)) return cancelled(changedFiles);
    await emitCounters("pass", reason);
    if (isAbortedSignal(deps.signal)) return cancelled(changedFiles);
    return {
      decision: "pass",
      changedFiles,
      note: `completion gate (advisory — not blocking) saw problems:\n${advisorySummary}`,
    };
  }
  // Shared pass-with-note finalizer (plan 41 seam): the baselined
  // pass and the all-foreign attribution pass run the SAME state
  // ops — one code path, parameterized by note text + marker, never
  // a copied parallel implementation. The tree is still red, so the
  // pass cache is invalidated, never populated: every idle re-verifies
  // live.
  const finalizeNotedPass = async (
    note: string,
    extra: { baselined?: true; attributed?: true },
  ): Promise<CompletionVerdict> => {
    const trackedBefore = tracker.getChangedFiles();
    tracker.removeFiles(changedFiles, directory);
    await blockCounts.clear(sessionID);
    if (isAbortedSignal(deps.signal)) {
      return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
    }
    await stuckSnapshots.clear(sessionID);
    if (isAbortedSignal(deps.signal)) {
      return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
    }
    if (deps.failureMemo !== undefined) {
      deps.failureMemo.fingerprint = null;
      deps.failureMemo.report = null;
      deps.failureMemo.reuses = 0;
    }
    if (deps.passCache !== undefined) {
      deps.passCache.key = null;
      deps.passCache.summary = null;
    }
    await emitCounters("pass", reason, extra);
    if (isAbortedSignal(deps.signal)) {
      return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
    }
    return { decision: "pass", changedFiles, note };
  };

  // Failure baseline (plan 38 §4): accept configured (check × file)
  // pairs that failed before, block on anything new. Blocking-path only —
  // advisory/off returned above. Non-gate failures never consult it.
  let baselineAppendix = "";
  if (
    config.gate.baseline !== undefined &&
    gateFailed &&
    !reviewMissing &&
    !preflightOpen &&
    !weakened
  ) {
    const baselineConfig = config.gate.baseline;
    const signature = failureSignature(report, inspection);
    const files = [...changedFiles].sort();
    const baselinePath = resolve(directory, baselineConfig.file);
    let entries: BaselineEntry[] = [];
    try {
      const baselineFile = await loadBaselineFile(baselinePath);
      if (baselineFile === null) {
        await deps.log(
          "error",
          `baseline configured but file missing — run \`df baseline --write\`: ${baselinePath}`,
          { reason, sessionID },
        );
      } else {
        entries = baselineFile.entries;
      }
    } catch {
      await deps.log("error", `baseline file unreadable, blocking on merits: ${baselinePath}`, {
        reason,
        sessionID,
      });
    }
    if (isAbortedSignal(deps.signal)) return cancelled(changedFiles);
    const inScope =
      entries.length > 0 &&
      report.failedSteps.every(
        (step) =>
          // The attribution check is evidence input, not a verdict: its
          // failure must always flow through the session/foreign split.
          // Blanket-accepting it here would waive session-attributed
          // findings sight-unseen, defeating plan 41's core guarantee.
          !isAttributionStepName(step.name) &&
          baselineConfig.checks.includes(checkIdentity(step.name)),
      );
    const matched = inScope ? matchBaselinePair(entries, signature, files) : undefined;
    if (matched !== undefined) {
      return finalizeNotedPass(formatAcceptanceNote(matched), { baselined: true });
    }
    // No match: staleness on the current run's evidence, then fall through
    // to the normal block path below (the appendix rides `summary`).
    const stale = fullyStaleEntries(entries, report);
    if (stale.length > 0 && (baselineConfig.prune ?? "manual") === "auto") {
      try {
        const kept = entries.filter((entry) => !stale.includes(entry));
        await writeBaselineFile(baselinePath, { version: 1, entries: kept });
        for (const entry of stale) {
          await deps.log("info", `baseline entry no longer fails, pruned: ${entry.signature}`, {
            reason,
            sessionID,
          });
        }
      } catch {
        await deps.log("error", `baseline prune failed, blocking on merits: ${baselinePath}`, {
          reason,
          sessionID,
        });
      }
      if (isAbortedSignal(deps.signal)) return cancelled(changedFiles);
    } else if (stale.length > 0) {
      baselineAppendix = `\n\n${formatStaleNotice(stale)}`;
    } else if (entries.length > 0) {
      const sharesCheck = report.failedSteps.some((step) =>
        entries.some((entry) => entryChecks(entry).includes(checkIdentity(step.name))),
      );
      baselineAppendix =
        `\n\nPair differs from baseline — run \`df baseline --write\` to ` +
        (sharesCheck ? "narrow the entry, or fix the failure." : "accept it, or fix the failure.");
    }
  }
  // Session-scoped finding attribution (plan 41): on a still-blocking
  // gate failure that includes the attribution check step, delegate the
  // producer run, translate, blame, and split to the registered
  // evaluator (plan 48 slice 3 — the harness only folds the result).
  // All foreign → pass with note (shared finalizer); any
  // session-attributed → fall through to the normal block path with an
  // appendix naming both groups.
  // Blocking-path only, same conjunction as the baseline guard —
  // attribution must never waive review/preflight duties.
  let attributionAppendix = "";
  // Plan 49 slice 3: per-entry loop + outer aggregator. Every armed
  // block whose check step failed is evaluated on its intersected
  // files (slice 2 selection — trial ≡ gate scope per block); the
  // verdict is the AND over post-attribution block verdicts. A lone
  // *unconditional* armed entry renders byte-identically to the
  // pre-loop fold: same step name, same evaluator input (all changed
  // files, modulo selection's path normalization/dedupe), same note,
  // notice key, and appendix shapes. A lone
  // scoped entry is new capability: it evaluates on its intersected
  // files only, and unmatched files block.
  const armedAttribution = armedAttributionEntries(config.gate.attribution);
  const attributionArmed =
    armedAttribution.length > 0 &&
    config.gate.block_on_failure === true &&
    gateFailed &&
    !reviewMissing &&
    !preflightOpen &&
    !weakened &&
    armedAttribution.some((entry, index) =>
      report.failedSteps.some(
        (step) => step.name === attributionStepName(entry, armedAttribution.length, index),
      ),
    );
  if (attributionArmed) {
    const sessionStart = deps.sessionStartedAt?.();
    if (sessionStart !== undefined) {
      const timeout = config.gate.timeout ?? DEFAULT_GATE_TIMEOUT_SECONDS;
      const selection = selectAttributionEntries(armedAttribution, [...changedFiles]);
      // Evaluator port (plan 48 slice 3, per-entry since plan 49
      // slice 3): the companion owns the run/translate/blame/split
      // computation per block and the fold below renders the verdict.
      // Absent evaluator, empty analysis, AttributionError, or a
      // skipped block whose check failed all block on the gate's
      // original merits for that block — never a silent green.
      const evaluator = getAttributionEvaluator();
      interface BlockOutcome {
        verdict: "pass" | "foreign" | "block";
        split?: FindingSplit;
        blameByLine: Map<string, BlameInfo>;
        raced: Set<string>;
        /** Unknown (non-AttributionError) evaluator failure, rethrown after the bounded fold settles. */
        unknownError?: unknown;
        /** Abort observed mid-entry; the whole evaluation cancels. */
        cancelled?: boolean;
      }
      // Entries are independent (own producer/blame runs), so the
      // fold maps bounded like the gate checks instead of paying
      // N×(producer+blame) serial subprocess time. Workers never
      // throw (mapBounded contract): AttributionError folds to a
      // block outcome inline; unknown errors ride along and rethrow
      // after the fold, with the full pre-evaluation snapshot
      // restored first — rows, pass cache, and failure memo alike,
      // so a repeated throw cannot burn memo reuses (review #6).
      const outcomes = await mapBounded(
        armedAttribution,
        MAX_CONCURRENT_LINTS,
        async (entry, index): Promise<BlockOutcome> => {
          const blockOutcome = (): BlockOutcome => ({
            verdict: "block",
            blameByLine: new Map(),
            raced: new Set(),
          });
          const stepName = attributionStepName(entry, armedAttribution.length, index);
          const stepFailed = report.failedSteps.some((step) => step.name === stepName);
          const row = selection.perEntry[index];
          if (!stepFailed) {
            return { verdict: "pass", blameByLine: new Map(), raced: new Set() };
          }
          if (row?.skipped === true || evaluator === undefined || entry.producer === undefined) {
            return blockOutcome();
          }
          // check≡producer dedupe (review #2): when the gate check
          // already ran the identical command to completion, thread
          // its stdout into the evaluator instead of paying the
          // same subprocess twice per failed entry.
          const checkStep = report.steps.find((step) => step.name === stepName);
          const producerStdout =
            entry.check !== undefined &&
            entry.check === entry.producer &&
            checkStep !== undefined &&
            !checkStep.skipped &&
            checkStep.result !== undefined &&
            !checkStep.result.timedOut &&
            checkStep.result.cancelled !== true &&
            checkStep.result.exitCode <= 1
              ? checkStep.result.stdout
              : undefined;
          try {
            const analysis = await evaluator.evaluate({
              producer: entry.producer,
              // Interchange-convention default (plan 42); unregistered
              // values fail closed at the registry — the evaluator owns
              // that refusal the same way the inline path did.
              format: entry.format ?? "sarif",
              changedFiles: [...(row?.files ?? [])],
              directory,
              sessionStartedAt: sessionStart,
              run: deps.run,
              signal: deps.signal,
              timeout,
              ...(producerStdout !== undefined ? { producerStdout } : {}),
            });
            if (isAbortedSignal(deps.signal)) return { ...blockOutcome(), cancelled: true };
            if (
              !(
                analysis.own.length === 0 &&
                analysis.foreign.length === 0 &&
                analysis.unattributable.length === 0
              )
            ) {
              // Empty analysis is contradictory state (a failed check
              // with zero findings proves nothing), never a pass — the
              // evaluator-side equivalent of the retired inline
              // EmptyFindingsError rule: block on the gate's merits.
              const split: FindingSplit = {
                session: [...analysis.own, ...analysis.unattributable],
                foreign: analysis.foreign,
              };
              return {
                verdict: split.session.length === 0 ? "foreign" : "block",
                split,
                blameByLine: analysis.blame,
                raced: analysis.raced,
              };
            }
            return blockOutcome();
          } catch (error) {
            if (isAbortedSignal(deps.signal)) return { ...blockOutcome(), cancelled: true };
            // Evaluator failure fails closed like the retired inline
            // unattributable path: block on the gate's original merits.
            if (error instanceof AttributionError) return blockOutcome();
            return { ...blockOutcome(), unknownError: error };
          }
        },
      );
      if (isAbortedSignal(deps.signal) || outcomes.some((outcome) => outcome.cancelled === true)) {
        return cancelled(changedFiles);
      }
      const unknownFailure = outcomes.find((outcome) => outcome.unknownError !== undefined);
      if (unknownFailure !== undefined) {
        // Unverdicted evaluation records nothing: restore the full
        // pre-evaluation snapshot (the cancelled() contract) before
        // the unknown error propagates.
        if (deps.passCache !== undefined && passCacheBefore !== undefined) {
          deps.passCache.key = passCacheBefore.key;
          deps.passCache.summary = passCacheBefore.summary;
        }
        if (deps.failureMemo !== undefined && failureMemoBefore !== undefined) {
          deps.failureMemo.fingerprint = failureMemoBefore.fingerprint;
          deps.failureMemo.report = failureMemoBefore.report;
          deps.failureMemo.reuses = failureMemoBefore.reuses;
        }
        if (deps.attributionRows !== undefined) {
          deps.attributionRows.rows = attributionRowsBefore;
        }
        throw unknownFailure.unknownError;
      }
      // Per-block rows (plan 49 slice 6): entry, scope, attribution
      // verdict (or skipped-out-of-scope), counts. Recorded for
      // /df-status always; rendered into gate output only when the
      // tree has several blocks or any block skipped — a lone
      // unconditional block stays byte-identical to the pre-loop
      // fold (plan 49 §1 parity).
      const blockRows = armedAttribution.map((entry, index) => {
        const stepName = attributionStepName(entry, armedAttribution.length, index);
        const row = selection.perEntry[index];
        const outcome = outcomes[index];
        const scopeLabel = attributionScopeLabel(entry);
        const fileCount = row?.files.length ?? 0;
        if (row?.skipped === true) {
          const failed = report.failedSteps.some((s) => s.name === stepName);
          return formatAttributionRow(
            stepName,
            scopeLabel,
            `${ATTRIBUTION_OUT_OF_SCOPE_VERDICT}${failed ? " — check failed, blocks" : ""}`,
            fileCount,
          );
        }
        if (outcome?.verdict === "foreign") {
          return formatAttributionRow(
            stepName,
            scopeLabel,
            `passed — all findings foreign (${outcome.split?.foreign.length ?? 0} foreign)`,
            fileCount,
          );
        }
        if (outcome?.verdict === "block") {
          return formatAttributionRow(
            stepName,
            scopeLabel,
            outcome.split === undefined
              ? "blocked — unresolved (no attribution split)"
              : `blocked — ${outcome.split.session.length} session finding(s), ${outcome.split.foreign.length} foreign`,
            fileCount,
          );
        }
        const step = report.steps.find((s) => s.name === stepName);
        return formatAttributionRow(
          stepName,
          scopeLabel,
          step === undefined ? "passed" : describeStepOutcome(step),
          fileCount,
        );
      });
      if (deps.attributionRows !== undefined) {
        deps.attributionRows.rows = blockRows;
      }
      const showBlockRows =
        armedAttribution.length > 1 || selection.perEntry.some((r) => r.skipped === true);
      const blockRowsSection = showBlockRows
        ? `\n\nAttribution blocks:\n${blockRows.join("\n")}`
        : "";
      const unmatchedBlocking = selection.unmatchedFailClosed;
      const anyBlock = unmatchedBlocking || outcomes.some((outcome) => outcome.verdict === "block");
      if (!anyBlock && outcomes.some((outcome) => outcome.verdict === "foreign")) {
        const foreignOutcomes = outcomes.filter((outcome) => outcome.verdict === "foreign");
        const foreignFindings = foreignOutcomes.flatMap((outcome) => outcome.split?.foreign ?? []);
        const foreignLines = foreignOutcomes.flatMap((outcome) =>
          (outcome.split?.foreign ?? []).map((finding) =>
            formatForeignFinding(
              finding,
              outcome.blameByLine.get(blameLineKey(finding.path, finding.startLine)),
            ),
          ),
        );
        const note =
          `opencode-dev-framework finding attribution — ${foreignFindings.length} ` +
          `foreign findings below predate this session and do not block:\n${foreignLines.join("\n")}${blockRowsSection}`;
        // Entry-namespaced notice keys (plan 49): blocks never dedupe
        // against each other. A lone block keeps the pre-loop key
        // byte-identically.
        const noticeKey =
          armedAttribution.length <= 1
            ? `${ATTRIBUTION_STEP_NAME}:\n${foreignFindings
                .map((f) => findingKey(f))
                .sort()
                .join("\n")}`
            : outcomes
                .map((outcome, index) => {
                  if (outcome.verdict !== "foreign") return "";
                  const entry = armedAttribution[index];
                  const findings = outcome.split?.foreign ?? [];
                  return `${entry === undefined ? ATTRIBUTION_STEP_NAME : attributionStepName(entry, armedAttribution.length, index)}:\n${findings
                    .map((f) => findingKey(f))
                    .sort()
                    .join("\n")}`;
                })
                .filter((part) => part !== "")
                .join("\n");
        const { emit, restoreNoticeKey } = dedupeNoticeKey(noticeKey);
        if (emit) {
          await deps.log("warn", note, { outcome: "foreign-findings", reason, sessionID });
        }
        const verdict = await finalizeNotedPass(note, { attributed: true });
        if (verdict.decision === "cancelled") restoreNoticeKey();
        return verdict;
      }
      // Blocking fallthrough: each block with session findings renders
      // its appendix section (the pre-loop shapes, per block), and the
      // unmatched gap is named when it blocks.
      // Breakdown diagnosis reads (git status / rev-parse) run at most
      // once per evaluation, lazily — the per-outcome loop below would
      // otherwise repeat identical subprocesses per blocking block.
      let gitDiagnosisCache: { untracked: string[]; notARepo: boolean } | undefined;
      const loadGitDiagnosis = async (): Promise<
        { untracked: string[]; notARepo: boolean } | "cancelled"
      > => {
        if (gitDiagnosisCache !== undefined) return gitDiagnosisCache;
        let untracked: string[] = [];
        let notARepo = false;
        try {
          const statusResult = await deps.run(
            ["git", "status", "--porcelain=v1", "-z", "--untracked-files=normal"],
            { cwd: directory, timeout, signal: deps.signal },
          );
          if (isAbortedSignal(deps.signal) || statusResult.cancelled === true) {
            return "cancelled";
          }
          if (!statusResult.timedOut && statusResult.exitCode === 0) {
            untracked = parseGitStatusPorcelain(statusResult.stdout, true);
          }
          const probeResult = await deps.run(["git", "rev-parse", "--is-inside-work-tree"], {
            cwd: directory,
            timeout,
            signal: deps.signal,
          });
          if (isAbortedSignal(deps.signal) || probeResult.cancelled === true) {
            return "cancelled";
          }
          notARepo = probeResult.timedOut || probeResult.exitCode !== 0;
        } catch {
          if (isAbortedSignal(deps.signal)) return "cancelled";
          // Diagnostic reads must never veto the verdict: a spawn failure
          // means git itself failed, which the sentence already covers.
          untracked = [];
          notARepo = true;
        }
        if (isAbortedSignal(deps.signal)) return "cancelled";
        gitDiagnosisCache = { untracked, notARepo };
        return gitDiagnosisCache;
      };
      const appendixParts: string[] = [];
      for (const outcome of outcomes) {
        const split = outcome.split;
        if (split === undefined || split.session.length === 0) continue;
        const blameByLine = outcome.blameByLine;
        const raced = outcome.raced;
        // Both groups render through the shared finding formatter so the
        // line shape cannot diverge (plan 40 rows grammar: greppable).
        const sessionLines = split.session.map((finding) =>
          formatForeignFinding(
            finding,
            blameByLine.get(blameLineKey(finding.path, finding.startLine)),
          ),
        );
        const foreignLines =
          split.foreign.length === 0
            ? ""
            : `\n\nForeign findings (shown for context, not blocking):\n${split.foreign
                .map((finding) =>
                  formatForeignFinding(
                    finding,
                    blameByLine.get(blameLineKey(finding.path, finding.startLine)),
                  ),
                )
                .join("\n")}`;
        // Fail-closed messaging: diagnose unblamable session findings
        // without touching the verdict. The two diagnostic reads run only
        // when some session finding lacks blame (otherwise every section
        // below would be empty); both degrade to today's undiagnosed
        // block on failure.
        let diagnosis = "";
        // Mirror the split rule's sampling: a finding is
        // session-attributed when any line in its span lacks usable
        // blame, so the trigger checks the whole span, not just the
        // start line.
        const lacksBlame = (finding: Finding): boolean => {
          for (let line = finding.startLine; line <= finding.endLine; line += 1) {
            if ((blameByLine.get(blameLineKey(finding.path, line))?.commit ?? "") === "") {
              return true;
            }
          }
          return false;
        };
        const needsDiagnosis = split.session.some(lacksBlame);
        if (needsDiagnosis) {
          const loaded = await loadGitDiagnosis();
          if (loaded === "cancelled") return cancelled(changedFiles);
          diagnosis = formatAttributionHints({
            session: split.session,
            raced,
            untracked: loaded.untracked,
            notARepo: loaded.notARepo,
          });
        }
        appendixParts.push(
          `\n\nSession-attributed findings (blocking):\n${sessionLines.join("\n")}${foreignLines}${diagnosis}`,
        );
      }
      if (unmatchedBlocking) {
        appendixParts.push(
          `\n\nUnattributed changed files (matching no attribution scope):\n${selection.unmatched.map((file) => `- ${file}`).join("\n")}`,
        );
      }
      attributionAppendix = `${blockRowsSection}${appendixParts.join("")}`;
    }
  }
  // Proposal A (plan 31): review-reason blocks carry the prefilled skeleton.
  // Blocking-verdict boundary only — the advisory pass-through above and the
  // manual `verifyGate` path (raw `inspectCompletion`) never see this text.
  const prefill =
    reason === "review"
      ? `\n\n${reviewSkeletonPrefill(coverableChangedFiles(directory, changedFiles))}`
      : "";
  const summary = `${inspection.summary}${prefill}${baselineAppendix}${attributionAppendix}`;
  const maxBlocks = config.gate.max_blocks ?? 3;

  // No-progress early stand-down (docs/plans/14-stuck-detection.md): consecutive blocked
  // evaluations with the identical failure signature and no new edits buy
  // zero information, so stop spending the budget on them. One
  // investigate-then-fix cycle is tolerated (a single repeat still
  // blocks); the third identical evaluation stands down.
  const signature = failureSignature(report, inspection);
  const files = [...changedFiles].sort();
  const previous = await stuckSnapshots.get(sessionID);
  if (isAbortedSignal(deps.signal)) return cancelled(changedFiles);
  const noProgress =
    previous !== undefined &&
    previous.signature === signature &&
    previous.files.length === files.length &&
    previous.files.every((f, i) => f === files[i]);
  const repeats = noProgress ? previous.repeats + 1 : 0;
  if (repeats >= NO_PROGRESS_REPEATS) {
    const trackedBefore = tracker.getChangedFiles();
    tracker.removeFiles(changedFiles, directory);
    await blockCounts.clear(sessionID);
    if (isAbortedSignal(deps.signal)) {
      return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
    }
    // Standdown memory (plan 35): remember the exact tree so identical
    // follow-up idles stay silent instead of re-blocking. Null (unreadable
    // input) keeps today's clear — an unprovable tree must re-evaluate. The
    // key is computed over `files`, which the check reunites with the
    // rediscovery (tracker-only files are undiscoverable once cleared).
    const standdownKey = await stoodDownKeyFor(config, directory, files, inspection.reviewRequired);
    if (standdownKey === null) {
      await stuckSnapshots.clear(sessionID);
    } else {
      await stuckSnapshots.record(sessionID, {
        signature,
        files,
        repeats,
        stoodDownKey: standdownKey,
        reuses: 0,
      });
    }
    if (isAbortedSignal(deps.signal)) {
      return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
    }
    const stuckSummary =
      `opencode-dev-framework completion gate has seen the identical failure across ` +
      `${repeats + 1} evaluations with no new changes and is standing down to avoid ` +
      `trapping you. The requirement is STILL unmet:\n\n${summary}\n\n` +
      `Do not claim the work is complete. Tell the user plainly what remains unmet and why.`;
    await deps.log("error", stuckSummary, { reason, sessionID });
    if (isAbortedSignal(deps.signal)) {
      return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
    }
    await emitCounters("standdown", reason);
    if (isAbortedSignal(deps.signal)) {
      return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
    }
    return { decision: "standdown", reason, summary: stuckSummary, changedFiles };
  }
  await stuckSnapshots.record(sessionID, { signature, files, repeats });
  if (isAbortedSignal(deps.signal)) {
    return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore);
  }

  const blockCount = await blockCounts.increment(sessionID);
  if (isAbortedSignal(deps.signal)) {
    // The store mutation may have completed while the abort was in flight.
    // Restore the exact prior state instead of merely relabeling the now-
    // observable block as cancelled (or clearing earlier legitimate blocks).
    return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore);
  }

  if (blockCount > maxBlocks) {
    const trackedBefore = tracker.getChangedFiles();
    tracker.removeFiles(changedFiles, directory);
    await blockCounts.clear(sessionID);
    if (isAbortedSignal(deps.signal)) {
      return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
    }
    // Standdown memory (plan 35): same treatment as the no-progress path.
    const maxBlocksKey = await stoodDownKeyFor(config, directory, files, inspection.reviewRequired);
    if (maxBlocksKey === null) {
      await stuckSnapshots.clear(sessionID);
    } else {
      await stuckSnapshots.record(sessionID, {
        signature,
        files,
        repeats,
        stoodDownKey: maxBlocksKey,
        reuses: 0,
      });
    }
    if (isAbortedSignal(deps.signal)) {
      return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
    }
    const standdownSummary =
      `opencode-dev-framework completion gate has blocked ${maxBlocks} times and is standing ` +
      `down to avoid trapping you. The requirement is STILL unmet:\n\n${summary}\n\n` +
      `Do not claim the work is complete. Tell the user plainly what remains unmet and why.`;
    await deps.log("error", standdownSummary, { reason, sessionID });
    if (isAbortedSignal(deps.signal)) {
      return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
    }
    await emitCounters("standdown", reason);
    if (isAbortedSignal(deps.signal)) {
      return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore, trackedBefore);
    }
    return { decision: "standdown", reason, summary: standdownSummary, changedFiles };
  }

  await deps.log("error", summary, { reason, sessionID, blockCount, maxBlocks });
  if (isAbortedSignal(deps.signal)) {
    return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore);
  }
  await emitCounters("blocked", reason);
  if (isAbortedSignal(deps.signal)) {
    return cancelPolicyMutation(policyBlockCountBefore, policySnapshotBefore);
  }
  return {
    decision: "blocked",
    reason,
    summary: `${summary}\n\n(Block ${blockCount}/${maxBlocks} this session.)`,
    blockCount,
    maxBlocks,
    changedFiles,
  };
}
