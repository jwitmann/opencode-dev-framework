/**
 * Pi envelope extraction (pure, host-agnostic).
 *
 * Slice 1 owns session identity and the structured-prompt section
 * assembly the constitution flow drives. Shapes are structural (no Pi
 * host imports): the adapter stays dependency-free and core stays
 * host-agnostic.
 */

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
