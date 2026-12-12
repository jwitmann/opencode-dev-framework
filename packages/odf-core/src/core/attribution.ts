/**
 * Session-scoped finding attribution (plan 41): blame-gated split of
 * baseline-scanner findings into session-attributed (block) vs foreign
 * (notice, never block).
 *
 * Seam (two-package direction, plans 36/42): this module owns the ports —
 * the `Finding` shape, the translator registry (empty by default;
 * companions register), the split rule, the git blame runner, and the
 * notice builder — and never names a scanner. Scanner specifics live in
 * the companion package, which imports from here, never the reverse
 * (per-package `seams` tests enforce the direction). The harness
 * programs to these ports only.
 */

import { stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { RunCommand } from "./host.js";
import { isAbortedSignal } from "./host.js";

/** One scanner finding, all translators normalize to this shape. */
export interface Finding {
  /** Scanner-relative path (same convention as gate changed files). */
  path: string;
  /** 1-based region bounds, inclusive. */
  startLine: number;
  endLine: number;
  /**
   * 1-based column bounds, inclusive. Optional: producers without
   * column data omit both. Blame and dedup keys ignore columns
   * (line-granular); the notice renderer appends them when present.
   */
  startColumn?: number;
  endColumn?: number;
  /** Producer-supplied source snippet (trimmed by translators). Render-only. */
  snippet?: string;
  /**
   * Rule documentation URL (trimmed by translators). Render-only, like
   * `snippet`: blame and notice-dedup keys ignore it (`findingKey`
   * picks path/lines only). SARIF translators take the rule
   * descriptor's `helpUri`; semgrep-json takes the first
   * `extra.metadata.references` entry.
   */
  ruleUrl?: string;
  ruleId: string;
  message: string;
}

/** Blame evidence for one finding region. */
export interface BlameInfo {
  /** Seconds since epoch (`author-time`, never committer-time). */
  authorTime: number;
  /** Blaming commit sha (porcelain block header). */
  commit: string;
}

/** A translator parses one producer stdout into findings. */
export type FindingsTranslator = (stdout: string) => Finding[];

const translators = new Map<string, FindingsTranslator>();

/** Register a producer-output translator (scanner modules call this on import). */
export function registerFindingTranslator(format: string, translate: FindingsTranslator): void {
  translators.set(format, translate);
}

/** Attribution failure: unparseable, empty, or unknown-format output. */
export class AttributionError extends Error {}

/**
 * Valid pipe, zero findings (clean tree, or every finding suppressed).
 * A subclass of AttributionError so fail-closed catch sites keep
 * working untouched — callers that can distinguish a clean tree (the
 * init trial) catch this first and pass; the gate path keeps blocking
 * on it (a failed check with zero translatable findings is
 * contradictory state, never a pass).
 */
export class EmptyFindingsError extends AttributionError {}

/**
 * Translate producer stdout into findings. Throws AttributionError on
 * unknown format or unparseable output — both fail closed everywhere.
 * A valid-but-empty finding list throws EmptyFindingsError so
 * liveness-proving callers can pass a clean tree while the gate still
 * blocks (see the subclass contract above).
 */
export function translateProducerOutput(stdout: string, format: string): Finding[] {
  const translate = translators.get(format);
  if (translate === undefined) {
    throw new AttributionError(`Unknown findings format: ${format}`);
  }
  let findings: Finding[];
  try {
    findings = translate(stdout);
  } catch (error) {
    if (error instanceof AttributionError) throw error;
    throw new AttributionError(
      `Findings translator failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (findings.length === 0) {
    throw new EmptyFindingsError("Producer reported no findings");
  }
  return findings;
}

/** Strict record guard — translators never guess at shapes. Shared by
 * scanner translators so strictness does not fork per scanner. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Normalize a scanner artifact path to a worktree-relative path:
 * strip `file://`, percent-decode. Absolute paths pass through —
 * containment is enforced at blame time (fail-closed per finding).
 */
export function normalizeFindingPath(uri: string): string {
  const stripped = uri.startsWith("file://") ? uri.slice("file://".length) : uri;
  try {
    return decodeURIComponent(stripped);
  } catch {
    throw new AttributionError(`Undecodable finding path: ${uri}`);
  }
}

/** Reject non-integer, non-positive, or inverted spans at translate time. */
export function assertLineRange(startLine: number, endLine: number): void {
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine
  ) {
    throw new AttributionError(`Invalid finding span ${String(startLine)}-${String(endLine)}`);
  }
}

/**
 * Reject non-integer or non-positive columns, and end-before-start
 * on a single line. Absent columns are fine (producer has none) —
 * present-but-malformed fails closed, per the assertLineRange
 * precedent. Value validation only: translators decide
 * pair-completeness per producer schema (see normalizeColumns).
 */
export function assertColumnRange(
  startColumn: number | undefined,
  endColumn: number | undefined,
  startLine: number,
  endLine: number,
): void {
  for (const column of [startColumn, endColumn]) {
    if (column !== undefined && (!Number.isInteger(column) || column < 1)) {
      throw new AttributionError(`Invalid finding column ${String(column)}`);
    }
  }
  if (
    startColumn !== undefined &&
    endColumn !== undefined &&
    startLine === endLine &&
    endColumn < startColumn
  ) {
    throw new AttributionError(
      `Invalid finding columns ${String(startColumn)}-${String(endColumn)}`,
    );
  }
}

/**
 * Validate one producer's optional column pair for spread into a
 * Finding. Complete pair passes through; both absent yields no
 * fields; anything else (half span, wrong types) fails closed —
 * columns are render-only metadata, so unlike blame's line range
 * they need no closure default. SARIF and semgrep-json translators
 * spread this (their schemas carry columns as an optional pair);
 * the ESLint translator anchors on its schema-required `column`
 * and calls assertColumnRange directly instead. Translators hold
 * no other per-scanner copy of this rule; they extract raw values
 * and spread (or anchor on) the shared validators.
 */
export function normalizeColumns(
  startColumn: unknown,
  endColumn: unknown,
  startLine: number,
  endLine: number,
): { startColumn?: number; endColumn?: number } {
  if (startColumn === undefined && endColumn === undefined) return {};
  if (typeof startColumn !== "number" || typeof endColumn !== "number") {
    throw new AttributionError("Finding has a malformed column span");
  }
  assertColumnRange(startColumn, endColumn, startLine, endLine);
  return { startColumn, endColumn };
}

/** Stable map key for one finding region (raced set, notices). */
export function findingKey(finding: Pick<Finding, "path" | "startLine" | "endLine">): string {
  return `${finding.path}:${finding.startLine}-${finding.endLine}`;
}

/** Stable map key for one blamed line. */
export function blameLineKey(path: string, line: number): string {
  return `${path}:${line}`;
}

/** Session-attributed findings block; foreign findings are notice-only. */
export interface FindingSplit {
  session: Finding[];
  foreign: Finding[];
}

/** Absurd spans fail closed instead of looping the blame map. */
const MAX_ATTRIBUTED_SPAN_LINES = 10_000;

/**
 * Split findings by blame author-time against session start (seconds
 * precision; ties → session). Policy: the whole region is sampled —
 * any session-attributed line in [startLine, endLine] makes the
 * finding session-attributed, so a session appending lines to a
 * legacy block cannot hide behind the legacy start line. Missing
 * blame info, raced regions, or absurd spans → session (fail-closed:
 * unattributed proves nothing). Author-time 0 (`Not Committed Yet`,
 * including uncommitted lines) → session: uncommitted work belongs
 * to the working tree.
 */
export function splitFindings(
  findings: Finding[],
  blame: Map<string, BlameInfo>,
  raced: Set<string>,
  sessionStartSec: number,
): FindingSplit {
  const session: Finding[] = [];
  const foreign: Finding[] = [];
  for (const finding of findings) {
    if (raced.has(findingKey(finding))) {
      session.push(finding);
      continue;
    }
    if (finding.endLine - finding.startLine > MAX_ATTRIBUTED_SPAN_LINES) {
      session.push(finding);
      continue;
    }
    let isForeign = true;
    for (let line = finding.startLine; line <= finding.endLine; line += 1) {
      const info = blame.get(blameLineKey(finding.path, line));
      if (info === undefined || info.authorTime <= 0 || info.authorTime >= sessionStartSec) {
        isForeign = false;
        break;
      }
    }
    (isForeign ? foreign : session).push(finding);
  }
  return { session, foreign };
}

/** Porcelain `author-time` per blamed line (final line numbers). */
export function parseBlamePorcelain(porcelain: string): Map<number, BlameInfo> {
  const perLine = new Map<number, BlameInfo>();
  let final = 0;
  let count = 0;
  let commit = "";
  let authorTime = -1;
  const flush = (): void => {
    if (count > 0 && commit !== "" && authorTime >= 0) {
      for (let line = final; line < final + count; line += 1) {
        perLine.set(line, { authorTime, commit });
      }
    }
  };
  for (const line of porcelain.split("\n")) {
    // Boundary (`^sha`) blocks record nothing: flush the previous
    // block first (a boundary's own `author-time` lines must never
    // leak into it), then reset so following lines attach to no
    // block. Real boundary blocks DO emit author lines — without the
    // reset they would overwrite the previous block's time.
    if (line.startsWith("^")) {
      flush();
      commit = "";
      final = 0;
      count = 0;
      authorTime = -1;
      continue;
    }
    const header = /^([0-9a-f]{40}) (\d+) (\d+) (\d+)(?:\t.*)?$/.exec(line);
    if (header !== null) {
      flush();
      commit = header[1];
      final = Number(header[3]);
      count = Number(header[4]);
      authorTime = -1;
      continue;
    }
    const match = /^author-time (\d+)$/.exec(line);
    if (match !== null) authorTime = Number(match[1]);
  }
  flush();
  return perLine;
}

/**
 * Blame every finding region against the worktree (never a revision —
 * staged-but-uncommitted session lines must blame the worktree, not
 * HEAD, or they misclassify foreign: plan-41 fail-open fix). One
 * `git blame` per file with batched `-L` flags. Returns blame info
 * keyed by `blameLineKey` plus the `findingKey` raced set. Throws on
 * abort/timeout (the call site treats those as unattributable →
 * block); a single unblamable file (non-zero exit — binary, deleted,
 * renamed) resolves its own findings to session-attributed and the run
 * continues, so one poisoned file cannot veto attribution for the
 * rest. Scanner paths are contained to the project directory
 * (fail-closed per finding on escape). Same-ms rewrites can slip the
 * mtime race check — accepted residual, fail-closed direction.
 */
export async function blameFindings(
  run: RunCommand,
  directory: string,
  findings: Finding[],
  timeout: number,
  signal?: AbortSignal,
): Promise<{ blame: Map<string, BlameInfo>; raced: Set<string> }> {
  const blame = new Map<string, BlameInfo>();
  const raced = new Set<string>();
  const byFile = new Map<string, Finding[]>();
  for (const finding of findings) {
    const list = byFile.get(finding.path) ?? [];
    list.push(finding);
    byFile.set(finding.path, list);
  }
  for (const [path, regions] of byFile) {
    const absolute = isAbsolute(path) ? path : join(directory, path);
    const inside =
      relative(directory, absolute) !== ".." &&
      !relative(directory, absolute).startsWith(`..${sep}`) &&
      !relative(directory, absolute).startsWith("../");
    if (!inside) {
      // Escapes the project tree: unattributable → session, per finding.
      for (const finding of regions) {
        blame.set(blameLineKey(finding.path, finding.startLine), { authorTime: -1, commit: "" });
      }
      continue;
    }
    let before: number | undefined;
    try {
      before = (await stat(absolute)).mtimeMs;
    } catch {
      before = undefined;
    }
    const args = ["blame", "--porcelain"];
    for (const region of regions) {
      args.push("-L", `${region.startLine},+${region.endLine - region.startLine + 1}`);
    }
    args.push("--", path);
    const result = await run(["git", ...args], { cwd: directory, timeout, signal });
    if (result.cancelled || isAbortedSignal(signal)) {
      throw new AttributionError("Blame aborted");
    }
    if (result.timedOut) {
      throw new AttributionError(`Git blame timed out for ${path}`);
    }
    if (result.exitCode !== 0) {
      for (const finding of regions) {
        blame.set(blameLineKey(finding.path, finding.startLine), { authorTime: -1, commit: "" });
      }
      continue;
    }
    let after: number | undefined;
    try {
      after = (await stat(absolute)).mtimeMs;
    } catch {
      after = undefined;
    }
    if (before !== after) {
      for (const finding of regions) raced.add(findingKey(finding));
      continue;
    }
    const perLine = parseBlamePorcelain(result.stdout);
    for (const finding of regions) {
      for (let line = finding.startLine; line <= finding.endLine; line += 1) {
        const info = perLine.get(line);
        // Blame silent on a reported line: unattributable → session.
        // (Raced files never reach here — handled above.)
        blame.set(blameLineKey(finding.path, line), info ?? { authorTime: -1, commit: "" });
      }
    }
  }
  return { blame, raced };
}

/** Name one foreign finding for the notice (reveal, never mute). */
export function formatForeignFinding(finding: Finding, info: BlameInfo | undefined): string {
  const blame =
    info === undefined || info.commit === ""
      ? "blame unavailable"
      : `blaming commit ${info.commit} (author-time ${info.authorTime})`;
  // Span detail appends only when span data is present: the greppable
  // `path:startLine` prefix stays byte-identical for span-less
  // findings (pinned by test). A same-line point column renders bare.
  let location = `${finding.path}:${finding.startLine}`;
  if (finding.startColumn !== undefined) location += `:${finding.startColumn}`;
  if (finding.endLine > finding.startLine) {
    location += `-${finding.endLine}`;
    if (finding.endColumn !== undefined) location += `:${finding.endColumn}`;
  } else if (finding.endColumn !== undefined && finding.endColumn !== finding.startColumn) {
    location +=
      finding.startColumn === undefined
        ? `-${finding.endLine}:${finding.endColumn}`
        : `-${finding.endColumn}`;
  }
  const snippet =
    finding.snippet !== undefined && finding.snippet !== "" ? ` — "${finding.snippet}"` : "";
  const link =
    finding.ruleUrl !== undefined && finding.ruleUrl !== "" ? ` — ${finding.ruleUrl}` : "";
  return `- ${finding.ruleId} at ${location} — ${finding.message}${snippet}${link} [${blame}]`;
}
