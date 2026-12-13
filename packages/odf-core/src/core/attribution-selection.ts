/**
 * Pure attribution entry selection primitives (plan 49): scope
 * normalization, segment algebra over scopes, and per-file
 * innermost-wins selection. No host imports — the OpenCode, DSH, and
 * Pi adapters all consume these so selection semantics exist exactly
 * once.
 *
 * Scope grammar (load-validated): literal segments plus `*`/`**`
 * wildcards and single-character `?` within a segment. Character
 * classes and brace expansion are refused at load — the overlap
 * algebra below reasons exactly over literals/`*`/`?`, and a grammar
 * the validator cannot reason over would silently miss overlaps.
 */
import { compileGlobMatchers } from "./command-utils.js";
import type { AttributionConfig } from "./types.js";

/**
 * Canonical scope form for comparison: forward slashes, no empty or
 * `.` segments, no trailing `/**` (a scope already means the
 * directory plus descendants, plan 49 slice 2). Root scopes (".",
 * "/") normalize to undefined — unconditional, like an absent scope.
 * Absolute scopes ("/srv/app", "C:/…") and `..` segments refuse:
 * silently re-rooting them would scope a different tree than written.
 */
const normalizeScopeCache = new Map<string, string | undefined>();

export function normalizeAttributionScope(scope: string | undefined): string | undefined {
  if (scope === undefined) return undefined;
  const cached = normalizeScopeCache.get(scope);
  if (cached !== undefined || normalizeScopeCache.has(scope)) return cached;
  const normalized = normalizeAttributionScopeUncached(scope);
  normalizeScopeCache.set(scope, normalized);
  return normalized;
}

function normalizeAttributionScopeUncached(scope: string): string | undefined {
  const slash = scope.replace(/\\/g, "/");
  const segments = slash.split("/").filter((segment) => segment !== "" && segment !== ".");
  while (segments[segments.length - 1] === "**") segments.pop();
  if (segments.length === 0) return undefined;
  if (slash.startsWith("/") || /^[A-Za-z]:/.test(slash)) {
    throw new Error(
      `gate.attribution scope "${scope}" is absolute — scopes are project-relative directories. ` +
        `Rewrite it relative to the project root.`,
    );
  }
  for (const segment of segments) {
    if (segment === "..") {
      throw new Error(
        `gate.attribution scope "${scope}" contains a ".." segment — scopes stay inside the project. ` +
          `Rewrite it without parent traversal.`,
      );
    }
    if (segment.includes("[") || segment.includes("{")) {
      throw new Error(
        `gate.attribution scope "${scope}" uses unsupported glob syntax in segment "${segment}" — ` +
          `scopes support literals, "*", "**", and "?" per segment. Rewrite the segment literally.`,
      );
    }
  }
  return segments.join("/");
}

export function attributionScopeSegments(scope: string | undefined): string[] {
  return scope === undefined ? [] : scope.split("/").filter((segment) => segment !== "");
}

const segmentMatcherCache = new Map<string, (candidate: string) => boolean>();

/**
 * Single-segment glob match through the shared picomatch matcher
 * (`compileGlobMatchers`) — a segment pattern has no `/`, so matching
 * one segment is segment semantics. Cached by pattern string.
 */
function attributionSegmentMatches(pattern: string, segment: string): boolean {
  let matcher = segmentMatcherCache.get(pattern);
  if (matcher === undefined) {
    matcher = compileGlobMatchers([pattern])[0]?.match;
    if (matcher !== undefined) segmentMatcherCache.set(pattern, matcher);
  }
  return matcher?.(segment) ?? pattern === segment;
}

const hasSegmentGlob = (segment: string): boolean => segment.includes("*") || segment.includes("?");

/**
 * True when every segment `inner` can match also matches `outer`,
 * claimed only where it is exact: identity, a full-segment wildcard
 * (`*`/`**`), or a literal `inner` the shared matcher accepts under
 * `outer`. Pattern-against-pattern inclusion is not claimed —
 * containment is conservative (fail loud at load, never silently
 * pass an overlap).
 */
function attributionSegmentCovers(outer: string, inner: string): boolean {
  if (outer === inner || outer === "*" || outer === "**") return true;
  if (hasSegmentGlob(inner)) return false;
  return attributionSegmentMatches(outer, inner);
}

/**
 * True when two segment patterns can both match some one segment —
 * language-intersection emptiness over literals, `*` (any run), and
 * `?` (any single char), decided by reachability in the product
 * automaton. Exact for the scope grammar above: `a*` and `*b` truly
 * intersect (both match "ab").
 */
