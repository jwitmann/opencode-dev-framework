import { basename, isAbsolute, join, posix, relative, sep } from "node:path";
import picomatch from "picomatch";
import type { CommandMap } from "./types.js";

export interface NormalizedCommandMap {
  default?: string;
  byExtension: Record<string, string>;
}

/**
 * Normalize a command map: a plain string becomes the default command; a record
 * may contain a `default` key plus per-extension overrides.
 */
export function normalizeCommandMap(map: CommandMap | undefined): NormalizedCommandMap {
  if (map === undefined) {
    return { byExtension: {} };
  }
  if (typeof map === "string") {
    return { default: map, byExtension: {} };
  }
  const { default: defaultCommand, ...byExtension } = map;
  return defaultCommand === undefined ? { byExtension } : { default: defaultCommand, byExtension };
}

/**
 * Resolve a tracked file path against the project directory. Absolute paths
 * pass through; relative paths join onto `cwd`. Without `cwd` the relative
 * path passes through untouched (resolves against the process cwd) — both
 * production callers always set it.
 */
export function toAbsolutePath(filePath: string, cwd?: string): string {
  if (isAbsolute(filePath)) return filePath;
  return cwd !== undefined ? join(cwd, filePath) : filePath;
}

/**
 * Normalize a file path for project-relative matching: absolute paths
 * resolve against `directory`, separators become `/`, and `.`/`..`/duplicate
 * segments collapse so `././a.ts` and `sub/../a.ts` match as `a.ts`.
 * Trailing slashes survive (untracked directory entries keep their slash
 * for prefix matching).
 */
export function normalizeProjectPath(filePath: string, directory?: string): string {
  let candidate = filePath;
  if (directory !== undefined && isAbsolute(candidate)) {
    candidate = relative(directory, candidate);
  }
  candidate = candidate.replace(/\\/g, "/");
  if (candidate === "") return "";
  const normalized = posix.normalize(candidate);
  return normalized === "." && candidate !== "." ? "" : normalized;
}

/** Whether `candidate` names `base` or a path inside it (lexical containment). */
export function isPathWithin(candidate: string, base: string): boolean {
  const inside = relative(base, candidate);
  return (
    inside === "" || (!inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside))
  );
}

/** Split a command string into argv tokens, honoring simple quotes. */
export function splitCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (const ch of command) {
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current !== "") {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current !== "") {
    tokens.push(current);
  }
  return tokens;
}

export interface GlobMatcher {
  pattern: string;
  match: (candidate: string) => boolean;
}

/**
 * Cache keyed by pattern-array identity, so callers must never mutate a
 * compiled array in place. The one exception is the session-ignore hotlist
 * (`HookState.sessionIgnores`), which `/df-ignore` appends to and removes
 * from live: after such a mutation the caller must invoke
 * `invalidateGlobMatchers` on that array, or the gate keeps matching the
 * stale compilation (too much or too little ignored).
 */
const globMatcherCache = new WeakMap<readonly string[], GlobMatcher[]>();

/**
 * Compile glob patterns to picomatch matchers, cached by pattern-array
 * identity. Compilation is the expensive part; the per-tool-call hot path
 * pays matching only. A re-resolved config carries new arrays and naturally
 * recompiles once. Shared by protected-path and exclude matching so the
 * cache scheme exists exactly once.
 */
export function compileGlobMatchers(patterns: readonly string[]): GlobMatcher[] {
  const cached = globMatcherCache.get(patterns);
  if (cached !== undefined) {
    return cached;
  }
  const compiled = patterns.map((pattern) => ({
    pattern,
    match: picomatch(pattern, { dot: true }),
  }));
  globMatcherCache.set(patterns, compiled);
  return compiled;
}

/**
 * Match a file path against glob patterns with protected-path semantics:
 * resolve against the project directory, then match the path, and for
 * slash-less patterns also match the basename at any depth. Returns the
 * matching pattern, or undefined. Matchers compile through the shared cache.
 */
export function matchGlobPatterns(
  patterns: readonly string[],
  filePath: string,
  directory?: string,
): string | undefined {
  const candidate = normalizeProjectPath(filePath, directory);
  const name = basename(candidate);
  for (const { pattern, match } of compileGlobMatchers(patterns)) {
    if (match(candidate)) {
      return pattern;
    }
    if (!pattern.includes("/") && match(name)) {
      return pattern;
    }
  }
  return undefined;
}

/**
 * Drop the cached compilation for a mutated pattern array. Call once after
 * an in-place add/remove that actually changed the array contents; no-op
 * mutations need not invalidate. The next `compileGlobMatchers` call for
 * the same array recompiles from the current contents.
 */
export function invalidateGlobMatchers(patterns: readonly string[]): void {
  globMatcherCache.delete(patterns);
}
