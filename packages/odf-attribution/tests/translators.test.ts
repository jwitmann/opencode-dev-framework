import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  EmptyFindingsError,
  type Finding,
  translateProducerOutput,
} from "opencode-dev-framework/dist/core/attribution.js";
import { describe, expect, it } from "vitest";
import { ESLINT_JSON_FORMAT, parseEslintJson } from "../src/scanners/eslint";
import { parseSarif, SARIF_FORMAT } from "../src/scanners/sarif";
import { parseSemgrepJson, SEMGREP_JSON_FORMAT } from "../src/scanners/semgrep";
import { parseTsc, TSC_FORMAT } from "../src/scanners/tsc";

/**
 * Companion translator suite (plan 42): the SARIF and semgrep-json
 * translators moved here from core verbatim. SARIF tests run against
 * captured real `semgrep --sarif` output (tests/fixtures/real.sarif),
 * not hand-made fixtures — the translator had only ever seen assumed
 * shapes before the split. The eslint-json translator is the 52.1
 * interchange proof (hand-shaped `eslint --format json` output,
 * mirroring the semgrep-json inline style). The tsc translator runs
 * against captured real `tsc --pretty false` output
 * (tests/fixtures/tsc-errors.txt).
 */

const REAL_SARIF = readFileSync(join(__dirname, "fixtures", "real.sarif"), "utf8");
const REAL_TSC = readFileSync(join(__dirname, "fixtures", "tsc-errors.txt"), "utf8");

function parsedRealSarif(): { runs: [{ results: [Record<string, unknown>] }] } {
  return JSON.parse(REAL_SARIF) as { runs: [{ results: [Record<string, unknown>] }] };
}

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

describe("sarif translator (real captured output)", () => {
  it("parses rule, path, and full region", () => {
    expect(parseSarif(REAL_SARIF)).toEqual<Finding[]>([
      {
        path: "app.py",
        startLine: 5,
        endLine: 5,
        startColumn: 12,
        endColumn: 19,
        snippet: "return eval(x)",
        ruleId: "no-eval",
        message: "eval() is banned here",
      },
    ]);
  });

  it("normalizes file:// URIs", () => {
    const withUri = parsedRealSarif();
    (
      withUri.runs[0].results[0].locations as [
        { physicalLocation: { artifactLocation: { uri: string } } },
      ]
    )[0].physicalLocation.artifactLocation.uri = "file:///app.py";
    expect(parseSarif(JSON.stringify(withUri))[0].path).toBe("/app.py");
  });

  it("returns empty on an empty result list (core owns the fail-closed error)", () => {
    expect(parseSarif(JSON.stringify({ version: "2.1.0", runs: [] }))).toEqual([]);
    let caught: unknown;
    try {
      translateProducerOutput(JSON.stringify({ version: "2.1.0", runs: [] }), "sarif");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EmptyFindingsError);
  });

  it("throws on unparseable input and bad spans", () => {
    expect(() => parseSarif("not json")).toThrowError("Producer stdout is not JSON");
    const badSpan = parsedRealSarif();
    (
      badSpan.runs[0].results[0].locations as [
        { physicalLocation: { region: { startLine: number; endLine: number } } },
      ]
    )[0].physicalLocation.region.startLine = 0;
    expect(() => parseSarif(JSON.stringify(badSpan))).toThrowError("Invalid finding span");
  });

  it("fails closed on half and malformed column spans", () => {
    const half = parsedRealSarif();
    const halfRegion = (
      half.runs[0].results[0].locations as [
        { physicalLocation: { region: Record<string, unknown> } },
      ]
    )[0].physicalLocation.region;
    delete halfRegion.endColumn;
    expect(() => parseSarif(JSON.stringify(half))).toThrowError("malformed column span");
    const bad = parsedRealSarif();
    (
      bad.runs[0].results[0].locations as [
        { physicalLocation: { region: Record<string, unknown> } },
      ]
    )[0].physicalLocation.region.startColumn = 0;
    expect(() => parseSarif(JSON.stringify(bad))).toThrowError("Invalid finding column 0");
  });

  it("omits columns and snippet when the region carries none", () => {
    const bare = parsedRealSarif();
    const bareRegion = (
      bare.runs[0].results[0].locations as [
        { physicalLocation: { region: Record<string, unknown> } },
      ]
    )[0].physicalLocation.region;
    delete bareRegion.startColumn;
    delete bareRegion.endColumn;
    delete bareRegion.snippet;
    expect(parseSarif(JSON.stringify(bare))).toEqual([
      {
        path: "app.py",
        startLine: 5,
        endLine: 5,
        ruleId: "no-eval",
        message: "eval() is banned here",
      },
    ]);
  });

  it("registers as the sarif format", () => {
    expect(SARIF_FORMAT).toBe("sarif");
  });

  it("carries the rule helpUri as the rule URL", () => {
    const withHelp = parsedRealSarif();
    (withHelp.runs[0] as unknown as Record<string, unknown>).tool = {
      driver: { rules: [{ id: "no-eval", helpUri: "https://semgrep.dev/r/no-eval" }] },
    };
    expect(parseSarif(JSON.stringify(withHelp))[0].ruleUrl).toBe("https://semgrep.dev/r/no-eval");
  });

  it("omits the rule URL when no descriptor carries one", () => {
    expect(parseSarif(REAL_SARIF)[0].ruleUrl).toBeUndefined();
  });

  it("scopes rule descriptors to their own run", () => {
    const two = parsedRealSarif();
    (two.runs[0] as unknown as Record<string, unknown>).tool = {
      driver: { rules: [{ id: "no-eval", helpUri: "https://semgrep.dev/r/no-eval" }] },
    };
    const bare = JSON.parse(JSON.stringify(two.runs[0])) as Record<string, unknown>;
    delete bare.tool;
    (two as unknown as { runs: unknown[] }).runs.push(bare);
    const findings = parseSarif(JSON.stringify(two));
    expect(findings).toHaveLength(2);
    expect(findings[0].ruleUrl).toBe("https://semgrep.dev/r/no-eval");
    expect(findings[1].ruleUrl).toBeUndefined();
  });

  it("skips inSource-suppressed results (nosemgrep is honored)", () => {
    const suppressed = parsedRealSarif();
    suppressed.runs[0].results[0].suppressions = [{ kind: "inSource" }];
    expect(parseSarif(JSON.stringify(suppressed))).toEqual([]);
    expect(() => translateProducerOutput(JSON.stringify(suppressed), "sarif")).toThrowError(
      EmptyFindingsError,
    );
  });

  it("keeps unsuppressed results alongside suppressed ones", () => {
    const mixed = parsedRealSarif();
    const clone = {
      ...mixed.runs[0].results[0],
      suppressions: [{ kind: "external" }],
    };
    (mixed.runs[0].results as Record<string, unknown>[]).push(clone);
    const findings = parseSarif(JSON.stringify(mixed));
    expect(findings).toHaveLength(1);
    expect(findings[0].path).toBe("app.py");
  });

  it("resolves through the real registry", () => {
    expect(translateProducerOutput(REAL_SARIF, "sarif")).toHaveLength(1);
  });
});

