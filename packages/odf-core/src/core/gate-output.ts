/**
 * Bounded per-step output capture for failed gate steps.
 *
 * A failed step used to reach the agent as `failed (exit 1)` and nothing
 * else: the block named the exit code, not the reason, so diagnosing meant
 * re-running the suite by hand — and a failure that did not reproduce (a
 * killed child, a flaky test) could not be diagnosed at all. The tail is
 * written to a project-private file and the block names the path, which
 * keeps transcripts small while making the real failure readable.
 *
 * Each failing evaluation writes its own run directory. A fixed path would
 * make two concurrent evaluations (two sessions, or a manual verify beside an
 * idle gate) delete each other's just-stamped file, and would let an old
 * block's pointer show a newer run's text; a run-scoped path is immutable
 * evidence for exactly the evaluation that named it. Runs are pruned by age on
 * the next failing evaluation, so a project that keeps failing does not
 * accumulate them.
 *
 * Scope is deliberate and owned here, not by callers: every failed step the
 * gate ran is captured (commands, acceptance checks, per-file lint) except
 * attribution steps — their output is scanner evidence whose carriage is
 * exactly what the sanitized formats govern, so copying it into a framework
 * file would route around that contract.
 *
 * Best effort by design: a gate verdict never depends on a diagnostic write.
 *
 * Plan: `docs/plans/51-failed-step-diagnostics.md`.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  describeStepOutcome,
  type GateReport,
  type GateStep,
  isAttributionStepName,
} from "./gate.js";
import { TRUNCATED_SUFFIX } from "./lint.js";
import { FRAMEWORK_DIR } from "./paths.js";

/** Directory (inside the framework-private dir) holding one dir per failing run. */
export const GATE_OUTPUT_DIR = "gate-output";

/**
 * Characters of combined output kept per step. A failing test suite can emit
 * megabytes; the last lines hold the failure, the head is the progress log.
 */
export const MAX_GATE_OUTPUT_TAIL_CHARS = 8000;

/** Cap on the `# command:` header line — a `{files}`-expanded argv can dwarf
 * the tail the bound exists for. */
export const MAX_GATE_OUTPUT_HEADER_CHARS = 500;

/** How long a run's capture survives. Long enough to read it after a block,
 * short enough that nothing accumulates. */
export const MAX_GATE_OUTPUT_AGE_MS = 60 * 60 * 1000;

/** Prefix marker: a tail cap has to say so before the kept text, not after.
 * Built from the shared `TRUNCATED_SUFFIX`, so one search phrase finds every
 * truncated payload in the tree. `limit` counts UTF-16 code units (what
 * `String#slice` indexes). */
const TRUNCATION_MARKER = `[${TRUNCATED_SUFFIX} — showing the last`;

/** Longest file stem kept, leaving room for the extension under the 255-byte
 * name limit most filesystems enforce. */
const MAX_FILE_STEM = 200;

/**
 * Filesystem-safe file name for a step name (`lint:src/a.ts` →
 * `lint-src-a.ts-<hash>.log`). Sanitization is lossy — `src/my file.ts` and
 * `src/my-file.ts` collapse to one stem — so a short hash of the raw name
 * disambiguates, and long monorepo paths keep a bounded stem.
 */
export function gateOutputFileName(stepName: string): string {
  const base = stepName.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const suffix = `-${createHash("sha256").update(stepName).digest("hex").slice(0, 8)}.log`;
  const room = Math.max(1, MAX_FILE_STEM - suffix.length);
  return `${(base === "" ? "step" : base).slice(0, room)}${suffix}`;
}

/** Project-relative directory of one evaluation's captures. */
export function gateOutputRunDir(run: string): string {
  return `${FRAMEWORK_DIR}/${GATE_OUTPUT_DIR}/${run}`;
}

/** Project-relative path the block names for a step's captured output. */
export function gateOutputRelPath(stepName: string, run: string): string {
  return `${gateOutputRunDir(run)}/${gateOutputFileName(stepName)}`;
}

/** `text`, bounded to `limit` characters including the marker — the marker is
 * budgeted inside the cap, as `lint.ts` does, so the cap stays exact. */
