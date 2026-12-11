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
  normalizeFindingPath,
  registerFindingTranslator,
} from "opencode-dev-framework/dist/core/attribution.js";

/** Producer `format` value this module handles. */
export const SEMGREP_JSON_FORMAT = "semgrep-json";

/**
 * Translate `semgrep --json` output to core findings. Strict: any
 * result missing check_id, path, span, or message throws (fail-closed
 * — guessing at scanner output is the treadmill).
 */
export function parseSemgrepJson(stdout: string): Finding[] {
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
    const message = extra?.message;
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
    findings.push({
      path: normalizeFindingPath(path),
      startLine,
      endLine,
      ruleId: checkId,
      message,
    });
  }
  if (findings.length === 0) throw new AttributionError("Producer reported no findings");
  return findings;
}

registerFindingTranslator(SEMGREP_JSON_FORMAT, parseSemgrepJson);
