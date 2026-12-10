/**
 * Minimal per-session activity coverage for the foreign-dirty-tree notice.
 * No paths or command strings are retained: only whether the host observed
 * the session from creation and the strongest tool effect seen so far.
 */

export type SessionToolEffect = "neutral" | "mutating" | "unknown";
export type SessionAttribution = "clean" | "uncertain" | "mutated";

export interface SessionActivity {
  coverage: "complete" | "unknown";
  effect: "none" | "mutating" | "unknown";
}

export type SessionActivityMap = Map<string, SessionActivity>;

/** A duplicate/replayed creation event never erases earlier tool evidence. */
export function markSessionCreated(activities: SessionActivityMap, sessionID: string): void {
  if (!activities.has(sessionID)) {
    activities.set(sessionID, { coverage: "complete", effect: "none" });
  }
}

/** Record at live tool-hook entry, before the first await or profile check. */
export function markSessionToolStarted(
  activities: SessionActivityMap,
  sessionID: string,
  effect: SessionToolEffect,
): void {
  const activity = activities.get(sessionID) ?? { coverage: "unknown", effect: "none" };
  if (effect === "mutating") {
    activity.effect = "mutating";
  } else if (effect === "unknown" && activity.effect === "none") {
    activity.effect = "unknown";
  }
  activities.set(sessionID, activity);
}

/** Absence or incomplete coverage is never affirmative evidence of no edits. */
export function attributionForSession(
  activities: SessionActivityMap,
  sessionID: string,
): SessionAttribution {
  const activity = activities.get(sessionID);
  if (activity === undefined || activity.coverage === "unknown") return "uncertain";
  if (activity.effect === "mutating") return "mutated";
  if (activity.effect === "unknown") return "uncertain";
  return "clean";
}

export function clearSessionActivity(activities: SessionActivityMap, sessionID: string): void {
  activities.delete(sessionID);
}
