/**
 * Semgrep scanner specifics for finding attribution (plan 41 seam,
 * plan 42 home): the `semgrep_output_v1` JSON shape normalized to the
 * core `Finding` shape. Imports from core only — core never imports
 * from here (per-package `seams` tests enforce the direction).
 */

import {
  AttributionError,
  asRecord,
  assertLineRange,
  type Finding,
  normalizeColumns,
  normalizeFindingPath,
  registerFindingTranslator,
} from "opencode-dev-framework/dist/core/attribution.js";

import { type EvidenceMode, evidenceMessage } from "./evidence.js";
/** Producer `format` values this module handles. */
import { SEMGREP_JSON_FORMAT, SEMGREP_JSON_SANITIZED_FORMAT } from "./formats.js";

export { SEMGREP_JSON_FORMAT, SEMGREP_JSON_SANITIZED_FORMAT };

/**
 * Translate `semgrep --json` output to core findings. Strict: any
 * result missing check_id, path, span, or message throws (fail-closed
 * — guessing at scanner output is the treadmill).
 */
export function parseSemgrepJson(stdout: string): Finding[] {
  return parseSemgrepJsonMode(stdout, "full");
}

/**
 * Sanitized variant (plan 50, opt-in): identical mapping and strictness
 * — a missing message still throws — but producer evidence is dropped:
 * `extra.lines` is never read (no snippet), `extra.message` is never
 * copied (it interpolates matched literals; a pointer is synthesized
 * instead), and no rule URL is carried.
 */
export function parseSemgrepJsonSanitized(stdout: string): Finding[] {
  return parseSemgrepJsonMode(stdout, "none");
}

function parseSemgrepJsonMode(stdout: string, mode: EvidenceMode): Finding[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new AttributionError("Producer stdout is not JSON");
  }
  const results = asRecord(parsed)?.results;
  if (!Array.isArray(results)) throw new AttributionError("semgrep JSON has no results");
  const findings: Finding[] = [];
  for (const item of results) {
    const entry = asRecord(item);
    if (entry === undefined) throw new AttributionError("semgrep result is not an object");
    const start = asRecord(entry.start);
    const end = asRecord(entry.end) ?? start;
    const extra = asRecord(entry.extra);
    const checkId = entry.check_id;
    const path = entry.path;
    const startLine = start?.line;
    const endLine = end?.line ?? startLine;
    const startColumn = start?.col;
    const endColumn = end?.col;
    const message = extra?.message;
    // Sanitized mode never reads the evidence-bearing fields at all.
    const lines = mode === "none" ? undefined : extra?.lines;
    if (
      typeof checkId !== "string" ||
      typeof path !== "string" ||
      typeof startLine !== "number" ||
      typeof endLine !== "number" ||
      typeof message !== "string"
    ) {
      throw new AttributionError("semgrep result missing check_id, path, span, or message");
    }
    assertLineRange(startLine, endLine);
    const normalizedPath = normalizeFindingPath(path);
    // Rule documentation: the first non-blank `extra.metadata`
    // references entry (semgrep registry rules list source URLs
    // there). Absent, empty, or blank → no link, never an error.
    // Sanitized mode carries no producer-controlled URL at all.
    const references = mode === "none" ? undefined : asRecord(extra?.metadata)?.references;
    const ruleUrl = Array.isArray(references)
      ? references
          .map((reference) => (typeof reference === "string" ? reference.trim() : ""))
          .find((reference) => reference !== "")
      : undefined;
    findings.push({
      path: normalizedPath,
      startLine,
      endLine,
      ...normalizeColumns(startColumn, endColumn, startLine, endLine),
      ...(typeof lines === "string" && lines.trim() !== "" ? { snippet: lines.trim() } : {}),
      ...(ruleUrl !== undefined ? { ruleUrl } : {}),
      ruleId: checkId,
      // Sanitized mode synthesizes a pointer from identity fields only;
      // the agent opens path:line locally for the matched text.
      message: evidenceMessage(mode, message, {
        path: normalizedPath,
        line: startLine,
        ruleId: checkId,
      }),
    });
  }
  // Translators return what they parse (possibly empty) — the core
  // owns the empty error (EmptyFindingsError) so liveness-proving
  // callers can pass a clean tree while the gate still blocks.
  return findings;
}

registerFindingTranslator(SEMGREP_JSON_FORMAT, parseSemgrepJson);
registerFindingTranslator(SEMGREP_JSON_SANITIZED_FORMAT, parseSemgrepJsonSanitized);
