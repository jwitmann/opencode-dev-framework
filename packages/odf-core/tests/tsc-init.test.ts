import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AttributionError,
  EmptyFindingsError,
  registerFindingTranslator,
} from "../src/core/attribution.js";
import { runAttributionInitCommand } from "../src/core/attribution-init.js";
import type { CommandResult, RunCommand } from "../src/core/host.js";
import {
  buildTscAttributionPlan,
  checkTscBinary,
  checkTscWirable,
  detectTsconfig,
  readTscAttribution,
  refreshTscAttribution,
  runTscInit,
  runTscInitCommand,
  TSC_FORMAT,
  trialRunTscProducer,
  writeTscAttribution,
} from "../src/core/tsc-init.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "odf-tsc-init-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function stubRun(handler: (command: string[]) => CommandResult): RunCommand {
  return vi.fn(async (command: string[]) => handler(command));
}

const TSC_VERSION: CommandResult = {
  stdout: "Version 5.9.3",
  stderr: "",
  exitCode: 0,
  timedOut: false,
};

const TSC_ERROR = "app.ts(1,2): error TS2322: Type 'string' is not assignable to type 'number'.";

describe("detectTsconfig", () => {
  it("returns null when no tsconfig exists", async () => {
    await expect(detectTsconfig(dir)).resolves.toBeNull();
  });

  it("detects a tsconfig.json file", async () => {
    await writeFile(join(dir, "tsconfig.json"), "{}\n");
    await expect(detectTsconfig(dir)).resolves.toBe("tsconfig.json");
  });

  it("ignores a tsconfig.json path that is a directory", async () => {
    await mkdir(join(dir, "tsconfig.json"));
    await expect(detectTsconfig(dir)).resolves.toBeNull();
  });
});

describe("buildTscAttributionPlan", () => {
  it("wires the same command as check and producer, no baseline", () => {
    expect(buildTscAttributionPlan("tsc")).toEqual({
      check: "tsc --noEmit --pretty false",
      producer: "tsc --noEmit --pretty false",
      format: TSC_FORMAT,
    });
  });

  it("carries a project-local prefix into both commands", () => {
    const plan = buildTscAttributionPlan("npx --no-install tsc");
    expect(plan.check).toBe("npx --no-install tsc --noEmit --pretty false");
    expect(plan.producer).toBe(plan.check);
  });

  it("emits single shell-less commands without {files}", () => {
    for (const plan of [buildTscAttributionPlan("tsc"), buildTscAttributionPlan("npx tsc")]) {
      for (const command of [plan.check, plan.producer]) {
        expect(command).not.toMatch(/&&|\|\||;/);
        expect(command).not.toContain("{files}");
      }
    }
  });
});

describe("checkTscBinary", () => {
  it("prefers a global tsc", async () => {
    const run = stubRun(() => TSC_VERSION);
    await expect(checkTscBinary(dir, run)).resolves.toEqual({
      ok: true,
      prefix: "tsc",
      version: "Version 5.9.3",
    });
  });

  it("probes in the target directory, not the process cwd", async () => {
    const seen: Array<{ command: string[]; options?: unknown }> = [];
    const run = (async (command: string[], options?: unknown) => {
      seen.push({ command, options });
      return TSC_VERSION;
    }) as unknown as RunCommand;
    await checkTscBinary(dir, run);
    expect(seen.length).toBeGreaterThan(0);
    for (const probe of seen) {
      expect(probe.options).toMatchObject({ cwd: dir });
    }
  });

  it("falls back to npx for project-local installs", async () => {
    const run = stubRun((command) =>
      command[0] === "tsc" ? { ...TSC_VERSION, exitCode: 127 } : TSC_VERSION,
    );
    await expect(checkTscBinary(dir, run)).resolves.toEqual({
      ok: true,
      prefix: "npx --no-install tsc",
      version: "Version 5.9.3",
    });
  });

  it("fails closed when neither resolves, naming both attempts", async () => {
    await expect(
      checkTscBinary(
        dir,
        stubRun(() => {
          throw new Error("spawn ENOENT");
        }),
      ),
    ).resolves.toMatchObject({ ok: false, error: expect.stringContaining("spawn ENOENT") });
    await expect(
      checkTscBinary(
        dir,
        stubRun(() => ({ ...TSC_VERSION, exitCode: 1, stderr: "boom" })),
      ),
    ).resolves.toMatchObject({ ok: false, error: expect.stringContaining("exit 1") });
  });
});