function boundedLine(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - TRUNCATED_SUFFIX.length))}${TRUNCATED_SUFFIX}`;
}

/** Combined stdout/stderr, tail-bounded. Empty when the step said nothing. */
export function stepOutputTail(step: GateStep, limit = MAX_GATE_OUTPUT_TAIL_CHARS): string {
  const stdout = step.result?.stdout ?? "";
  const stderr = step.result?.stderr ?? "";
  const combined = stdout === "" || stderr === "" ? `${stdout}${stderr}` : `${stdout}\n${stderr}`;
  if (combined.trim() === "") return "";
  if (combined.length <= limit) return combined;
  let start = combined.length - limit;
  const lead = combined.charCodeAt(start);
  // Never start on a low surrogate: a cut half-character encodes as U+FFFD.
  if (lead >= 0xdc00 && lead <= 0xdfff) start += 1;
  return `${TRUNCATION_MARKER} ${limit} characters]\n${combined.slice(start)}`;
}

/** A step whose output is worth capturing: failed (by exit code or timeout),
 * not skipped, and not a scanner's finding evidence. */
function isCapturable(step: GateStep): boolean {
  if (step.skipped || step.result === undefined) return false;
  if (isAttributionStepName(step.name)) return false;
  // Same predicate as the gate's failure accounting (`timedOut || exit !== 0`).
  return step.result.timedOut || step.result.exitCode !== 0;
}

/**
 * Remove run directories older than `MAX_GATE_OUTPUT_AGE_MS`. Age, not
 * "everything but mine": a sibling evaluation's fresh captures must never be
 * deleted by this one. `keep` names the caller's own run — a wall-clock jump
 * or a stalled write must not let a capture prune the files it just wrote.
 * Never throws.
 */
export async function pruneFailedStepOutputs(directory: string, keep?: string): Promise<void> {
  const root = join(directory, FRAMEWORK_DIR, GATE_OUTPUT_DIR);
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return; // Nothing captured yet (or unreadable): nothing to prune.
  }
  const now = Date.now();
  for (const entry of entries) {
    if (entry === keep) continue;
    const path = join(root, entry);
    try {
      const info = await stat(path);
      if (now - info.mtimeMs > MAX_GATE_OUTPUT_AGE_MS) {
        await rm(path, { recursive: true, force: true });
      }
    } catch {
      // Best effort: an unreadable or vanished entry is already gone.
    }
  }
}

/**
 * Write each failed step's bounded tail under a fresh run directory and
 * return a report whose steps name their captured path. The input is never
 * mutated — the step objects may be the ones a cached failure memo holds, and
 * a path stamped onto them after storage would describe a file a later
 * evaluation prunes.
 *
 * Never throws: a read-only tree or a full disk leaves the step failing on
 * its own result, with no path stamped.
 */
export async function captureFailedStepOutputs(
  directory: string,
  report: GateReport,
): Promise<GateReport> {
  // Pair each capturable step with its tail first: a silent step contributes
  // no file, and a run directory with nothing in it would be residue.
  const payloads: Array<{ step: GateStep; text: string }> = [];
  for (const step of report.failedSteps.filter(isCapturable)) {
    const tail = stepOutputTail(step);
    if (tail === "") continue;
    const header = [
      `# step: ${step.name}`,
      ...(step.command === undefined
        ? []
        : [`# command: ${boundedLine(step.command.join(" "), MAX_GATE_OUTPUT_HEADER_CHARS)}`]),
      `# verdict: ${describeStepOutcome(step)}`,
      "",
    ].join("\n");
    payloads.push({ step, text: `${header}${tail}` });
  }
  if (payloads.length === 0) {
    await pruneFailedStepOutputs(directory);
    return report;
  }
  const run = randomUUID().slice(0, 8);
  const dir = join(directory, FRAMEWORK_DIR, GATE_OUTPUT_DIR, run);
  try {
    await mkdir(dir, { recursive: true });
  } catch {
    // A read-only tree or a full disk must not turn a failing gate into a
    // crashed one: the step still fails on its own result.
    return report;
  }
  const captured = new Map<string, string>();
  for (const { step, text } of payloads) {
    try {
      await writeFile(join(dir, gateOutputFileName(step.name)), text, "utf8");
      captured.set(step.name, gateOutputRelPath(step.name, run));
    } catch {
      // Per-file failure: the remaining steps still get their capture.
    }
  }
  if (captured.size === 0) {
    // Every write failed: leave no empty run directory behind.
    await rm(dir, { recursive: true, force: true });
    await pruneFailedStepOutputs(directory);
    return report;
  }
  await pruneFailedStepOutputs(directory, run);
  const stamp = (step: GateStep): GateStep => {
    const path = captured.get(step.name);
    return path === undefined ? step : { ...step, outputPath: path };
  };
  return {
    ...report,
    steps: report.steps.map(stamp),
    failedSteps: report.failedSteps.map(stamp),
  };
}
