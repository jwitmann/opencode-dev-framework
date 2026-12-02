import { createHash } from "node:crypto";
import { fingerprintPath } from "./harness.js";
import type { ResolvedConfig } from "./types.js";

/**
 * Canonical JSON of the review-affecting resolved config for specialist
 * identity. Covers the profile, the review requirement, the coverage
 * scope, and the gate options that change what a re-verification means —
 * a pass earned under one set of duties must never suppress fresh review
 * under another. Deliberately excludes commands and file contents (the
 * scope fingerprints already carry content identity).
 */
export function canonicalReviewConfig(config: ResolvedConfig): string {
  return JSON.stringify({
    profile: config.profile,
    requireReview: config.gate.require_review,
    scope: config.gate.scope,
    lintChanged: config.gate.lint_changed,
    maxBlocks: config.gate.max_blocks,
  });
}

/**
 * Content-aware specialist dispatch identity (plan 33 WP-04). The Pi
 * adapter used to deduplicate completed specialist dispatch by
 * `reason + sorted changed-file names` alone, so same-path edits with
 * changed bytes could incorrectly reuse stale findings. DSH suppressed
 * only pending reviewers, relaunching completed blocks unconditionally.
 *
 * A signature represents at least:
 *
 * - the review-block reason and exact ordered scope;
 * - current changed-file content identity (SHA-256 per file, mirroring
 *   the pass-cache fingerprint — never names or mtimes alone);
 * - the adapter-supplied session/project generation (unknown/degraded
 *   identities must differ on every call so their dedup never hits);
 * - the relevant resolved review configuration (canonical JSON built by
 *   the adapter); and
 * - reviewer brief identity and content, including project overrides
 *   (the adapter hashes the already-loaded brief texts — no extra I/O).
 *
 * The signature is `null` when identity cannot be established safely
 * (any scope file unreadable, with deletions still fingerprinting the
 * deletion itself): callers then dispatch fresh and must neither consult
 * nor record a dedup key. Likewise only a genuinely successful dispatch
 * (all reviewer children delivered parseable findings, no failure or
 * timeout notes) may consume a permanent key — failure, timeout,
 * cancellation, or unparseable output never pins reuse.
 */
export interface SpecialistSignatureInput {
  /** Review-block reason (e.g. `"review"`). */
  reason: string;
  /** Changed-file scope in any order; canonicalized by sorting. */
  changedFiles: string[];
  /** Project root the scope paths resolve against. */
  directory: string;
  /**
   * Adapter-owned session/project generation. Must differ across
   * projects, replaced sessions, and every degraded-identity call.
   */
  generation: string | number;
  /**
   * Canonical JSON of the review-affecting resolved config (profile,
   * review requirement, scope, and related gate options). Opaque here;
   * the adapter owns its schema and must change it when the review
   * contract changes.
   */
  reviewConfig: string;
  /** Loaded reviewer brief texts in kind order (already read by dispatch). */
  briefTexts: string[];
}

/**
 * Compute the content-aware dispatch signature, or `null` when any
 * scope file's content identity is unavailable. Scope fingerprints reuse
 * the pass-cache content encoding (`path:sha256:…`, `path:deleted`);
 * brief texts hash in memory. The returned key is a compact
 * `specialist/v1:<sha256>` over the canonical inputs.
 */
export async function computeSpecialistSignature(
  input: SpecialistSignatureInput,
): Promise<string | null> {
  const scope: string[] = [];
  for (const file of [...new Set(input.changedFiles)].sort()) {
    const fingerprintedFile = await fingerprintPath(input.directory, file);
    if (fingerprintedFile === null) {
      return null;
    }
    scope.push(fingerprintedFile);
  }
  const briefs = input.briefTexts.map((text) =>
    createHash("sha256").update(text, "utf8").digest("hex"),
  );
  const canonical = JSON.stringify({
    reason: input.reason,
    scope,
    generation: String(input.generation),
    reviewConfig: input.reviewConfig,
    briefs,
  });
  return `specialist/v1:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}
