/**
 * Runtime status snapshot: the cross-process bridge between the server
 * plugin (which owns hook registration and gate dispatch state) and the
 * TUI plugin (which can only read the project directory).
 *
 * Written best-effort by the server after hook registration and on every
 * continuation dispatch; read by the TUI `/df-runtime` command. Never
 * throws: a missing, corrupt, or stale snapshot renders as
 * "not reported yet".
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { FRAMEWORK_DIR, RUNTIME_STATUS_FILE, RUNTIME_STATUS_RELS } from "./paths.js";

export { RUNTIME_STATUS_FILE };

/** Snapshot location, relative to the project directory. */
export const RUNTIME_STATUS_DIR = FRAMEWORK_DIR;

/** Which session hook the core accepted, or neither (OpenCode uses `experimental.idle`/`idle`, DSH uses `agent/turn-stopping`, Pi uses `agent_before_settle`). */
export type IdleHookVia = "experimental.idle" | "idle" | "none" | "turn-stopping" | "settlement";

/** Dispatch history this session: hook-fired, net-fired, or neither yet. */
export type ContinuationState = "idle" | "fallback" | "armed";

/** Template drift state for the TUI `/df-runtime` command: up to date,
 * drifted (run `/df-update`), or nothing installed (run `/df-init`). */
export interface TemplateState {
  state: "current" | "drifted" | "empty";
  /** Shipped files matching the deployed set. */
  current: number;
  /** Total shipped files. */
  total: number;
  /** Deployed files differing from shipped (refresh candidates). */
  refresh: number;
  /** Shipped files absent (add candidates). */
  add: number;
}

export interface RuntimeStatus {
  frameworkVersion: string;
  idleHookVia: IdleHookVia;
  continuation: ContinuationState;
  /** Absent on snapshots written before template reporting existed. */
  templates?: TemplateState;
  updatedAt: string;
}

export function snapshotPath(directory: string): string {
  return join(directory, RUNTIME_STATUS_DIR, RUNTIME_STATUS_FILE);
}

/** Resolve the plugin version from the installed package.json. Works from
 * both `dist/` (production) and `src/` (vitest) layouts; "unknown" when
 * neither candidate parses. */
async function resolveFrameworkVersion(): Promise<string> {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "..", "package.json"), join(here, "..", "..", "package.json")];
  for (const candidate of candidates) {
    try {
      const pkg = JSON.parse(await readFile(candidate, "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (pkg.name === "opencode-dev-framework" && typeof pkg.version === "string") {
        return pkg.version;
      }
    } catch {
      // try the next candidate
    }
  }
  return "unknown";
}

export async function writeRuntimeStatus(
  directory: string,
  partial: { idleHookVia: IdleHookVia; continuation: ContinuationState; templates?: TemplateState },
): Promise<void> {
  try {
    const status: RuntimeStatus = {
      frameworkVersion: await resolveFrameworkVersion(),
      ...partial,
      updatedAt: new Date().toISOString(),
    };
    await mkdir(join(directory, RUNTIME_STATUS_DIR), { recursive: true });
    await writeFile(snapshotPath(directory), `${JSON.stringify(status, null, 2)}\n`, "utf8");
  } catch {
    // Best-effort only: runtime reporting must never break the gate.
  }
}

function isIdleHookVia(value: unknown): value is IdleHookVia {
  return (
    value === "experimental.idle" ||
    value === "idle" ||
    value === "none" ||
    value === "turn-stopping" ||
    value === "settlement"
  );
}

function isContinuationState(value: unknown): value is ContinuationState {
  return value === "idle" || value === "fallback" || value === "armed";
}

function isTemplateState(value: unknown): value is TemplateState {
  if (typeof value !== "object" || value === null) return false;
  const t = value as Record<string, unknown>;
  return (
    (t.state === "current" || t.state === "drifted" || t.state === "empty") &&
    typeof t.current === "number" &&
    typeof t.total === "number" &&
    typeof t.refresh === "number" &&
    typeof t.add === "number"
  );
}

export async function readRuntimeStatus(directory: string): Promise<RuntimeStatus | null> {
  // New home first, previous home as fallback; writers use the new home
  // only, so old snapshots fade with the next stamp.
  const candidates = RUNTIME_STATUS_RELS.map((rel) => join(directory, rel));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(await readFile(candidate, "utf8")) as Partial<RuntimeStatus>;
      if (typeof parsed.frameworkVersion !== "string" || typeof parsed.updatedAt !== "string") {
        // Valid JSON, wrong shape: fall through to the legacy home
        // rather than letting an invalid new snapshot shadow valid data.
        continue;
      }
      return {
        frameworkVersion: parsed.frameworkVersion,
        idleHookVia: isIdleHookVia(parsed.idleHookVia) ? parsed.idleHookVia : "none",
        continuation: isContinuationState(parsed.continuation) ? parsed.continuation : "armed",
        ...(isTemplateState(parsed.templates) ? { templates: parsed.templates } : {}),
        updatedAt: parsed.updatedAt,
      };
    } catch {
      // try the next (legacy) location
    }
  }
  return null;
}
