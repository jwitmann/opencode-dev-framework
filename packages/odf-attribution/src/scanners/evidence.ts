/**
 * Evidence policy for the translators that ship a `*-sanitized` sibling
 * (SARIF and semgrep-json today; a new producer carrying evidence joins
 * them): one definition of the withholding mode and one definition of the
 * pointer message the rows render in its place. Scanner modules import
 * from here, so two producers cannot drift into two different pointers —
 * `[redacted: …]` is a user-visible contract, not a per-module spelling.
 * Side-effect free: no translator registration, like `formats.ts`.
 */

/**
 * How much producer evidence a translator carries into its findings.
 * `full` is the default keys' behavior; `none` is the `*-sanitized`
 * siblings'. A third mode belongs here as a member, never as a second
 * boolean.
 */
export type EvidenceMode = "full" | "none";

/**
 * The action-preserving stand-in for withheld evidence: identity fields
 * only (`path:line` and the rule id). The agent opens the location
 * locally, so the pointer stays useful while the matched text stays out
 * of findings rows, notices, and transcripts.
 */
export function pointerMessage(path: string, line: number, ruleId: string): string {
  return `[redacted: see ${path}:${line} (${ruleId})]`;
}

/**
 * A finding's message for `mode`: the producer's text verbatim in `full`,
 * the pointer in `none`. Callers validate `message` before calling —
 * deferring the read must never defer the strictness, so a sanitized
 * variant fails on exactly the same producer output as its default key.
 */
export function evidenceMessage(
  mode: EvidenceMode,
  message: string,
  target: { path: string; line: number; ruleId: string },
): string {
  return mode === "none" ? pointerMessage(target.path, target.line, target.ruleId) : message;
}
