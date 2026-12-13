import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EmptyFindingsError,
  getInitFlow,
  registerFindingTranslator,
} from "opencode-dev-framework/dist/core/attribution.js";
import { clearConfigCache, loadConfig } from "opencode-dev-framework/dist/core/config.js";
import type { CommandResult, RunCommand } from "opencode-dev-framework/dist/core/host.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseManualInitArgs,
  runManualInit,
  runManualInitCommand,
} from "../src/init/manual-init.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "odf-manual-init-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function stubRun(handler: (command: string[]) => CommandResult): RunCommand {
  return vi.fn(async (command: string[]) => handler(command));
}

/** Producer output the test translators accept: one finding per line. */
const FINDINGS = "main.go: bad thing\n";

function okRun(stdout = FINDINGS): RunCommand {
  return stubRun(() => ({ stdout, stderr: "", exitCode: 1, timedOut: false }));
}

/** Register a translator under a test-only format key. */
function registerTestTranslator(format: string): void {
  registerFindingTranslator(format, (stdout) => {
    const lines = stdout.split("\n").filter((l) => l.trim() !== "");
    if (lines.length === 0) throw new EmptyFindingsError("Producer reported no findings");
    return lines.map((l) => ({
      path: l.split(":")[0] ?? "main.go",
      startLine: 1,
      endLine: 1,
      ruleId: "test-rule",
      message: l,
    }));
  });
}

const MANUAL = {
  check: "make check",
  producer: "make findings",
  format: "manual-test-fmt",
};

describe("parseManualInitArgs", () => {
  it("parses the declared scope/check/producer/format quadruple", () => {
    const args = parseManualInitArgs(
      `--scope sub --check "make check" --producer "make findings" --format ${MANUAL.format}`,
    );
    expect(args).toEqual({ refresh: false, manual: { ...MANUAL, scope: "sub" } });
  });

  it("works without a scope and with --refresh", () => {
    const args = parseManualInitArgs(
      `--refresh --check "make check" --producer "make findings" --format ${MANUAL.format}`,
    );
    expect(args).toEqual({ refresh: true, manual: MANUAL });
  });

  it("tolerates the bare command name", () => {
    const args = parseManualInitArgs(
      `df-init-manual --check "make check" --producer "make findings" --format ${MANUAL.format}`,
    );
    expect(args.manual).toEqual(MANUAL);
  });

  it("throws when a required flag is missing", () => {
    expect(() =>
      parseManualInitArgs(`--check "make check" --format ${MANUAL.format}`),
    ).toThrowError(/--producer/);
    expect(() => parseManualInitArgs("--producer x --format y")).toThrowError(/--check/);
    expect(() => parseManualInitArgs("--check x --producer y")).toThrowError(/--format/);
  });

  it("throws on whitespace-only values", () => {
    expect(() =>
      parseManualInitArgs(`--check " " --producer p --format ${MANUAL.format}`),
    ).toThrowError(/--check requires a non-empty value/);
  });

  it("throws on unknown flags, values missing their value, and duplicates", () => {
    expect(() => parseManualInitArgs("--check x --producer y --format z --bogus")).toThrowError(
      /Unexpected \/df-init-manual argument "--bogus"/,
    );
    expect(() => parseManualInitArgs("--check x --producer y --format")).toThrowError(
      /--format requires a value/,
    );
    expect(() => parseManualInitArgs("--check x --check y --producer p --format f")).toThrowError(
      /Duplicate --check/,
    );
  });
});

