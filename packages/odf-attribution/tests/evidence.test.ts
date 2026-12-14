import { describe, expect, it } from "vitest";
import { evidenceMessage, pointerMessage } from "../src/scanners/evidence";

/**
 * Shared evidence policy (plan 50 review follow-up): the pointer message
 * is one definition, so both producers render the same row and a future
 * translator joins the contract instead of inventing a third spelling.
 * The producer suites pin that each sanitized key renders this exact
 * pointer (`translators.test.ts`, `entries.test.ts`); this suite pins the
 * definition those literals come from.
 */

const TARGET = { path: "app.py", line: 5, ruleId: "no-eval" };
const SECRET_CANARY = "CANARYSECRET7f3a9-do-not-render";

describe("evidence policy", () => {
  it("renders the producer message verbatim in full mode", () => {
    expect(evidenceMessage("full", "eval() is banned here", TARGET)).toBe("eval() is banned here");
  });

  it("renders the pointer in none mode and drops the given message", () => {
    const message = evidenceMessage("none", SECRET_CANARY, TARGET);
    expect(message).toBe("[redacted: see app.py:5 (no-eval)]");
    expect(message).not.toContain(SECRET_CANARY);
  });

  it("points at identity fields only", () => {
    expect(pointerMessage("src/x.ts", 12, "TS2304")).toBe("[redacted: see src/x.ts:12 (TS2304)]");
  });
});