describe("translatorRegistered", () => {
  it("is true for the stub tsc translator registered below", async () => {
    const { translatorRegistered } = await import("../src/core/attribution-init.js");
    expect(translatorRegistered("odf-test-unknown-tsc-format")).toBe(false);
    expect(translatorRegistered(TSC_FORMAT)).toBe(true);
  });
});

// Test-double tsc translator: parses one finding per
// `path(line,col): error TS####: message` line, skips blanks, throws on
// anything else, and treats empty output as clean (EmptyFindingsError).
// Registered here so the probe above is honest about ordering.
registerFindingTranslator(TSC_FORMAT, (stdout) => {
  const text = stdout.trim();
  if (text === "") {
    throw new EmptyFindingsError("tsc", "no output");
  }
  return text.split("\n").map((raw) => {
    const match = /^(.*)\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*(.*)$/.exec(raw.trim());
    if (match === null) {
      throw new AttributionError(`Unparseable tsc diagnostic: ${raw}`);
    }
    const [, path, lineText, columnText, ruleId, message] = match;
    return {
      path,
      startLine: Number(lineText),
      endLine: Number(lineText),
      startColumn: Number(columnText),
      ruleId,
      message,
    };
  });
});

describe("trialRunTscProducer", () => {
  const producer = "tsc --noEmit --pretty false";

  it("passes on findings and reports the count", async () => {
    const run = stubRun(() => ({ ...TSC_VERSION, stdout: `${TSC_ERROR}\n${TSC_ERROR}` }));
    await expect(trialRunTscProducer(dir, run, producer)).resolves.toMatchObject({
      ok: true,
      findings: 2,
    });
  });

  it("ignores the producer exit code (tsc exits nonzero with errors)", async () => {
    const run = stubRun(() => ({ ...TSC_VERSION, stdout: TSC_ERROR, exitCode: 2 }));
    await expect(trialRunTscProducer(dir, run, producer)).resolves.toMatchObject({ ok: true });
  });

  it("passes with zero findings on a clean tree", async () => {
    const run = stubRun(() => ({ ...TSC_VERSION, stdout: "" }));
    await expect(trialRunTscProducer(dir, run, producer)).resolves.toMatchObject({
      ok: true,
      findings: 0,
    });
  });

  it("fails on timeouts with the cause in the report", async () => {
    const timedOut = stubRun(() => ({ ...TSC_VERSION, timedOut: true }));
    const failed = await trialRunTscProducer(dir, timedOut, producer);
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("timed out after");
  });

  it("reports cancelled runs so the caller skips all writes", async () => {
    const cancelled = stubRun(() => ({ ...TSC_VERSION, cancelled: true as const }));
    await expect(trialRunTscProducer(dir, cancelled, producer)).resolves.toMatchObject({
      ok: false,
      cancelled: true,
    });
  });

  it("fails on spawn errors and unparseable output", async () => {
    const throwing = stubRun(() => {
      throw new Error("spawn ENOENT");
    });
    await expect(trialRunTscProducer(dir, throwing, producer)).resolves.toMatchObject({
      ok: false,
      findings: null,
    });
    const garbage = stubRun(() => ({ ...TSC_VERSION, stdout: "not a diagnostic" }));
    const failed = await trialRunTscProducer(dir, garbage, producer);
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("Unparseable tsc diagnostic");
  });
});

