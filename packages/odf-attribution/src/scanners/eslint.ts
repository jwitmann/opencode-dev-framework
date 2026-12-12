/**
 * ESLint scanner specifics (plan 43, 52.1): the `--format json`
 * shape normalized to the core `Finding` shape — the interchange
 * proof that any producer speaking file/line/columns can ride the
 * attribution ports. Imports from core only — core never imports
 * from here (per-package `seams` tests enforce the direction).
 */

import {
  AttributionError,
  asRecord,
  assertColumnRange,
  assertLineRange,
  type Finding,
  normalizeFindingPath,
  registerFindingTranslator,
} from "opencode-dev-framework/dist/core/attribution.js";

/** Producer `format` value this module handles. */
import { ESLINT_JSON_FORMAT } from "./formats.js";

export { ESLINT_JSON_FORMAT };

/**
 * Translate `eslint --format json` output to core findings. Strict:
 * any file entry missing filePath/messages, or any message missing
 * ruleId, message, line, or column, throws (fail-closed — guessing
 * at scanner output is the treadmill). A missing end line defaults
 * to the reported line (mirrors the line-closure blame needs); the
 * end column stays absent unless the rule reports one (render-only,
 * no closure needed). Fatal parse errors carry `ruleId: null` —
 * they fail closed here, and the gate judges on its original
 * merits.
 */
export function parseEslintJson(stdout: string): Finding[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new AttributionError("Producer stdout is not JSON");
  }
  if (!Array.isArray(parsed)) throw new AttributionError("ESLint JSON is not an array");
  const findings: Finding[] = [];
  for (const file of parsed) {
    const entry = asRecord(file);
    const filePath = entry?.filePath;
    const messages = entry?.messages;
    if (typeof filePath !== "string" || !Array.isArray(messages)) {
      throw new AttributionError("ESLint result missing filePath or messages");
    }
    for (const item of messages) {
      const message = asRecord(item);
      const ruleId = message?.ruleId;
      const text = message?.message;
      const line = message?.line;
      const column = message?.column;
      const endLine = message?.endLine ?? line;
      const endColumn = message?.endColumn;
      if (
        typeof ruleId !== "string" ||
        typeof text !== "string" ||
        typeof line !== "number" ||
        typeof column !== "number" ||
        typeof endLine !== "number"
      ) {
        throw new AttributionError("ESLint message missing ruleId, message, or line/column span");
      }
      assertLineRange(line, endLine);
      // No normalizeColumns here: ESLint always reports `column`, only
      // `endColumn` is optional, so the both-or-neither pair check
      // doesn't fit — pair-completeness is per producer schema.
      if (endColumn !== undefined && typeof endColumn !== "number") {
        throw new AttributionError("ESLint message has a malformed column span");
      }
      assertColumnRange(column, endColumn, line, endLine);
      findings.push({
        path: normalizeFindingPath(filePath),
        startLine: line,
        endLine,
        startColumn: column,
        ...(endColumn === undefined ? {} : { endColumn }),
        ruleId,
        message: text,
      });
    }
  }
  // Translators return what they parse (possibly empty) — the core
  // owns the empty error (EmptyFindingsError) so liveness-proving
  // callers can pass a clean tree while the gate still blocks.
  return findings;
}

registerFindingTranslator(ESLINT_JSON_FORMAT, parseEslintJson);
