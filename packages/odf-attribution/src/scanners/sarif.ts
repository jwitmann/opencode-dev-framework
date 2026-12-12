/**
 * SARIF interchange translator (reference producer: `semgrep --sarif`).
 * Companion-provided (plan 42): the core registry ships empty, and this
 * module registers the `sarif` format on import. Imports from core only
 * — core never imports from here (per-package `seams` tests enforce the
 * direction).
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

/** Producer `format` value this module handles (companion registration contract). */
import { SARIF_FORMAT } from "./formats.js";

export { SARIF_FORMAT };

/** SARIF interchange translator (reference producer: `semgrep --sarif`).
 * Multi-location results keep the first location only (documented
 * policy: per-finding attribution needs one region; extra locations
 * stay in the scanner output the block quotes). */
export function parseSarif(stdout: string): Finding[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new AttributionError("Producer stdout is not JSON");
  }
  const root = asRecord(parsed);
  const runs = root !== undefined && Array.isArray(root.runs) ? root.runs : undefined;
  if (runs === undefined) throw new AttributionError("SARIF has no runs");
  const findings: Finding[] = [];
  for (const run of runs) {
    // Rule documentation lives per run (`run.tool.driver.rules`,
    // keyed by descriptor id): a descriptor from another run must
    // never leak onto this run's findings.
    const helpByRuleId = new Map<string, string>();
    const rules = asRecord(asRecord(asRecord(run)?.tool)?.driver)?.rules;
    if (Array.isArray(rules)) {
      for (const rule of rules) {
        const descriptor = asRecord(rule);
        const id = descriptor?.id;
        const helpUri = descriptor?.helpUri;
        if (typeof id === "string" && typeof helpUri === "string" && helpUri.trim() !== "") {
          helpByRuleId.set(id, helpUri.trim());
        }
      }
    }
    const results = asRecord(run)?.results;
    if (!Array.isArray(results)) continue;
    for (const item of results) {
      const entry = asRecord(item);
      // SARIF retains suppressed results (unlike --json, which drops
      // them): semgrep marks nosemgrep'd findings with
      // `suppressions: [{ kind: "inSource" }]`. The pipeline must not
      // attribute findings the source explicitly suppressed — any
      // non-empty suppressions list (inSource or external) means
      // "do not report".
      const suppressions = entry?.suppressions;
      if (Array.isArray(suppressions) && suppressions.length > 0) continue;
      const locations = entry?.locations;
      const physical = Array.isArray(locations)
        ? asRecord(locations[0])?.physicalLocation
        : undefined;
      const location = asRecord(asRecord(physical)?.artifactLocation);
      const region = asRecord(asRecord(physical)?.region);
      const uri = location?.uri;
      const startLine = region?.startLine;
      const endLine = region?.endLine ?? startLine;
      const startColumn = region?.startColumn;
      const endColumn = region?.endColumn;
      const snippetText = asRecord(region?.snippet)?.text;
      const ruleId = entry?.ruleId;
      const message = asRecord(entry?.message)?.text;
      if (
        typeof uri !== "string" ||
        typeof startLine !== "number" ||
        typeof endLine !== "number" ||
        typeof ruleId !== "string" ||
        typeof message !== "string"
      ) {
        throw new AttributionError("SARIF result missing ruleId, location, region, or message");
      }
      assertLineRange(startLine, endLine);
      const ruleUrl = helpByRuleId.get(ruleId);
      findings.push({
        path: normalizeFindingPath(uri),
        startLine,
        endLine,
        ...normalizeColumns(startColumn, endColumn, startLine, endLine),
        ...(typeof snippetText === "string" && snippetText.trim() !== ""
          ? { snippet: snippetText.trim() }
          : {}),
        ...(ruleUrl !== undefined ? { ruleUrl } : {}),
        ruleId,
        message,
      });
    }
  }
  // Translators return what they parse (possibly empty) — the core
  // owns the empty error (EmptyFindingsError) so liveness-proving
  // callers can pass a clean tree while the gate still blocks.
  return findings;
}

registerFindingTranslator(SARIF_FORMAT, parseSarif);