describe("writeTscAttribution", () => {
  const plan = buildTscAttributionPlan("tsc");

  it("creates a new config with an active block", async () => {
    const result = await writeTscAttribution(dir, plan, { active: true });
    expect(result).toEqual({ action: "created", active: true });
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: true");
    expect(text).toContain(plan.producer);
    expect(text).toContain("format: tsc");
  });

  it("writes inert blocks naming tsc in the reason comment", async () => {
    await writeTscAttribution(dir, plan, { active: false, reason: "boom" });
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: false");
    expect(text).toContain("# boom");
  });

  it("leaves an existing attribution block untouched", async () => {
    await writeFile(
      join(dir, ".dev-framework.yml"),
      "gate:\n  attribution:\n    findings: true\n    check: old\n",
    );
    await expect(writeTscAttribution(dir, plan, { active: true })).resolves.toEqual({
      action: "skipped-present",
    });
  });

  it("fails loudly with tsc wording on shape errors", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), "gate: 42\n");
    await expect(writeTscAttribution(dir, plan, { active: true })).rejects.toThrowError(
      "Cannot wire tsc attribution",
    );
    await writeFile(join(dir, ".dev-framework.yml"), 'test: "npm test"\n');
    await expect(checkTscWirable(dir)).rejects.toThrowError("Cannot wire tsc attribution");
  });

  it("round-trips through the reader and refresher", async () => {
    await writeTscAttribution(dir, plan, { active: true });
    const state = await readTscAttribution(dir);
    expect(state).toMatchObject({ findings: true, format: "tsc" });
    if (state === undefined) throw new Error("expected a wired block");
    const refreshed = await refreshTscAttribution(state, { ...plan, check: "other" });
    expect(refreshed).toEqual({ action: "updated", changes: ["check"] });
    expect(await readTscAttribution(dir)).toMatchObject({ check: "other", findings: true });
  });
});

function happyRun(trialStdout: string): RunCommand {
  return stubRun((command) => {
    if (command[0] === "tsc" && command[1] === "--version") return TSC_VERSION;
    if (command[0] === "npx") return TSC_VERSION;
    return { ...TSC_VERSION, stdout: trialStdout };
  });
}

async function setupTsconfig(withTypecheck?: string): Promise<void> {
  await writeFile(join(dir, "tsconfig.json"), "{}\n");
  if (withTypecheck !== undefined) {
    await writeFile(
      join(dir, ".dev-framework.yml"),
      `commands:\n  typecheck: "${withTypecheck}"\n`,
    );
  }
}

