import { describe, expect, it } from "vitest";
import { parseEslintInitArgs } from "../src/init/eslint-init.js";
import { parseSemgrepInitArgs } from "../src/init/semgrep-init.js";
import { parseTscInitArgs } from "../src/init/tsc-init.js";

/**
 * Plan 48 slice 2: the `parse*InitArgs` wrappers moved to the companion
 * with their flows (`core/commands.ts` keeps only the shared
 * `parseInitArgs`). These describes moved verbatim from
 * `odf-core/tests/commands.test.ts` — same functions, same pins.
 */

describe("parseSemgrepInitArgs", () => {
  it.each([[""], ["df-init-semgrep"], ["  "]])("leaves refresh off on %j", (raw) => {
    expect(parseSemgrepInitArgs(raw)).toEqual({ refresh: false });
  });

  it.each([["--refresh"], ["df-init-semgrep --refresh"]])("refreshes on %j", (raw) => {
    expect(parseSemgrepInitArgs(raw)).toEqual({ refresh: true });
  });

  it("rejects unknown arguments", () => {
    expect(() => parseSemgrepInitArgs("--force")).toThrowError(
      "Unexpected /df-init-semgrep argument",
    );
    expect(() => parseSemgrepInitArgs("some-dir")).toThrowError(
      "Unexpected /df-init-semgrep argument",
    );
  });
});

describe("parseTscInitArgs", () => {
  it.each([[""], ["df-init-tsc"], ["  "]])("leaves refresh off on %j", (raw) => {
    expect(parseTscInitArgs(raw)).toEqual({ refresh: false });
  });

  it.each([["--refresh"], ["df-init-tsc --refresh"]])("refreshes on %j", (raw) => {
    expect(parseTscInitArgs(raw)).toEqual({ refresh: true });
  });

  it("rejects unknown arguments", () => {
    expect(() => parseTscInitArgs("--force")).toThrowError("Unexpected /df-init-tsc argument");
    expect(() => parseTscInitArgs("some-dir")).toThrowError("Unexpected /df-init-tsc argument");
  });
});

describe("parseEslintInitArgs", () => {
  it.each([[""], ["df-init-eslint"], ["  "]])("leaves refresh off on %j", (raw) => {
    expect(parseEslintInitArgs(raw)).toEqual({ refresh: false });
  });

  it.each([["--refresh"], ["df-init-eslint --refresh"]])("refreshes on %j", (raw) => {
    expect(parseEslintInitArgs(raw)).toEqual({ refresh: true });
  });

  it("rejects unknown arguments", () => {
    expect(() => parseEslintInitArgs("--force")).toThrowError(
      "Unexpected /df-init-eslint argument",
    );
    expect(() => parseEslintInitArgs("some-dir")).toThrowError(
      "Unexpected /df-init-eslint argument",
    );
  });
});
