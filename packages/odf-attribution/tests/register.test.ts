import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  getInitFlow,
  translateProducerOutput,
} from "opencode-dev-framework/dist/core/attribution.js";
import { describe, expect, it } from "vitest";

/**
 * Plan 48 slice 2 fail-before: the companion entry splits into a
 * host-free `src/register.ts` (all side-effect registrations:
 * translators + moved flows) with `src/index.ts` as the thin OpenCode
 * wrapper. Importing the registration module registers every
 * translator and every init flow through the core registries, and the
 * module itself pulls in no host SDK.
 */

const SEMGREP_JSON = JSON.stringify({
  results: [
    {
      check_id: "no-eval",
      path: "app.py",
      start: { line: 5, col: 12 },
      end: { line: 5, col: 19 },
      extra: { message: "eval() is banned here", severity: "ERROR" },
    },
  ],
});

const ESLINT_JSON = JSON.stringify([
  {
    filePath: "/repo/app.js",
    messages: [
      {
        ruleId: "no-eval",
        severity: 2,
        message: "eval can be harmful.",
        line: 5,
        column: 12,
        endLine: 5,
        endColumn: 19,
      },
    ],
    errorCount: 1,
    warningCount: 0,
  },
]);

const TSC_ERRORS = "broken.ts(1,7): error TS2322: Type 'string' is not assignable.";

const REAL_SARIF = readFileSync(join(__dirname, "fixtures", "real.sarif"), "utf8");

describe("companion register entry (plan 48 slice 2)", () => {
  it("registers all three init flows on import", async () => {
    await import("../src/register");
    for (const label of ["semgrep", "tsc", "eslint"]) {
      expect(getInitFlow(label), label).toBeDefined();
    }
  });

  it("registers all finding translators on import (defaults + plan 50 sanitized)", async () => {
    await import("../src/register");
    expect(translateProducerOutput(SEMGREP_JSON, "semgrep-json")).toHaveLength(1);
    expect(translateProducerOutput(ESLINT_JSON, "eslint-json")).toHaveLength(1);
    expect(translateProducerOutput(TSC_ERRORS, "tsc")).toHaveLength(1);
    expect(translateProducerOutput(REAL_SARIF, "sarif")).toHaveLength(1);
    expect(translateProducerOutput(SEMGREP_JSON, "semgrep-json-sanitized")).toHaveLength(1);
    expect(translateProducerOutput(REAL_SARIF, "sarif-sanitized")).toHaveLength(1);
  });

  it("stays host-free (no @opencode/plugin import in the registration module)", () => {
    const source = readFileSync(join(__dirname, "..", "src", "register.ts"), "utf8");
    expect(source).not.toContain("@opencode/plugin");
  });
});
