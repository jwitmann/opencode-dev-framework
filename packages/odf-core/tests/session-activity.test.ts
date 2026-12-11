import { describe, expect, it } from "vitest";
import {
  attributionForSession,
  clearSessionActivity,
  markSessionCreated,
  markSessionToolStarted,
  type SessionActivityMap,
} from "../src/core/session-activity";

describe("session activity attribution", () => {
  it("requires live session-start coverage before neutral activity can be clean", () => {
    const activities: SessionActivityMap = new Map();
    expect(attributionForSession(activities, "s1")).toBe("uncertain");

    markSessionToolStarted(activities, "s1", "neutral");
    expect(attributionForSession(activities, "s1")).toBe("uncertain");

    markSessionCreated(activities, "s2");
    markSessionToolStarted(activities, "s2", "neutral");
    expect(attributionForSession(activities, "s2")).toBe("clean");
  });

  it("keeps direct edits and uncertain execution surfaces on the full gate", () => {
    const activities: SessionActivityMap = new Map();
    markSessionCreated(activities, "edit");
    markSessionCreated(activities, "shell");
    markSessionToolStarted(activities, "edit", "mutating");
    markSessionToolStarted(activities, "shell", "unknown");

    expect(attributionForSession(activities, "edit")).toBe("mutated");
    expect(attributionForSession(activities, "shell")).toBe("uncertain");
  });

  it("does not let a later creation event erase earlier activity", () => {
    const activities: SessionActivityMap = new Map();
    markSessionCreated(activities, "s1");
    markSessionToolStarted(activities, "s1", "mutating");
    markSessionCreated(activities, "s1");
    expect(attributionForSession(activities, "s1")).toBe("mutated");
  });

  it("clears state with the session lifecycle", () => {
    const activities: SessionActivityMap = new Map();
    markSessionCreated(activities, "s1");
    clearSessionActivity(activities, "s1");
    expect(activities.has("s1")).toBe(false);
    expect(attributionForSession(activities, "s1")).toBe("uncertain");
  });
});