describe("runTscInit", () => {
  it("writes nothing without a tsconfig", async () => {
    const outcome = await runTscInit(dir, happyRun(TSC_ERROR));
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(true);
    expect(outcome.lines.join("\n")).toContain("no tsconfig.json");
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("writes nothing when tsc is missing, with install guidance", async () => {
    await writeFile(join(dir, "tsconfig.json"), "{}\n");
    const outcome = await runTscInit(
      dir,
      stubRun(() => {
        throw new Error("spawn ENOENT");
      }),
    );
    expect(outcome.clean).toBe(true);
    expect(outcome.lines.join("\n")).toContain("npm i -D typescript");
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("wires an active block on the happy path", async () => {
    await setupTsconfig();
    const outcome = await runTscInit(dir, happyRun(TSC_ERROR));
    expect(outcome.clean).toBe(false);
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: true");
    expect(text).toContain("tsc --noEmit --pretty false");
    expect(text).toContain("format: tsc");
    // No plain typecheck step — no wiring-rule question.
    expect(outcome.questions).toHaveLength(0);
  });

  it("asks the wiring-rule question when commands.typecheck runs tsc", async () => {
    await setupTsconfig("tsc --noEmit -p tsconfig.json");
    const outcome = await runTscInit(dir, happyRun(TSC_ERROR));
    expect(outcome.clean).toBe(false);
    expect(outcome.questions.join("\n")).toContain("commands.typecheck still runs tsc");
  });

  it("wires an active block on a clean tree (zero findings pass the trial)", async () => {
    await setupTsconfig();
    const outcome = await runTscInit(dir, happyRun(""));
    expect(outcome.clean).toBe(false);
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toContain("findings: true");
  });

  it("wires through the npx prefix when only a local tsc exists", async () => {
    await setupTsconfig();
    const run = stubRun((command) => {
      if (command[0] === "tsc" && command[1] === "--version") {
        return { ...TSC_VERSION, exitCode: 127 };
      }
      if (command[0] === "npx") return TSC_VERSION;
      return { ...TSC_VERSION, stdout: TSC_ERROR };
    });
    const outcome = await runTscInit(dir, run);
    expect(outcome.clean).toBe(false);
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toContain(
      "npx --no-install tsc --noEmit --pretty false",
    );
  });

  it("writes inert when the trial fails", async () => {
    await setupTsconfig();
    const outcome = await runTscInit(dir, happyRun("not a diagnostic"));
    expect(outcome.clean).toBe(false);
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: false");
  });

  it("writes nothing on a cancelled trial", async () => {
    await setupTsconfig();
    const run = stubRun((command) => {
      if (command[0] === "tsc" && command[1] === "--version") return TSC_VERSION;
      return { ...TSC_VERSION, cancelled: true as const };
    });
    const outcome = await runTscInit(dir, run);
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(false);
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("throws a readable error on flat-shape configs before the trial", async () => {
    await setupTsconfig();
    await writeFile(join(dir, ".dev-framework.yml"), 'test: "npm test"\n');
    const run = stubRun((command) => {
      if (command[0] === "tsc") return TSC_VERSION;
      return { ...TSC_VERSION, stdout: TSC_ERROR };
    });
    await expect(runTscInit(dir, run)).rejects.toThrowError("flat shape");
  });
});

describe("runTscInitCommand", () => {
  it("delivers precondition failures instead of staying silent", async () => {
    const deliver = vi.fn();
    const delivered = await runTscInitCommand({
      directory: dir,
      run: stubRun(() => TSC_VERSION),
      delivery: undefined,
      refresh: false,
      checkAlive: () => {},
      reload: vi.fn(),
      deliver,
      note: vi.fn(),
    });
    expect(delivered).toBe(true);
    expect(deliver).toHaveBeenCalledOnce();
    expect(String(deliver.mock.calls[0]?.[0] ?? "")).toContain("df-init-tsc:");
  });

  it("notifies instead of delivering when a push channel is provided", async () => {
    const deliver = vi.fn();
    const notify = vi.fn();
    const delivered = await runTscInitCommand({
      directory: dir,
      run: stubRun(() => TSC_VERSION),
      delivery: undefined,
      refresh: false,
      checkAlive: () => {},
      reload: vi.fn(),
      deliver,
      notify,
      note: vi.fn(),
    });
    expect(delivered).toBe(true);
    expect(notify).toHaveBeenCalledOnce();
    expect(String(notify.mock.calls[0]?.[0] ?? "")).toContain("df-init-tsc:");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("notifies the translator refusal instead of delivering it", async () => {
    const deliver = vi.fn();
    const notify = vi.fn();
    const note = vi.fn();
    const delivered = await runAttributionInitCommand({
      commandName: "df-init-tsc",
      directory: dir,
      run: stubRun(() => TSC_VERSION),
      delivery: undefined,
      refresh: false,
      checkAlive: () => {},
      reload: vi.fn(),
      deliver,
      notify,
      note,
      runFlow: async () => ({
        clean: true,
        handoff: true,
        lines: ["no translator is registered for format `tsc` — install and re-run."],
        questions: [],
      }),
    });
    expect(delivered).toBe(true);
    expect(notify).toHaveBeenCalledOnce();
    expect(String(notify.mock.calls[0]?.[0] ?? "")).toContain("no translator is registered");
    expect(deliver).not.toHaveBeenCalled();
    expect(note).toHaveBeenCalledOnce();
  });

  it("notifies a failed refresh trial instead of delivering it", async () => {
    await setupTsconfig();
    await writeFile(
      join(dir, ".dev-framework.yml"),
      [
        "gate:",
        "  attribution:",
        "    findings: true",
        "    check: tsc --noEmit --pretty false",
        "    producer: tsc --noEmit --pretty false",
        "    format: tsc",
        "",
      ].join("\n"),
    );
    const deliver = vi.fn();
    const notify = vi.fn();
    const delivered = await runTscInitCommand({
      directory: dir,
      run: happyRun("garbage"),
      delivery: undefined,
      refresh: true,
      checkAlive: () => {},
      reload: vi.fn(),
      deliver,
      notify,
      note: vi.fn(),
    });
    expect(delivered).toBe(true);
    expect(notify).toHaveBeenCalledOnce();
    expect(String(notify.mock.calls[0]?.[0] ?? "")).toContain("left untouched");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("returns false without delivering when already wired", async () => {
    await setupTsconfig();
    await writeFile(
      join(dir, ".dev-framework.yml"),
      "gate:\n  attribution:\n    findings: true\n    check: old\n",
    );
    const deliver = vi.fn();
    const delivered = await runTscInitCommand({
      directory: dir,
      run: happyRun(TSC_ERROR),
      delivery: undefined,
      refresh: false,
      checkAlive: () => {},
      reload: vi.fn(),
      deliver,
      note: vi.fn(),
    });
    expect(delivered).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("delivers the report and reloads on a fresh wire", async () => {
    await setupTsconfig();
    const reload = vi.fn();
    const deliver = vi.fn();
    const delivered = await runTscInitCommand({
      directory: dir,
      run: happyRun(TSC_ERROR),
      delivery: undefined,
      refresh: false,
      checkAlive: () => {},
      reload,
      deliver,
      note: vi.fn(),
    });
    expect(delivered).toBe(true);
    expect(reload).toHaveBeenCalled();
    expect(String(deliver.mock.calls[0]?.[0] ?? "")).toContain("df-init-tsc:");
  });

  it("warns inside the prompt when reload fails", async () => {
    await setupTsconfig();
    const deliver = vi.fn();
    await runTscInitCommand({
      directory: dir,
      run: happyRun(TSC_ERROR),
      delivery: undefined,
      refresh: false,
      checkAlive: () => {},
      reload: vi.fn(() => {
        throw new Error("bad yaml");
      }),
      deliver,
      note: vi.fn(),
    });
    expect(String(deliver.mock.calls[0]?.[0] ?? "")).toContain("Warning:");
  });
});

describe("runTscInit refresh", () => {
  function wiredYaml(findings: boolean): string {
    return [
      "# keep me",
      "gate:",
      "  attribution:",
      `    findings: ${findings}`,
      "    check: tsc --noEmit --pretty false",
      "    producer: tsc --noEmit --pretty false",
      "    format: tsc",
      "",
    ].join("\n");
  }

  it("reports current without writing when detection matches", async () => {
    await setupTsconfig();
    await writeFile(join(dir, ".dev-framework.yml"), wiredYaml(true));
    const before = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    const outcome = await runTscInit(dir, happyRun(TSC_ERROR), { refresh: true });
    expect(outcome.clean).toBe(true);
    expect(outcome.lines.join("\n")).toContain("already current");
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toBe(before);
  });

  it("rewrites a stale producer, preserving findings and comments", async () => {
    await setupTsconfig();
    await writeFile(
      join(dir, ".dev-framework.yml"),
      wiredYaml(true).replaceAll("tsc --noEmit --pretty false", "tsc --noEmit"),
    );
    const outcome = await runTscInit(dir, happyRun(TSC_ERROR), { refresh: true });
    expect(outcome.clean).toBe(false);
    expect(outcome.lines.join("\n")).toContain("refreshed (check, producer)");
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("--pretty false");
    expect(text).toContain("findings: true");
    expect(text).toContain("# keep me");
  });

  it("leaves the existing block untouched when the trial fails", async () => {
    await setupTsconfig();
    await writeFile(join(dir, ".dev-framework.yml"), wiredYaml(true));
    const outcome = await runTscInit(dir, happyRun("garbage"), { refresh: true });
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(true);
    expect(outcome.lines.join("\n")).toContain("left untouched");
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toBe(wiredYaml(true));
  });

  it("wires an unwired directory like init", async () => {
    await setupTsconfig();
    const outcome = await runTscInit(dir, happyRun(TSC_ERROR), { refresh: true });
    expect(outcome.clean).toBe(false);
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toContain("findings: true");
  });

  it("refuses refresh on a foreign producer's block instead of converting it", async () => {
    await setupTsconfig();
    await writeFile(
      join(dir, ".dev-framework.yml"),
      wiredYaml(true).replaceAll("format: tsc", "format: eslint-json"),
    );
    const before = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    await expect(runTscInit(dir, happyRun(TSC_ERROR), { refresh: true })).rejects.toThrowError(
      "another producer",
    );
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toBe(before);
  });

  it("refuses malformed attribution blocks with a readable error", async () => {
    await setupTsconfig();
    await writeFile(join(dir, ".dev-framework.yml"), "gate:\n  attribution: 42\n");
    await expect(runTscInit(dir, happyRun(TSC_ERROR), { refresh: true })).rejects.toThrowError(
      "gate.attribution is not a mapping",
    );
  });
});
