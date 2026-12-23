/**
 * Pi envelope extraction (pure, host-agnostic).
 *
 * Pi tool names and arg shapes differ from OpenCode's (`path` for
 * read/write, `edits` for edit, `command` for bash), so this
 * module normalizes a Pi tool call into the plain strings core guards
 * consume. Verdicts and reason text always come from core — never built
 * here. Shapes are structural (no Pi host imports): the adapter stays
 * dependency-free and core stays host-agnostic.
 */

import { extractCommand, extractFilePath, extractRedirectTargets } from "../../core/protect.js";

/** Minimal Pi-context face carrying session identity. */
export interface PiSessionHandle {
  readonly sessionManager?: {
    getSessionId?: () => string;
  };
}

/**
 * Best-effort session identity for per-session adapter state. Named for
 * its source (`sessionManager.getSessionId()`), unlike DSH's `sessionOf`
 * over header/turn fallbacks. Never throws: an unreadable manager reads
 * as `"unknown"`, and callers must treat it as a degraded key (never as
 * evidence of sameness).
 */
export function sessionIdOf(ctx: PiSessionHandle | undefined): string {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id !== "" ? id : "unknown";
  } catch {
    return "unknown";
  }
}

/** Stable ODF section names for `systemPromptOptions.sections`. */
export const PI_CONSTITUTION_SECTION = "odf-constitution";
export const PI_ROSTER_SECTION = "odf-duty-roster";
export const PI_DRIFT_SECTION = "odf-startup-drift";

/**
 * Assemble the ODF prompt sections from live content. Only non-null
 * inputs produce sections, so `off` (null constitution) and quiet
 * configurations write nothing.
 */
export function buildPiSections(input: {
  constitution: string | null;
  roster: string | null;
  driftLine: string | null;
}): Record<string, string> {
  const sections: Record<string, string> = {};
  if (input.constitution !== null) {
    sections[PI_CONSTITUTION_SECTION] = input.constitution;
  }
  if (input.roster !== null) {
    sections[PI_ROSTER_SECTION] = input.roster;
  }
  if (input.driftLine !== null) {
    sections[PI_DRIFT_SECTION] = input.driftLine;
  }
  return sections;
}

/**
 * File paths a Pi tool call intends to mutate.
 *
 * - `write`/`edit`: `input.path` (Pi uses `path`, not snake_case).
 * - `bash`: `[]` here; write targets come from
 *   `extractRedirectTargets` on the command string (core), wired by the
 *   adapter's `tool_call` union.
 * - Unknown/custom/malformed input: safe no-match (`[]`), never a
 *   property-access crash — callers treat absence as nothing to guard.
 */
export function extractPiPaths(toolName: string, input: unknown): string[] {
  if (toolName !== "write" && toolName !== "edit") {
    return [];
  }
  const filePath = extractFilePath(input);
  return filePath === undefined ? [] : [filePath];
}

/** Shell command string for the `bash` tool, if present. */
export function extractPiCommand(toolName: string, input: unknown): string | undefined {
  if (toolName !== "bash") {
    return undefined;
  }
  return extractCommand(input);
}

/**
 * Write targets of a shell-tool command: redirect targets via the
 * shared core parser. Pure — verdicts stay in the adapter's guard tiers.
 */
export function extractPiShellTargets(command: string): string[] {
  return extractRedirectTargets(command);
}

/**
 * Assistant text of the last assistant message in one JSON-mode stdout.
 */
export function extractPiAssistantText(stdout: string): string | null {
  // Backward scan (plan 33 WP-15): large outputs parse only the tail —
  // the verdict is the last qualifying assistant `message_end`, and raw
  // stdout is never truncated before it is found. Trailing non-JSON
  // lines, non-assistant events, and empty-text messages are skipped, so
  // the result matches the old collect-all-and-take-last exactly.
  const lines = stdout.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] as string;
    if (line.trim() === "") {
      continue;
    }
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof event !== "object" || event === null) {
      continue;
    }
    const { type, message } = event as { type?: unknown; message?: unknown };
    if (type !== "message_end" || typeof message !== "object" || message === null) {
      continue;
    }
    const { role, content } = message as { role?: unknown; content?: unknown };
    if (role !== "assistant" || !Array.isArray(content)) {
      continue;
    }
    const text = content
      .filter(
        (part): part is { type: string; text: string } =>
          typeof part === "object" &&
          part !== null &&
          (part as { type?: unknown }).type === "text" &&
          typeof (part as { text?: unknown }).text === "string",
      )
      .map((part) => part.text)
      .join("");
    if (text.trim() !== "") {
      return text;
    }
  }
  return null;
}

/**
 * Pi's only in-process parentage signal: a tool call made by another
 * tool carries `parentToolCallId` (`<calling id>/<n>`). Named `has*`
 * (not `isChild*` like DSH's `isChildAgent`) because it reports the
 * presence of a parent id, not child status — out-of-process Pi
 * subagents share no session with the parent, so dispatched reviewers
 * carry an explicit role instead (session id, opt-in env flag); this
 * nested-call signal remains the parent evidence the review-artifact
 * guard acts on.
 */
export function hasParentToolCall(event: { parentToolCallId?: unknown }): boolean {
  return typeof event.parentToolCallId === "string" && event.parentToolCallId !== "";
}

/**
 * Whether this process is a dispatched specialist child. Pi session
 * headers carry `parentSession`, but ordinary forks retain it too, so a
 * header read cannot tell a reviewer child from a user fork — and a
 * forked user session must keep its gate. The primary signal is the
 * dispatched session id (`isPiChildSession`); this env flag remains as
 * a manual/debug override (e.g. running a child role by hand) since the
 * `ctx.exec` transport has no env channel for the dispatcher to set it.
 * Absence of both means top-level: the gate runs. Pure except for the
 * env read, which tests control directly.
 */
export function isPiChildProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ODF_PI_CHILD === "1";
}

/** Session-id stem the dispatcher gives reviewer children. */
export const PI_CHILD_SESSION_PREFIX = "odf-reviewer-";

/**
 * Optional marker file for manual/legacy session-dir children (read as
 * a role fallback only when a non-empty session dir is present).
 * Dispatched reviewers run `--no-session` with no session dir and carry
 * their role in the session-id prefix instead.
 */
export const PI_CHILD_MARKER_FILE = "odf-reviewer-child.json";

/**
 * Whether a session id names a dispatched reviewer child (primary role
 * channel next to `isPiChildProcess`). The dispatcher spawns children
 * with `--no-session --session-id odf-reviewer-<kind>-…`, so the child
 * reads its own session id — no environment passing or marker file
 * required (the `ctx.exec` transport has no env channel).
 */
export function isPiChildSession(sessionId: string): boolean {
  return sessionId.startsWith(PI_CHILD_SESSION_PREFIX);
}