describe("semgrep-json translator", () => {
  it("parses check_id, path, and span", () => {
    expect(parseSemgrepJson(SEMGREP_JSON)).toEqual([
      {
        path: "app.py",
        startLine: 5,
        endLine: 5,
        startColumn: 12,
        endColumn: 19,
        ruleId: "no-eval",
        message: "eval() is banned here",
      },
    ]);
  });

  it("returns empty on empty results (core owns the fail-closed error)", () => {
    expect(parseSemgrepJson(JSON.stringify({ results: [] }))).toEqual([]);
  });

  it("throws AttributionError on unparseable input", () => {
    expect(() => parseSemgrepJson("not json")).toThrowError("Producer stdout is not JSON");
  });

  it("carries extra.lines as the snippet", () => {
    const withLines = JSON.stringify({
      results: [
        {
          check_id: "no-eval",
          path: "app.py",
          start: { line: 5, col: 12 },
          end: { line: 5, col: 19 },
          extra: { message: "eval() is banned here", lines: "    return eval(x)  " },
        },
      ],
    });
    expect(parseSemgrepJson(withLines)).toEqual([
      {
        path: "app.py",
        startLine: 5,
        endLine: 5,
        startColumn: 12,
        endColumn: 19,
        snippet: "return eval(x)",
        ruleId: "no-eval",
        message: "eval() is banned here",
      },
    ]);
  });

  it("carries the first metadata reference as the rule URL", () => {
    const withRefs = JSON.stringify({
      results: [
        {
          check_id: "no-eval",
          path: "app.py",
          start: { line: 5, col: 12 },
          end: { line: 5, col: 19 },
          extra: {
            message: "eval() is banned here",
            metadata: {
              references: [
                "https://owasp.org/www-community/attacks/Code_Injection",
                "https://example.com/second",
              ],
            },
          },
        },
      ],
    });
    expect(parseSemgrepJson(withRefs)[0].ruleUrl).toBe(
      "https://owasp.org/www-community/attacks/Code_Injection",
    );
  });

  it("omits the rule URL when references are absent, empty, or blank", () => {
    expect(parseSemgrepJson(SEMGREP_JSON)[0].ruleUrl).toBeUndefined();
    const emptyRefs = JSON.stringify({
      results: [
        {
          check_id: "no-eval",
          path: "app.py",
          start: { line: 5 },
          end: { line: 5 },
          extra: { message: "eval() is banned here", metadata: { references: [] } },
        },
      ],
    });
    expect(parseSemgrepJson(emptyRefs)[0].ruleUrl).toBeUndefined();
    const blankRef = JSON.stringify({
      results: [
        {
          check_id: "no-eval",
          path: "app.py",
          start: { line: 5 },
          end: { line: 5 },
          extra: { message: "eval() is banned here", metadata: { references: ["   "] } },
        },
      ],
    });
    expect(parseSemgrepJson(blankRef)[0].ruleUrl).toBeUndefined();
  });

  it("fails closed on half and malformed column spans", () => {
    const half = JSON.stringify({
      results: [
        {
          check_id: "no-eval",
          path: "app.py",
          start: { line: 5 },
          end: { line: 5, col: 19 },
          extra: { message: "eval() is banned here" },
        },
      ],
    });
    expect(() => parseSemgrepJson(half)).toThrowError("malformed column span");
    const bad = JSON.stringify({
      results: [
        {
          check_id: "no-eval",
          path: "app.py",
          start: { line: 5, col: 12 },
          end: { line: 5, col: 1.5 },
          extra: { message: "eval() is banned here" },
        },
      ],
    });
    expect(() => parseSemgrepJson(bad)).toThrowError("Invalid finding column 1.5");
  });

  it("registers under its format name", () => {
    expect(SEMGREP_JSON_FORMAT).toBe("semgrep-json");
  });

  it("resolves through the real registry", () => {
    expect(translateProducerOutput(SEMGREP_JSON, "semgrep-json")).toHaveLength(1);
  });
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

describe("eslint-json translator (interchange proof)", () => {
  it("parses rule, path, and span", () => {
    expect(parseEslintJson(ESLINT_JSON)).toEqual([
      {
        path: "/repo/app.js",
        startLine: 5,
        endLine: 5,
        startColumn: 12,
        endColumn: 19,
        ruleId: "no-eval",
        message: "eval can be harmful.",
      },
    ]);
  });

  it("defaults a missing end line to the reported line", () => {
    const point = JSON.stringify([
      {
        filePath: "app.js",
        messages: [{ ruleId: "no-eval", message: "eval can be harmful.", line: 5, column: 12 }],
      },
    ]);
    expect(parseEslintJson(point)).toEqual([
      {
        path: "app.js",
        startLine: 5,
        endLine: 5,
        startColumn: 12,
        ruleId: "no-eval",
        message: "eval can be harmful.",
      },
    ]);
  });

  it("fails closed on fatal parse errors (ruleId null proves nothing)", () => {
    const fatal = JSON.stringify([
      {
        filePath: "app.js",
        messages: [{ ruleId: null, fatal: true, message: "Parsing error.", line: 1, column: 1 }],
      },
    ]);
    expect(() => parseEslintJson(fatal)).toThrowError("missing ruleId");
  });

  it("fails closed on malformed shapes, returns empty on empty findings", () => {
    expect(() => parseEslintJson("not json")).toThrowError("Producer stdout is not JSON");
    expect(() => parseEslintJson(JSON.stringify({}))).toThrowError("not an array");
    expect(() => parseEslintJson(JSON.stringify([{ messages: [] }]))).toThrowError(
      "missing filePath",
    );
    expect(() => parseEslintJson(JSON.stringify([{ filePath: "a.js" }]))).toThrowError(
      "missing filePath",
    );
    expect(parseEslintJson(JSON.stringify([{ filePath: "a.js", messages: [] }]))).toEqual([]);
  });

  it("fails closed on malformed columns", () => {
    const badType = JSON.stringify([
      {
        filePath: "a.js",
        messages: [
          { ruleId: "no-eval", message: "m", line: 5, column: 12, endLine: 5, endColumn: "19" },
        ],
      },
    ]);
    expect(() => parseEslintJson(badType)).toThrowError("malformed column span");
    const inverted = JSON.stringify([
      {
        filePath: "a.js",
        messages: [
          { ruleId: "no-eval", message: "m", line: 5, column: 19, endLine: 5, endColumn: 12 },
        ],
      },
    ]);
    expect(() => parseEslintJson(inverted)).toThrowError("Invalid finding columns 19-12");
  });

  it("registers under its format name", () => {
    expect(ESLINT_JSON_FORMAT).toBe("eslint-json");
  });

  it("resolves through the real registry", () => {
    expect(translateProducerOutput(ESLINT_JSON, "eslint-json")).toHaveLength(1);
  });
});

describe("tsc translator (real captured output)", () => {
  it("parses rule, path, and start column from real tsc output", () => {
    expect(parseTsc(REAL_TSC)).toEqual<Finding[]>([
      {
        path: "broken.ts",
        startLine: 1,
        endLine: 1,
        startColumn: 7,
        ruleId: "TS2322",
        message: "Type 'string' is not assignable to type 'number'.",
      },
      {
        path: "broken.ts",
        startLine: 5,
        endLine: 5,
        startColumn: 1,
        ruleId: "TS2554",
        message: "Expected 2 arguments, but got 1.",
      },
      {
        path: "broken.ts",
        startLine: 6,
        endLine: 6,
        startColumn: 7,
        ruleId: "TS2322",
        message: "Type 'undefined' is not assignable to type 'string'.",
      },
    ]);
  });

  it("skips blank lines and file-less global errors, returns empty on clean trees", () => {
    expect(parseTsc("\n  \n")).toEqual([]);
    expect(parseTsc("error TS5112: tsconfig.json is present but will not be loaded.\n")).toEqual(
      [],
    );
    expect(
      parseTsc("error TS5112: global, unattributable.\nbroken.ts(2,3): error TS1: m.\n"),
    ).toHaveLength(1);
  });

  it("fails closed on malformed diagnostics", () => {
    expect(() => parseTsc("src/a.ts: error TS1: no span here.\n")).toThrowError(
      "Unparseable tsc diagnostic",
    );
    expect(() => parseTsc("src/a.ts(0,1): error TS1: line zero.\n")).toThrowError(
      "Invalid finding span 0-0",
    );
    expect(() => parseTsc("src/a.ts(1,0): error TS1: column zero.\n")).toThrowError(
      "Invalid finding column 0",
    );
    expect(() => parseTsc("(1,2): error TS1: pathless.\n")).toThrowError(
      "Unparseable tsc diagnostic",
    );
  });

  it("tolerates drive-letter colons in paths", () => {
    expect(parseTsc("C:\\repo\\a.ts(2,3): error TS1: m.\n")).toEqual<Finding[]>([
      {
        path: "C:\\repo\\a.ts",
        startLine: 2,
        endLine: 2,
        startColumn: 3,
        ruleId: "TS1",
        message: "m.",
      },
    ]);
  });

  it("fails closed on pretty (multi-line) output", () => {
    expect(() =>
      parseTsc('src/a.ts(1,7): error TS2322: bad.\n    > 1 | const n: number = "oops";\n'),
    ).toThrowError("Unparseable tsc diagnostic");
  });

  it("attaches indented elaboration to the current diagnostic", () => {
    expect(
      parseTsc(
        "src/a.ts(1749,35): error TS2322: Type 'X' is not assignable to type 'Y'.\n" +
          "  The types of 'session.header' are incompatible between these types.\n" +
          "    Type '{ id: string; }' has no properties in common with type 'Z'.\n",
      ),
    ).toEqual<Finding[]>([
      {
        path: "src/a.ts",
        startLine: 1749,
        endLine: 1749,
        startColumn: 35,
        ruleId: "TS2322",
        message:
          "Type 'X' is not assignable to type 'Y'.\n" +
          "The types of 'session.header' are incompatible between these types.\n" +
          "Type '{ id: string; }' has no properties in common with type 'Z'.",
      },
    ]);
  });

  it("attaches elaboration prose containing pipes", () => {
    expect(
      parseTsc(
        "src/a.ts(1,7): error TS2322: bad.\n" +
          "    Type 'string | number' is not assignable to type 'boolean'.\n",
      ),
    ).toHaveLength(1);
  });

  it("fails closed on orphaned elaboration and caret gutters", () => {
    expect(() => parseTsc("  stray elaboration with no diagnostic.\n")).toThrowError(
      "Unparseable tsc diagnostic",
    );
    expect(() => parseTsc("src/a.ts(1,7): error TS2322: bad.\n      |   ^^^\n")).toThrowError(
      "Unparseable tsc diagnostic",
    );
  });

  it("registers under its format name and resolves through the real registry", () => {
    expect(TSC_FORMAT).toBe("tsc");
    expect(translateProducerOutput(REAL_TSC, "tsc")).toHaveLength(3);
    expect(() => translateProducerOutput("", "tsc")).toThrowError(EmptyFindingsError);
  });
});
