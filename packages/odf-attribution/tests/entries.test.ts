import { readFileSync } from "node:fs";
import { join } from "node:path";
import { translateProducerOutput } from "opencode-dev-framework/dist/core/attribution.js";
import { describe, expect, it } from "vitest";
import { apply, inject, name } from "../src/adapters/dsh";
import piFactory from "../src/adapters/pi";

/**
 * Host entry points (companion side): importing the DSH or Pi entry
 * registers all four translators with the core registry as a side
 * effect — the same contract as the OpenCode entry. Shape asserts pin
 * the minimum each host loader requires (DSH layer `name`/`inject`/
 * `apply`, Pi default-export factory).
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

const REAL_SARIF = readFileSync(join(__dirname, "fixtures", "real.sarif"), "utf8");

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

describe("companion DSH entry", () => {
  it("exports the layer shape the host loader requires", () => {
    expect(typeof name).toBe("string");
    expect(Array.isArray(inject)).toBe(true);
    expect(typeof apply).toBe("function");
  });

  it("registers every format through the real registry", () => {
    const teardown = apply({});
    expect(typeof teardown).toBe("function");
    const findings = translateProducerOutput(SEMGREP_JSON, "semgrep-json");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe("no-eval");
    expect(translateProducerOutput(REAL_SARIF, "sarif")).toHaveLength(1);
    // Plan 50 sanitized variants register alongside the defaults.
    expect(translateProducerOutput(SEMGREP_JSON, "semgrep-json-sanitized")[0]?.message).toBe(
      "[redacted: see app.py:5 (no-eval)]",
    );
    expect(translateProducerOutput(REAL_SARIF, "sarif-sanitized")[0]?.snippet).toBeUndefined();
    expect(translateProducerOutput(ESLINT_JSON, "eslint-json")).toHaveLength(1);
    const tscFindings = translateProducerOutput(TSC_ERRORS, "tsc");
    expect(tscFindings).toHaveLength(1);
    expect(tscFindings[0]?.ruleId).toBe("TS2322");
  });
});

describe("companion Pi entry", () => {
  it("default-exports the extension factory", () => {
    expect(typeof piFactory).toBe("function");
  });

  it("registers every format through the real registry", () => {
    piFactory({});
    const findings = translateProducerOutput(SEMGREP_JSON, "semgrep-json");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe("no-eval");
    expect(translateProducerOutput(REAL_SARIF, "sarif")).toHaveLength(1);
    // Plan 50 sanitized variants register alongside the defaults.
    expect(translateProducerOutput(SEMGREP_JSON, "semgrep-json-sanitized")[0]?.message).toBe(
      "[redacted: see app.py:5 (no-eval)]",
    );
    expect(translateProducerOutput(REAL_SARIF, "sarif-sanitized")[0]?.snippet).toBeUndefined();
    expect(translateProducerOutput(ESLINT_JSON, "eslint-json")).toHaveLength(1);
    const tscFindings = translateProducerOutput(TSC_ERRORS, "tsc");
    expect(tscFindings).toHaveLength(1);
    expect(tscFindings[0]?.ruleId).toBe("TS2322");
  });
});
