import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Finding,
  translateProducerOutput,
} from "opencode-dev-framework/dist/core/attribution.js";
import { describe, expect, it } from "vitest";
import { parseSarif, SARIF_FORMAT } from "../src/scanners/sarif";
import { parseSemgrepJson, SEMGREP_JSON_FORMAT } from "../src/scanners/semgrep";

/**
 * Companion translator suite (plan 42): the SARIF and semgrep-json
 * translators moved here from core verbatim. SARIF tests run against
 * captured real `semgrep --sarif` output (tests/fixtures/real.sarif),
 * not hand-made fixtures — the translator had only ever seen assumed
 * shapes before the split.
 */

const REAL_SARIF = readFileSync(join(__dirname, "fixtures", "real.sarif"), "utf8");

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

  it("throws AttributionError on empty result list (fail-closed: proves nothing)", () => {
    expect(() => parseSarif(JSON.stringify({ version: "2.1.0", runs: [] }))).toThrowError(
      "Producer reported no findings",
    );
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

  it("registers as the sarif format", () => {
    expect(SARIF_FORMAT).toBe("sarif");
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
        ruleId: "no-eval",
        message: "eval() is banned here",
      },
    ]);
  });

  it("throws AttributionError on empty results", () => {
    expect(() => parseSemgrepJson(JSON.stringify({ results: [] }))).toThrowError(
      "Producer reported no findings",
    );
  });

  it("throws AttributionError on unparseable input", () => {
    expect(() => parseSemgrepJson("not json")).toThrowError("Producer stdout is not JSON");
  });

  it("registers under its format name", () => {
    expect(SEMGREP_JSON_FORMAT).toBe("semgrep-json");
  });

  it("resolves through the real registry", () => {
    expect(translateProducerOutput(SEMGREP_JSON, "semgrep-json")).toHaveLength(1);
  });
});