function attributionSegmentPatternsIntersect(a: string, b: string): boolean {
  const seen = new Set<string>();
  const stack: Array<readonly [number, number]> = [[0, 0]];
  while (stack.length > 0) {
    const [i, j] = stack.pop() ?? [0, 0];
    const key = `${i},${j}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (i === a.length && j === b.length) return true;
    const ca = a[i];
    const cb = b[j];
    // Epsilon: a star may match the empty run.
    if (ca === "*") stack.push([i + 1, j]);
    if (cb === "*") stack.push([i, j + 1]);
    if (i >= a.length || j >= b.length) continue;
    // Consume one character both patterns can produce.
    if (ca === "*" && cb === "*") continue; // epsilons above cover progress
    if (ca === "*") {
      stack.push([i, j + 1]); // b's char consumed by a's star
    } else if (cb === "*") {
      stack.push([i + 1, j]);
    } else if (ca === "?" || cb === "?" || ca === cb) {
      stack.push([i + 1, j + 1]);
    }
  }
  return false;
}

/**
 * True when scope `outer` contains scope `inner` (directory-prefix
 * containment on normalized segments; the empty scope — unconditional
 * — contains everything). Containment is not an error: the harness
 * fold resolves it at runtime via innermost-wins selection.
 */
export function attributionScopeContains(outer: string[], inner: string[]): boolean {
  // `**` matches zero or more segments: containment holds when the
  // rest of `outer` contains `inner` (zero segments consumed) or when
  // `**` consumes one `inner` segment and still contains the rest.
  // The empty outer (unconditional) contains everything; an exhausted
  // `inner` is contained only by an all-`**` remainder.
  if (outer.length === 0) return true;
  if (inner.length === 0) return outer.every((segment) => segment === "**");
  const [head, ...rest] = outer;
  if (head === "**") {
    if (attributionScopeContains(rest, inner)) return true;
    return attributionScopeContains(outer, inner.slice(1));
  }
  const innerHead = inner[0] ?? "";
  if (!attributionSegmentCovers(head ?? "", innerHead)) return false;
  return attributionScopeContains(rest, inner.slice(1));
}

/**
 * True when two scopes can both match some file (prefix semantics:
 * a scope matches itself and every descendant, so exhaustion of
 * either side still intersects — the longer side's remaining
 * segments name the shared descendant). `**` segments match zero or
 * more segments at their position, so `a/**\/b` intersects
 * `a/x/y/b` (the `**` consumes `x/y`) — decided by memoized search
 * over segment positions, with single-segment compatibility from
 * the exact automaton above.
 */
export function attributionScopesIntersect(left: string[], right: string[]): boolean {
  const seen = new Set<string>();
  const visit = (i: number, j: number): boolean => {
    const key = `${i},${j}`;
    if (seen.has(key)) return false;
    seen.add(key);
    if (i >= left.length || j >= right.length) return true;
    const l = left[i] ?? "";
    const r = right[j] ?? "";
    if (l === "**") return visit(i + 1, j) || visit(i, j + 1);
    if (r === "**") return visit(i, j + 1) || visit(i + 1, j);
    return attributionSegmentPatternsIntersect(l, r) && visit(i + 1, j + 1);
  };
  return visit(0, 0);
}

/**
 * The armed entries — findings enabled with check + producer wired —
 * in declaration order. The single definition every consumer shares
 * (gate steps, harness fold, config meaningfulness): step naming
 * keys off the armed list's count and indices, so the predicate must
 * not diverge between producer and trigger (plan 49 slice 3).
 * Config validation already requires check + producer when findings
 * is true; the undefined guards keep hand-built resolved configs
 * honest.
 */
export function armedAttributionEntries(
  entries: readonly AttributionConfig[] | undefined,
): AttributionConfig[] {
  return (entries ?? []).filter(
    (entry) => entry.findings === true && entry.check !== undefined && entry.producer !== undefined,
  );
}

/** One armed entry's slice of the workspace files (plan 49 slice 2). */
export interface AttributionEntrySelection {
  entry: AttributionConfig;
  /**
   * True when no changed file landed on this scoped entry — a skip
   * claims nothing, never a pass. Unconditional entries never skip.
   */
  skipped: boolean;
  skipReason?: "out-of-scope";
  files: string[];
}

/** Pure scope-selection result over the armed entries (plan 49 slice 2). */
export interface AttributionSelection {
  /** Per armed entry, in declaration order; inert entries never appear. */
  perEntry: AttributionEntrySelection[];
  /** Changed files matching no armed entry's scope — the named gap. */
  unmatched: string[];
  /** Fail-closed verdict input: unmatched files proven by no block. */
  unmatchedFailClosed: boolean;
}

const scopeMatcherCache = new Map<string, Array<(candidate: string) => boolean>>();

/**
 * True when `file` (project-relative, forward slashes) falls under
 * `scope`: the scope itself or a descendant. Compiled through the
 * shared glob matcher as prefix shorthand (`scope` + `scope/**`) —
 * not a second matcher. An absent/root scope matches everything.
 */
export function attributionScopeMatchesFile(scope: string | undefined, file: string): boolean {
  const normalized = normalizeAttributionScope(scope);
  if (normalized === undefined) return true;
  let matchers = scopeMatcherCache.get(normalized);
  if (matchers === undefined) {
    matchers = compileGlobMatchers([normalized, `${normalized}/**`]).map((m) => m.match);
    scopeMatcherCache.set(normalized, matchers);
  }
  return matchers.some((match) => match(file));
}

/**
 * Per-segment specificity: literal > `?`-bearing > partial-`*` >
 * whole-segment `*` > `**`. Compared lexicographically (a missing
 * segment ranks below any present one, so deeper scopes win), the
 * narrower of two glob scopes at equal depth owns the file — a
 * `[depth, literal-count]` rank ties `a/*` with `a/?` and would
 * hand the file to whichever was declared first.
 */
function attributionSegmentSpecificity(segment: string): number {
  if (segment === "**") return 0;
  if (segment === "*") return 1;
  if (!hasSegmentGlob(segment)) return 4;
  return segment.includes("*") ? 2 : 3;
}

function attributionEntrySpecificity(entry: AttributionConfig): number[] {
  return attributionScopeSegments(normalizeAttributionScope(entry.scope)).map(
    attributionSegmentSpecificity,
  );
}

/** True when specificity `a` strictly outranks `b` (segment-wise, deeper wins ties of prefix). */
function attributionOutranks(a: readonly number[], b: readonly number[]): boolean {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index++) {
    const left = a[index] ?? -1;
    const right = b[index] ?? -1;
    if (left !== right) return left > right;
  }
  return false;
}

const normalizeWorkspaceFile = (file: string): string =>
  file
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");

/**
 * Pure selection (plan 49 slice 2): given the normalized entries and
 * the session's changed files, each armed entry receives the files
 * it owns — run-if-intersect (a scoped block with no intersecting
 * files skips, loudly marked, never passes) and innermost-wins (a
 * file under nested scopes belongs to exactly one block per
 * translator, the most specific; equal-rank ties keep the first
 * declared). Files matching no armed scope are
 * reported unattributed and fail closed (the harness fold flips the
 * verdict).
 */
export function selectAttributionEntries(
  entries: readonly AttributionConfig[] | undefined,
  workspaceFiles: readonly string[],
): AttributionSelection {
  const armed = (entries ?? []).filter((entry) => entry.findings === true);
  // Nothing armed = feature off: no selection, no unmatched gap.
  if (armed.length === 0) {
    return { perEntry: [], unmatched: [], unmatchedFailClosed: false };
  }
  const ranks = armed.map(attributionEntrySpecificity);
  const assigned: string[][] = armed.map(() => []);
  const unmatched: string[] = [];
  const seenFiles = new Set<string>();
  for (const rawFile of workspaceFiles) {
    const file = normalizeWorkspaceFile(rawFile);
    if (seenFiles.has(file)) continue;
    seenFiles.add(file);
    const winners = new Map<string, number>();
    armed.forEach((entry, index) => {
      if (!attributionScopeMatchesFile(entry.scope, file)) return;
      const format = entry.format ?? "sarif";
      const current = winners.get(format);
      if (current === undefined) {
        winners.set(format, index);
        return;
      }
      const challenger = ranks[index] ?? [];
      const reigning = ranks[current] ?? [];
      if (attributionOutranks(challenger, reigning)) {
        winners.set(format, index);
      }
    });
    if (winners.size === 0) {
      unmatched.push(file);
      continue;
    }
    for (const index of winners.values()) {
      assigned[index]?.push(file);
    }
  }
  const perEntry: AttributionEntrySelection[] = armed.map((entry, index) => {
    const files = assigned[index] ?? [];
    // Run-if-intersect applies to scoped blocks only: an
    // unconditional entry runs even on an empty workspace (the
    // pre-list single-block behavior, plan 49 §2 parity).
    const unconditional = normalizeAttributionScope(entry.scope) === undefined;
    return files.length === 0 && !unconditional
      ? { entry, skipped: true, skipReason: "out-of-scope", files }
      : { entry, skipped: false, files };
  });
  return { perEntry, unmatched, unmatchedFailClosed: unmatched.length > 0 };
}
