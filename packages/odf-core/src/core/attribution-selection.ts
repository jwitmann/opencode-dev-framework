/**
 * Pure attribution entry selection primitives (plan 49): scope
 * normalization, segment algebra over scopes, and the interim
 * first-armed-entry seam. No host imports — the OpenCode, DSH, and Pi
 * adapters all consume these so selection semantics exist exactly once.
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
export function normalizeAttributionScope(scope: string | undefined): string | undefined {
  if (scope === undefined) return undefined;
  const slash = scope.replace(/\\/g, "/");
  const segments = slash.split("/").filter((segment) => segment !== "" && segment !== ".");
  while (segments[segments.length - 1] === "**") segments.pop();
  if (segments.length === 0) return undefined;
  const first = segments[0] ?? "";
  if (slash.startsWith("/") || /^[A-Za-z]:$/.test(first)) {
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
 * — contains everything). Containment is not an error: innermost-wins
 * will resolve it at runtime (plan 49 slices 2–3); until then the
 * first armed entry drives the fold.
 */
export function attributionScopeContains(outer: string[], inner: string[]): boolean {
  if (outer.length > inner.length) return false;
  return outer.every((segment, index) => attributionSegmentCovers(segment, inner[index] ?? ""));
}

/** True when two scopes can both match some file (prefix semantics). */
export function attributionScopesIntersect(left: string[], right: string[]): boolean {
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index++) {
    if (!attributionSegmentPatternsIntersect(left[index] ?? "", right[index] ?? "")) {
      return false;
    }
  }
  return true;
}

/**
 * Interim selection seam (plan 49): until the slice-3 per-entry loop
 * lands, the first armed entry (findings enabled) is the one that
 * runs; gate and harness read through here so slice 3 replaces one
 * seam. Slice 2 generalizes this to per-file innermost-wins selection.
 */
export function firstArmedAttributionEntry(
  entries: readonly AttributionConfig[] | undefined,
): AttributionConfig | undefined {
  return entries?.find((entry) => entry.findings === true);
}
