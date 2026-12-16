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
 *
 * Slice 1 (plan 48) added two more ports on the same contract: the
 * init flow registry (one entry per `/df-init-*` producer flow; slice
 * 2 moved all producer flows to the companion, which registers on
 * import — core holds only the registries) and the evaluator registry
 * (gate-time analysis behind a single-slot port; slice 3 moved the
 * analysis to the companion evaluator, so absent means no analysis to
 * fold — the gate falls through to the check's original merits).
 * Both are Map-backed like the translator registry (last registration
 * wins); unlike the translator consume path, which throws on unknown
 * format, these lookups return undefined when absent and never throw.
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

/**
 * A user-declared attribution entry (plan 49 slice 5): the scope,
 * check, producer, and translator format the operator supplies to
 * `/df-init-manual`. `scope` is optional — absent wires an
 * unconditional (unscoped) entry, the single-block shape. The manual
 * flow trial-validates the quadruple through the real translator at
 * write time; nothing here is discovered or guessed.
 */
export interface ManualAttributionArgs {
  /** Scope directory the entry owns; absent = unconditional. */
  scope?: string;
  /** Verdict command, exactly as it will run at the gate. */
  check: string;
  /** Findings producer command, exactly as it will run at the gate. */
  producer: string;
  /** Translator registry key the producer's output parses through. */
  format: string;
}

/**
 * Command deps for one producer init flow: the shared executor shape
 * minus the flow identity (`commandName`) and the flow body
 * (`runFlow`), which the flow itself supplies at registration. Lives
 * here (not beside the executor) so the flow registry needs no import
 * the executor module cannot satisfy without a cycle. The executor's
 * own deps interface extends this with the two injected fields.
 */
export interface ProducerInitCommandDeps {
  /** Target project directory (the config file lives here). */
  directory: string;
  /** Host command runner (trial, version probes). */
  run: RunCommand;
  /** Opaque host delivery handle, threaded through to `deliver`. */
  delivery: unknown;
  /** Re-sync a wired block instead of refusing it. */
  refresh: boolean;
  /**
   * User-declared attribution quadruple, threaded from the manual
   * flow's parsed args (`/df-init-manual`); populated only for that
   * flow — detection flows build their own plans and never read it.
   */
  manual?: ManualAttributionArgs;
  /** Abort signal for the trial run, where the host exposes one. */
  signal?: AbortSignal;
  /** Throws when the owning setup/state went stale mid-run. */
  checkAlive: () => void;
  /** Reload the project config after wiring; throws on invalid config. */
  reload: () => Promise<void>;
  /** Deliver the report to the session; throws on transport failure. */
  deliver: (text: string, delivery: unknown) => Promise<void>;
  /** Best-effort push channel (toast); must never throw. */
  notify?: (text: string) => Promise<void>;
  /** Side-channel observe (warn on reload failure). Never throws. */
  note: (level: "info" | "warn", message: string, extra?: Record<string, unknown>) => Promise<void>;
}

/**
 * One `/df-init-*` producer flow, as the adapters dispatch it: identity
 * plus the callables the handler needs at command-run time. The flow
 * module registers its entry on import; the companion owns all flows
 * (plan 48 slice 2). Hosts may load plugins concurrently, so adapters
 * never read presence at setup — they resolve the flow at invoke time
 * (plan 53), long after every plugin has loaded. A tree without the
 * flow degrades through the miss path instead of failing to load.
 */
export interface ProducerInitFlow {
  /** Producer label (`tsc`, `eslint`, `semgrep` — open string). */
  label: string;
  /** Translator registry key the flow trials through. */
  format: string;
  /** `renderHelp` line for this flow's command (core reads, flow owns). */
  helpLine: string;
  /** Parse the raw host argument shape into init args. */
  parseArgs(raw: string): { refresh: boolean; manual?: ManualAttributionArgs };
  /** Run the flow end to end; resolves true when the report was handed off. */
  runCommand(deps: ProducerInitCommandDeps): Promise<boolean>;
}

const initFlows = new Map<string, ProducerInitFlow>();

/** Register a producer init flow (flow modules call this on import). */
export function registerInitFlow(flow: ProducerInitFlow): void {
  initFlows.set(flow.label, flow);
}

/** Look up a producer init flow by label; undefined when absent, never throws. */
export function getInitFlow(label: string): ProducerInitFlow | undefined {
  return initFlows.get(label);
}

/** Registered flow labels, in registration order. */
export function initFlowLabels(): string[] {
  return [...initFlows.keys()];
}

/**
 * Refusal lines for a command whose init flow is not registered (the
 * adapter looked the label up and found nothing — e.g. the host loaded
 * core before the companion, or the companion is absent). Names the
 * label so the report stays greppable per command; writes nothing,
 * hands off so the dead end is seen. Core-owned and producer-agnostic:
 * adapters need the miss path whether or not the flow machinery (which
 * lives in the companion) is present.
 */
export function missingInitFlowLines(commandName: string, label: string): string[] {
  return [
    `${commandName}: no init flow is registered for label \`${label}\` — ` +
      "the producer flows load with their modules; without the flow there is nothing to wire. Nothing written.",
  ];
}

/**
 * Adapter miss path: deliver the unregistered-flow refusal so delivery,
 * notify, and handoff behave exactly like every other clean+handoff
 * refusal (no throw — a missing flow is a precondition outcome, not a
 * crash). Takes the flow-independent deps only; the refusal needs no
 * refresh flag. Mirrors the shared executor's clean+handoff branch
 * (same text shape, same notify-first ordering, same deliver-failure
 * wording) without importing the companion-owned machinery.
 */
export async function runMissingInitFlowCommand(
  commandName: string,
  label: string,
  deps: Omit<ProducerInitCommandDeps, "refresh">,
): Promise<boolean> {
  deps.checkAlive();
  const text = [`${commandName}:`, ...missingInitFlowLines(commandName, label)].join("\n");
  if (deps.notify !== undefined) {
    await deps.notify(text);
    // The toast is transient: keep the same report in the server log so
    // a dismissed toast loses nothing. `note` never throws by contract.
    await deps.note("info", `${commandName} notified without a turn`, { text });
    return true;
  }
  try {
    await deps.deliver(text, deps.delivery);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${commandName} wrote nothing but the handoff back to the session failed (${detail}); re-run to review.`,
    );
  }
  return true;
}

/** Gate-time attribution split, as an evaluator returns it. */
export interface AttributionAnalysis {
  /** Findings introduced this session: block. */
  own: Finding[];
  /** Findings predating the session: notice, never block. */
  foreign: Finding[];
  /**
   * Findings the evaluator could not attribute: the harness folds
   * these into the session block (fail-closed — unattributed proves
   * nothing), so evaluators report them honestly instead of guessing.
   */
  unattributable: Finding[];
  /**
   * Blame info keyed by `blameLineKey`, as `blameFindings` returns it.
   * The harness renders finding rows through the same formatter as the
   * retired inline path, so the evaluator must carry the blame map
   * along — without it the notice/block assembly would silently lose
   * its blame annotations.
   */
  blame: Map<string, BlameInfo>;
  /**
   * `findingKey` raced set, as `blameFindings` returns it. Carried for
   * the same rendering reason (the diagnosis formatter reads it
   * directly; the split rule was already applied by the evaluator).
   */
  raced: Set<string>;
}

/**
 * Gate-time attribution analysis behind a port: the evaluator runs the
 * producer, translates, blames, and splits, and the harness folds the
 * result through the same verdict path as the inline body. The
 * evaluator owns blame internally and must neither retain nor mutate
 * the `changedFiles` snapshot (the harness passes a copy). An
 * all-empty analysis (no own, foreign, or unattributable findings)
 * folds to unattributable — a failed check with zero findings is
 * contradictory state, never a pass (the evaluator-side equivalent of
 * the inline `EmptyFindingsError` rule). Throw `AttributionError` when
 * the analysis cannot complete, including on timeout: the harness
 * blocks on the gate's merits. Unknown errors propagate.
 */
export interface AttributionEvaluator {
  evaluate(input: {
    /** Producer command string, as wired in the attribution block. */
    producer: string;
    /** Translator/format key, as wired (interchange default resolved by caller). */
    format: string;
    /** Worktree-relative changed files at gate time (a copy; do not retain). */
    changedFiles: string[];
    /**
     * Stdout of a gate check that already ran the identical command
     * to completion (producer === check), when the caller supplies
     * it — the evaluator translates it instead of paying the same
     * subprocess twice. Absent on the failure-memo replay path and
     * whenever check and producer differ; the evaluator then runs
     * the producer itself.
     */
    producerStdout?: string;
    /**
     * Worktree root: cwd for the producer and blame runs, containment
     * base for blame. The retired inline body used the harness's
     * directory; the evaluator needs the same root.
     */
    directory: string;
    /**
     * Session start in milliseconds (the harness's `sessionStartedAt`).
     * The split rule samples author-time against it in whole seconds;
     * the evaluator floors it the same way the inline body did.
     */
    sessionStartedAt: number;
    /** Host command runner. */
    run: RunCommand;
    /** Abort signal, where the host exposes one. */
    signal?: AbortSignal;
    /**
     * Wall-clock budget in seconds for the evaluator's internal runs
     * (the resolved gate timeout, default applied by the caller). The
     * evaluator must bound its producer and blame runs by it — an
     * unbounded evaluator hangs the gate instead of timing out.
     */
    timeout: number;
  }): Promise<AttributionAnalysis>;
}

let attributionEvaluator: AttributionEvaluator | undefined;

/** Register the gate-time attribution evaluator; last registration wins. */
export function registerAttributionEvaluator(evaluator: AttributionEvaluator): void {
  attributionEvaluator = evaluator;
}

/** Look up the gate-time attribution evaluator; undefined when absent, never throws. */
export function getAttributionEvaluator(): AttributionEvaluator | undefined {
  return attributionEvaluator;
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

/** Per-finding attribution verdict: the rule both split views share. */
export type FindingLabel = "own" | "foreign" | "unattributable";

/**
 * Label one finding by blame author-time against session start
 * (seconds precision; ties → session). The whole region is sampled —
 * a session-attributed line makes the finding session-attributed, so
 * a session appending lines to a legacy block cannot hide behind the
 * legacy start line. Positive session evidence (uncommitted lines,
 * author-time 0, or author-time at/after session start) dominates:
 * the finding is `own`. Otherwise missing blame, negative
 * (synthesized unblamable) author-times, raced regions, or absurd
 * spans mean the finding could not be attributed —
 * `unattributable` (fail-closed: unattributed proves nothing). Only
 * a fully blamed region older than the session is `foreign`.
 */
export function labelFinding(
  finding: Finding,
  blame: Map<string, BlameInfo>,
  raced: Set<string>,
  sessionStartSec: number,
): FindingLabel {
  if (raced.has(findingKey(finding))) return "unattributable";
  if (finding.endLine - finding.startLine > MAX_ATTRIBUTED_SPAN_LINES) return "unattributable";
  let unattributed = false;
  for (let line = finding.startLine; line <= finding.endLine; line += 1) {
    const info = blame.get(blameLineKey(finding.path, line));
    if (info === undefined || info.authorTime < 0) {
      unattributed = true;
      continue;
    }
    if (info.authorTime === 0 || info.authorTime >= sessionStartSec) return "own";
  }
  return unattributed ? "unattributable" : "foreign";
}

/**
 * Three-way split for the evaluator contract: session-attributed
 * findings as `own`, predating findings as `foreign`, could-not-
 * attribute findings as `unattributable`. Buckets preserve finding
 * order. `own` plus `unattributable` is exactly the `session` set
 * `splitFindings` computes — the rule lives in `labelFinding`, once.
 */
export function splitFindingsLabeled(
  findings: Finding[],
  blame: Map<string, BlameInfo>,
  raced: Set<string>,
  sessionStartSec: number,
): { own: Finding[]; foreign: Finding[]; unattributable: Finding[] } {
  const own: Finding[] = [];
  const foreign: Finding[] = [];
  const unattributable: Finding[] = [];
  for (const finding of findings) {
    const label = labelFinding(finding, blame, raced, sessionStartSec);
    if (label === "own") own.push(finding);
    else if (label === "foreign") foreign.push(finding);
    else unattributable.push(finding);
  }
  return { own, foreign, unattributable };
}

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
    (labelFinding(finding, blame, raced, sessionStartSec) === "foreign" ? foreign : session).push(
      finding,
    );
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
