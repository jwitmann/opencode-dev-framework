import { readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { z } from "zod";
import type { GateReport } from "./gate.js";

export const baselineEntrySchema = z.object({
  signature: z.string().min(1),
  files: z.array(z.string()),
  acceptedAt: z.string().min(1),
  by: z.string().optional(),
  reason: z.string().min(1),
});

export type BaselineEntry = z.infer<typeof baselineEntrySchema>;

export const baselineFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(baselineEntrySchema),
});

export type BaselineFile = z.infer<typeof baselineFileSchema>;

/** Minimal IO surface; defaults to node:fs/promises so tests inject memory. */
export interface BaselineIO {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
}

const defaultIO: BaselineIO = {
  readFile: (path) => fsReadFile(path, "utf8"),
  writeFile: (path, content) => fsWriteFile(path, content, "utf8"),
};

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** Null when absent; throws naming the path on invalid JSON or schema. */
export async function loadBaselineFile(
  absPath: string,
  io: BaselineIO = defaultIO,
): Promise<BaselineFile | null> {
  let raw: string;
  try {
    raw = await io.readFile(absPath);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid baseline file (not JSON): ${absPath}`);
  }
  const result = baselineFileSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Invalid baseline file (schema): ${absPath}`);
  }
  return result.data;
}

/** Sorted-set equality, mirroring the no-progress pair check. */
function sameFiles(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((f, i) => f === sortedB[i]);
}

export function matchBaselinePair(
  entries: BaselineEntry[],
  signature: string,
  files: string[],
): BaselineEntry | undefined {
  return entries.find((entry) => entry.signature === signature && sameFiles(entry.files, files));
}

/** Check identity: only `lint` has per-file `lint:<path>` steps; every
 * other step name (`test`, `typecheck`, `acceptance:<name>`) is already
 * its check identity. */
export function checkIdentity(stepName: string): string {
  return stepName.startsWith("lint:") ? "lint" : stepName;
}

/** Check identities in a baseline signature; non-`gate:` → []. */
export function entryChecks(entry: BaselineEntry): string[] {
  if (!entry.signature.startsWith("gate:")) return [];
  return entry.signature
    .slice("gate:".length)
    .split(",")
    .filter((segment) => segment !== "")
    .map(checkIdentity);
}

/** One way to compute a gate signature — shared by policy and CLI. */
export function gateFailureSignature(failedStepNames: string[]): string {
  return `gate:${[...failedStepNames].sort().join(",")}`;
}

/** Entries whose every check ran green in this report. Checks are
 * identities (`lint`, `test`, ...), not step names: a `lint` check runs
 * as one step per file. Skipped checks or checks failing anywhere prove
 * nothing; partial overlap is not stale. */
export function fullyStaleEntries(entries: BaselineEntry[], report: GateReport): BaselineEntry[] {
  const ran = new Set<string>();
  for (const step of report.steps) {
    if (!step.skipped && step.result !== undefined) ran.add(checkIdentity(step.name));
  }
  const failed = new Set(report.failedSteps.map((step) => checkIdentity(step.name)));
  return entries.filter((entry) => {
    const checks = entryChecks(entry);
    return checks.length > 0 && checks.every((check) => ran.has(check) && !failed.has(check));
  });
}

export function formatAcceptanceNote(entry: BaselineEntry): string {
  const by = entry.by ?? "unknown";
  return (
    `Known failures accepted in baseline (${entry.signature} on ${[...entry.files].sort().join(", ")}` +
    ` — accepted ${entry.acceptedAt} by ${by}: ${entry.reason}). 0 new failures.`
  );
}

/** Shared stale-entry notice (pass path and block path render it identically). */
export function formatStaleNotice(stale: BaselineEntry[]): string {
  return stale
    .map(
      (entry) =>
        `Baseline entry ${entry.signature} on ${[...entry.files].sort().join(", ")}` +
        ` no longer fails — run \`df baseline --prune\`.`,
    )
    .join("\n");
}

function pairKey(entry: Pick<BaselineEntry, "signature" | "files">): string {
  return `${entry.signature}\n${[...entry.files].sort().join("\n")}`;
}

/** Stable identity of a (signature, files) pair. Exported so the CLI
 * counts "new vs kept" with the same key the merge uses — one formula. */
export function baselinePairKey(entry: Pick<BaselineEntry, "signature" | "files">): string {
  return pairKey(entry);
}

/** Union by (signature, files) key; existing entries win on conflict;
 * output sorted for stable diffs. */
export function mergeBaselineEntries(
  existing: BaselineEntry[],
  proposed: BaselineEntry[],
): BaselineEntry[] {
  const merged = new Map<string, BaselineEntry>();
  for (const entry of [...existing, ...proposed]) {
    const key = pairKey(entry);
    if (!merged.has(key)) merged.set(key, entry);
  }
  return [...merged.values()].sort((a, b) =>
    pairKey(a) < pairKey(b) ? -1 : pairKey(a) > pairKey(b) ? 1 : 0,
  );
}

export async function writeBaselineFile(
  absPath: string,
  file: BaselineFile,
  io: BaselineIO = defaultIO,
): Promise<void> {
  await io.writeFile(absPath, `${JSON.stringify(file, null, 2)}\n`);
}