describe("runManualInit", () => {
  it("refuses cleanly when no declaration was supplied, writing nothing", async () => {
    const outcome = await runManualInit(dir, okRun());
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(true);
    expect(outcome.lines.join("\n")).toContain("--producer");
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("refuses an unregistered format before any trial or write", async () => {
    const run = okRun();
    const outcome = await runManualInit(dir, run, {
      manual: { ...MANUAL, format: "no-such-format" },
    });
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(true);
    expect(outcome.lines.join("\n")).toContain("no-such-format");
    expect(run).not.toHaveBeenCalled();
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("trial-validates then wires the declared block active", async () => {
    registerTestTranslator(MANUAL.format);
    const outcome = await runManualInit(dir, okRun(), { manual: MANUAL });
    expect(outcome.clean).toBe(false);
    expect(outcome.lines.join("\n")).toContain("Trial-run: PASS (1 finding(s)");
    const config = loadConfig(dir);
    const entries = config.gate.attribution;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      findings: true,
      check: "make check",
      producer: "make findings",
      format: MANUAL.format,
    });
  });

  it("writes the block inert when the trial fails", async () => {
    registerTestTranslator(MANUAL.format);
    const run = stubRun(() => {
      throw new Error("spawn exploded");
    });
    const outcome = await runManualInit(dir, run, { manual: MANUAL });
    expect(outcome.clean).toBe(false);
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: false");
    expect(loadConfig(dir).gate.attribution[0]?.findings).toBe(false);
  });

  it("scopes the wired entry when a scope is declared", async () => {
    registerTestTranslator(MANUAL.format);
    await runManualInit(dir, okRun(), { manual: { ...MANUAL, scope: "sub" } });
    const entry = loadConfig(dir).gate.attribution[0];
    expect(entry?.scope).toBe("sub");
    expect(entry?.name).toBe("sub");
  });

  it("refuses a malformed scope before trial or write (review batch A)", async () => {
    registerTestTranslator(MANUAL.format);
    const run = okRun();
    const outcome = await runManualInit(dir, run, {
      manual: { ...MANUAL, scope: "../outside" },
    });
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(true);
    expect(outcome.lines.join("\n")).toContain("parent traversal");
    expect(run).not.toHaveBeenCalled();
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("refuses {files} in check/producer before trial or write (review batch A)", async () => {
    registerTestTranslator(MANUAL.format);
    const run = okRun();
    const outcome = await runManualInit(dir, run, {
      manual: { ...MANUAL, check: "make check {files}" },
    });
    expect(outcome.clean).toBe(true);
    expect(outcome.lines.join("\n")).toContain("{files}");
    expect(run).not.toHaveBeenCalled();
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("writes the scope in canonical form (trailing slash dropped)", async () => {
    registerTestTranslator(MANUAL.format);
    await runManualInit(dir, okRun(), { manual: { ...MANUAL, scope: "packages/a/" } });
    clearConfigCache();
    const entry = loadConfig(dir).gate.attribution[0];
    expect(entry?.scope).toBe("packages/a");
    expect(entry?.findings).toBe(true);
  });

  it("refresh matches a differently-spelled equal wired scope instead of appending a duplicate (review #4b)", async () => {
    registerTestTranslator(MANUAL.format);
    await writeFile(
      join(dir, ".dev-framework.yml"),
      [
        "gate:",
        "  attribution:",
        "    - scope: packages/a/",
        "      findings: true",
        '      check: "make check"',
        '      producer: "make findings"',
        `      format: ${MANUAL.format}`,
        "",
      ].join("\n"),
      "utf8",
    );
    const refreshed = await runManualInit(dir, okRun(), {
      refresh: true,
      manual: { ...MANUAL, scope: "packages/a", producer: "make findings-v2" },
    });
    expect(refreshed.clean).toBe(false);
    clearConfigCache();
    const entries = loadConfig(dir).gate.attribution;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.producer).toBe("make findings-v2");
    expect(entries[0]?.scope).toBe("packages/a");
  });

  it("reports already-wired silently on a bare re-run", async () => {
    registerTestTranslator(MANUAL.format);
    await runManualInit(dir, okRun(), { manual: MANUAL });
    clearConfigCache();
    const second = await runManualInit(dir, okRun(), { manual: MANUAL });
    expect(second.clean).toBe(true);
    expect(second.handoff).toBe(false);
  });

  it("refresh re-syncs check/producer from re-declared args", async () => {
    registerTestTranslator(MANUAL.format);
    await runManualInit(dir, okRun(), { manual: MANUAL });
    clearConfigCache();
    const refreshed = await runManualInit(dir, okRun(), {
      refresh: true,
      manual: { ...MANUAL, producer: "make findings-v2" },
    });
    expect(refreshed.clean).toBe(false);
    clearConfigCache();
    const entry = loadConfig(dir).gate.attribution[0];
    expect(entry?.producer).toBe("make findings-v2");
    expect(entry?.findings).toBe(true);
  });

  it("refresh refuses when the declared format differs from the wired one", async () => {
    registerTestTranslator(MANUAL.format);
    registerTestTranslator("manual-test-other");
    await runManualInit(dir, okRun(), { manual: MANUAL });
    clearConfigCache();
    await expect(
      runManualInit(dir, okRun(), {
        refresh: true,
        manual: { ...MANUAL, format: "manual-test-other" },
      }),
    ).rejects.toThrowError(/format/);
    clearConfigCache();
    expect(loadConfig(dir).gate.attribution[0]?.format).toBe(MANUAL.format);
  });

  it("fresh declaration against a different wired quadruple refuses loudly, writing nothing", async () => {
    registerTestTranslator(MANUAL.format);
    await runManualInit(dir, okRun(), { manual: MANUAL });
    clearConfigCache();
    const outcome = await runManualInit(dir, okRun(), {
      manual: { ...MANUAL, producer: "make something-else" },
    });
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(true);
    expect(outcome.lines.join("\n")).toContain("already wired");
    clearConfigCache();
    expect(loadConfig(dir).gate.attribution[0]?.producer).toBe("make findings");
  });

  it("declared refresh refuses a format switch before the trial producer runs", async () => {
    registerTestTranslator(MANUAL.format);
    registerTestTranslator("manual-test-other");
    await runManualInit(dir, okRun(), { manual: MANUAL });
    clearConfigCache();
    const run = okRun();
    await expect(
      runManualInit(dir, run, {
        refresh: true,
        manual: { ...MANUAL, format: "manual-test-other" },
      }),
    ).rejects.toThrowError(/owned by another producer/);
    expect(run).not.toHaveBeenCalled();
  });

  it("declared refresh of one list entry preserves same-format siblings untouched", async () => {
    registerTestTranslator(MANUAL.format);
    await mkdir(join(dir, "a"));
    await mkdir(join(dir, "b"));
    await writeFile(
      join(dir, ".dev-framework.yml"),
      [
        "gate:",
        "  attribution:",
        "    - name: a",
        "      scope: a",
        "      findings: true",
        '      check: "make check"',
        '      producer: "make findings"',
        `      format: ${MANUAL.format}`,
        "    - name: b",
        "      scope: b",
        "      findings: true",
        '      check: "make check"',
        '      producer: "make other"',
        `      format: ${MANUAL.format}`,
        "",
      ].join("\n"),
      "utf8",
    );
    const refreshed = await runManualInit(dir, okRun(), {
      refresh: true,
      manual: { ...MANUAL, scope: "a", producer: "make findings-v2" },
    });
    expect(refreshed.clean).toBe(false);
    clearConfigCache();
    const entries = loadConfig(dir).gate.attribution;
    expect(entries).toHaveLength(2);
    expect(entries.find((e) => e.scope === "a")?.producer).toBe("make findings-v2");
    expect(entries.find((e) => e.scope === "b")?.producer).toBe("make other");
  });

  it("legacy single-map refresh applies a scope change instead of reporting current", async () => {
    registerTestTranslator(MANUAL.format);
    await runManualInit(dir, okRun(), { manual: { ...MANUAL, scope: "sub" } });
    clearConfigCache();
    const refreshed = await runManualInit(dir, okRun(), {
      refresh: true,
      manual: { ...MANUAL, producer: "make findings-v2" },
    });
    expect(refreshed.clean).toBe(false);
    expect(refreshed.lines.join("\n")).toContain("scope");
    clearConfigCache();
    const entry = loadConfig(dir).gate.attribution[0];
    expect(entry?.producer).toBe("make findings-v2");
    expect(entry?.scope).toBeUndefined();
  });

  it("a failed refresh trial leaves the wired block untouched", async () => {
    registerTestTranslator(MANUAL.format);
    await runManualInit(dir, okRun(), { manual: MANUAL });
    clearConfigCache();
    const run = stubRun(() => {
      throw new Error("producer gone");
    });
    const outcome = await runManualInit(dir, run, {
      refresh: true,
      manual: { ...MANUAL, producer: "make missing" },
    });
    expect(outcome.handoff).toBe(true);
    clearConfigCache();
    const entry = loadConfig(dir).gate.attribution[0];
    expect(entry?.producer).toBe("make findings");
    expect(entry?.findings).toBe(true);
  });
});

describe("runManualInitCommand", () => {
  it("delivers the report and reloads after wiring", async () => {
    registerTestTranslator(MANUAL.format);
    const delivered: string[] = [];
    let reloaded = false;
    const deliveredOk = await runManualInitCommand({
      directory: dir,
      run: okRun(),
      delivery: null,
      refresh: false,
      manual: MANUAL,
      checkAlive: () => undefined,
      reload: async () => {
        reloaded = true;
      },
      deliver: async (text) => {
        delivered.push(text);
      },
      note: async () => undefined,
    });
    expect(deliveredOk).toBe(true);
    expect(reloaded).toBe(true);
    expect(delivered.join("\n")).toContain("df-init-manual:");
    expect(delivered.join("\n")).toContain("Trial-run: PASS");
  });
});

describe("manual flow registration", () => {
  it("registers the manual init flow on import", () => {
    const flow = getInitFlow("manual");
    expect(flow).toBeDefined();
    expect(flow?.helpLine).toContain("manual");
  });
});
