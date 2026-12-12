/**
 * tsc scanner specifics: `tsc --pretty false` diagnostics normalized to
 * the core `Finding` shape. Imports from core only — core never imports
 * from here (per-package `seams` tests enforce the direction).
 */

import {
  AttributionError,
  assertColumnRange,
  assertLineRange,
  type Finding,
  normalizeFindingPath,
  registerFindingTranslator,
} from "opencode-dev-framework/dist/core/attribution.js";

/** Producer `format` value this module handles. */
import { TSC_FORMAT } from "./formats.js";

export { TSC_FORMAT };

/**
 * Single diagnostic line: `path(line,col): error TS####: message`.
 * Greedy path (drive-letter colons survive); line and column are the
 * 1-based pair tsc reports with `--pretty false`.
 */
const DIAGNOSTIC_PATTERN = /^(.*)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s+(.*)$/;

/** File-less global errors (`error TS5112: ...`) carry no location. */
const GLOBAL_PATTERN = /^error\s+(TS\d+):\s+(.*)$/;

/**
 * Pretty code-frame gutters (`> 1 | ...`, `| ...`) — never `--pretty
 * false` output. Matched on the raw line: elaboration prose may contain
 * pipes mid-line (`Type 'A | B' ...`), but only frames put one in gutter
 * position.
 */
const CODE_FRAME_PATTERN = /^\s*(>\s*\d+\s*)?\|/;

/**
 * Translate `tsc --pretty false --noEmit` output to core findings.
 * Strict: blank lines are skipped, file-less global errors are skipped
 * (valid producer output with nothing attributable — the gate still
 * blocks on the failed check's original merits), indented elaboration /
 * related-info prose attaches to the current diagnostic (rendered with
 * the row), and any other non-matching line throws (fail-closed —
 * guessing at compiler output is the treadmill). A reported column
 * anchors `startColumn` with no end column (the eslint anchor pattern —
 * `normalizeColumns` rejects half spans); blame and dedup stay
 * line-granular per the core contract.
 */
export function parseTsc(stdout: string): Finding[] {
  const findings: Finding[] = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    if (GLOBAL_PATTERN.test(line)) continue;
    const match = DIAGNOSTIC_PATTERN.exec(line);
    if (match !== null) {
      const [, path, lineText, columnText, ruleId, message] = match;
      if (path === "") {
        throw new AttributionError(`Unparseable tsc diagnostic: ${line}`);
      }
      const startLine = Number(lineText);
      const startColumn = Number(columnText);
      assertLineRange(startLine, startLine);
      assertColumnRange(startColumn, undefined, startLine, startLine);
      findings.push({
        path: normalizeFindingPath(path),
        startLine,
        endLine: startLine,
        startColumn,
        ruleId,
        message,
      });
      continue;
    }
    if (findings.length > 0 && /^\s/.test(raw) && !CODE_FRAME_PATTERN.test(raw)) {
      findings[findings.length - 1].message += `\n${line}`;
      continue;
    }
    throw new AttributionError(`Unparseable tsc diagnostic: ${line}`);
  }
  // Translators return what they parse (possibly empty) — the core
  // owns the empty error (EmptyFindingsError) so liveness-proving
  // callers can pass a clean tree while the gate still blocks.
  return findings;
}

registerFindingTranslator(TSC_FORMAT, parseTsc);
