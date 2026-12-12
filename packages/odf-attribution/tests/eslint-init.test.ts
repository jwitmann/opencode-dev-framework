import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AttributionError,
  registerFindingTranslator,
} from "opencode-dev-framework/dist/core/attribution.js";
import type { CommandResult, RunCommand } from "opencode-dev-framework/dist/core/host.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildEslintAttributionPlan,
  checkEslintBinary,
  checkEslintWirable,
  detectEslintConfig,
  readEslintAttribution,
  refreshEslintAttribution,
  runEslintInit,
  runEslintInitCommand,
  trialRunEslintProducer,
  writeEslintAttribution,
} from "../src/init/eslint-init.js";
import { ESLINT_JSON_FORMAT } from "../src/scanners/formats.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "odf-eslint-init-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function stubRun(handler: (command: string[]) => CommandResult): RunCommand {
  return vi.fn(async (command: string[]) => handler(command));
}

const ESLINT_VERSION: CommandResult = {
  stdout: "v9.39.1",
  stderr: "",
  exitCode: 0,
  timedOut: false,
};

const ESLINT_FINDING =
  '[{"filePath":"app.js","messages":[{"ruleId":"no-eval","message":"eval can be harmful.","line":5,"column":12}]}]';

describe("detectEslintConfig", () => {
  it("returns null when no config exists", async () => {
    await expect(detectEslintConfig(dir)).resolves.toBeNull();
  });

  it("detects a flat eslint.config.js", async () => {
    await writeFile(join(dir, "eslint.config.js"), "export default [];\n");
    await expect(detectEslintConfig(dir)).resolves.toEqual({
      file: "eslint.config.js",
      kind: "flat",
    });
  });

  it("detects a flat eslint.config.mjs", async () => {
    await writeFile(join(dir, "eslint.config.mjs"), "export default [];\n");
    await expect(detectEslintConfig(dir)).resolves.toEqual({
      file: "eslint.config.mjs",
      kind: "flat",
    });
  });

  it("detects a flat eslint.config.ts", async () => {
    await writeFile(join(dir, "eslint.config.ts"), "export default [];\n");
    await expect(detectEslintConfig(dir)).resolves.toEqual({
      file: "eslint.config.ts",
      kind: "flat",
    });
  });

  it("detects a legacy .eslintrc.json", async () => {
    await writeFile(join(dir, ".eslintrc.json"), "{}\n");
    await expect(detectEslintConfig(dir)).resolves.toEqual({
      file: ".eslintrc.json",
      kind: "legacy",
    });
  });

  it("prefers flat config over legacy eslintrc", async () => {
    await writeFile(join(dir, "eslint.config.js"), "export default [];\n");
    await writeFile(join(dir, ".eslintrc.json"), "{}\n");
    await expect(detectEslintConfig(dir)).resolves.toMatchObject({ kind: "flat" });
  });

  it("reads a package.json eslintConfig key as legacy", async () => {
    await writeFile(join(dir, "package.json"), '{"eslintConfig": {}}\n');
    await expect(detectEslintConfig(dir)).resolves.toEqual({
      file: "package.json (eslintConfig)",
      kind: "legacy",
    });
  });

  it("ignores a null package.json eslintConfig key", async () => {
    await writeFile(join(dir, "package.json"), '{"eslintConfig": null}\n');
    await expect(detectEslintConfig(dir)).resolves.toBeNull();
  });

  it("ignores a broken package.json without config files", async () => {
    await writeFile(join(dir, "package.json"), "not json\n");
    await expect(detectEslintConfig(dir)).resolves.toBeNull();
  });

  it("ignores a config path that is a directory", async () => {
    await mkdir(join(dir, "eslint.config.js"));
    await expect(detectEslintConfig(dir)).resolves.toBeNull();
  });
});

describe("buildEslintAttributionPlan", () => {
  it("wires a failing check and a JSON producer, no baseline", async () => {
    expect(buildEslintAttributionPlan("eslint")).toEqual({
      check: "eslint --max-warnings 0 .",
      producer: "eslint --format json .",
      format: ESLINT_JSON_FORMAT,
    });
  });

  it("carries a project-local prefix into both commands", async () => {
    const plan = buildEslintAttributionPlan("npx --no-install eslint");
    expect(plan.check).toBe("npx --no-install eslint --max-warnings 0 .");
    expect(plan.producer).toBe("npx --no-install eslint --format json .");
  });

  it("emits single shell-less commands without {files}", async () => {
    for (const plan of [
      buildEslintAttributionPlan("eslint"),
      buildEslintAttributionPlan("npx eslint"),
    ]) {
      for (const command of [plan.check, plan.producer]) {
        expect(command).not.toMatch(/&&|\|\||;/);
        expect(command).not.toContain("{files}");
      }
    }
  });
});

describe("checkEslintBinary", () => {
  it("prefers a global eslint", async () => {
    const run = stubRun(() => ESLINT_VERSION);
    await expect(checkEslintBinary(dir, run)).resolves.toEqual({
      ok: true,
      prefix: "eslint",
      version: "v9.39.1",
    });
  });

  it("probes in the target directory, not the process cwd", async () => {
    const seen: Array<{ command: string[]; options?: unknown }> = [];
    const run = (async (command: string[], options?: unknown) => {
      seen.push({ command, options });
      return ESLINT_VERSION;
    }) as unknown as RunCommand;
    await checkEslintBinary(dir, run);
    expect(seen.length).toBeGreaterThan(0);
    for (const probe of seen) {
      expect(probe.options).toMatchObject({ cwd: dir });
    }
  });

  it("falls back to npx for project-local installs", async () => {
    const run = stubRun((command) =>
      command[0] === "eslint" ? { ...ESLINT_VERSION, exitCode: 127 } : ESLINT_VERSION,
    );
    await expect(checkEslintBinary(dir, run)).resolves.toEqual({
      ok: true,
      prefix: "npx --no-install eslint",
      version: "v9.39.1",
    });
  });

  it("fails closed when neither resolves, naming both attempts", async () => {
    await expect(
      checkEslintBinary(
        dir,
        stubRun(() => {
          throw new Error("spawn ENOENT");
        }),
      ),
    ).resolves.toMatchObject({ ok: false, error: expect.stringContaining("spawn ENOENT") });
    await expect(
      checkEslintBinary(
        dir,
        stubRun(() => ({ ...ESLINT_VERSION, exitCode: 1, stderr: "boom" })),
      ),
    ).resolves.toMatchObject({ ok: false, error: expect.stringContaining("exit 1") });
  });
});

describe("translatorRegistered", () => {
  it("is true for the stub eslint-json translator registered below", async () => {
    const { translatorRegistered } = await import("../src/init/attribution-init.js");
    expect(translatorRegistered("odf-test-unknown-eslint-format")).toBe(false);
    expect(translatorRegistered(ESLINT_JSON_FORMAT)).toBe(true);
  });
});

// Test-double eslint-json translator: counts messages across the file
// array, throws on unparseable output, treats an empty array as clean
// (EmptyFindingsError). Registered here so the probe above is honest
// about ordering.
registerFindingTranslator(ESLINT_JSON_FORMAT, (stdout) => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new AttributionError("Producer stdout is not JSON");
  }
  if (!Array.isArray(parsed)) throw new AttributionError("ESLint JSON is not an array");
  return parsed.flatMap((file) => {
    const entry = file as { filePath?: unknown; messages?: unknown };
    if (typeof entry.filePath !== "string" || !Array.isArray(entry.messages)) {
      throw new AttributionError("ESLint result missing filePath or messages");
    }
    return entry.messages.map((message) => {
      const item = message as { ruleId?: unknown; message?: unknown; line?: unknown };
      if (
        typeof item.ruleId !== "string" ||
        typeof item.message !== "string" ||
        typeof item.line !== "number"
      ) {
        throw new AttributionError("ESLint message missing ruleId, message, or line");
      }
      return {
        path: entry.filePath,
        startLine: item.line,
        endLine: item.line,
        ruleId: item.ruleId,
        message: item.message,
      };
    });
  });
});

describe("trialRunEslintProducer", () => {
  const producer = "eslint --format json .";

  it("passes on findings and reports the count", async () => {
    const run = stubRun(() => ({
      ...ESLINT_VERSION,
      stdout: `[${ESLINT_FINDING.slice(1, -1)},${ESLINT_FINDING.slice(1, -1)}]`,
    }));
    await expect(trialRunEslintProducer(dir, run, producer)).resolves.toMatchObject({
      ok: true,
      findings: 2,
    });
  });

  it("ignores the producer exit code (eslint exits nonzero with findings)", async () => {
    const run = stubRun(() => ({ ...ESLINT_VERSION, stdout: ESLINT_FINDING, exitCode: 1 }));
    await expect(trialRunEslintProducer(dir, run, producer)).resolves.toMatchObject({ ok: true });
  });

  it("passes with zero findings on a clean tree", async () => {
    const run = stubRun(() => ({ ...ESLINT_VERSION, stdout: "[]" }));
    await expect(trialRunEslintProducer(dir, run, producer)).resolves.toMatchObject({
      ok: true,
      findings: 0,
    });
  });

  it("fails on timeouts with the cause in the report", async () => {
    const timedOut = stubRun(() => ({ ...ESLINT_VERSION, timedOut: true }));
    const failed = await trialRunEslintProducer(dir, timedOut, producer);
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("timed out after");
  });

  it("reports cancelled runs so the caller skips all writes", async () => {
    const cancelled = stubRun(() => ({ ...ESLINT_VERSION, cancelled: true as const }));
    await expect(trialRunEslintProducer(dir, cancelled, producer)).resolves.toMatchObject({
      ok: false,
      cancelled: true,
    });
  });

  it("fails on spawn errors and unparseable output", async () => {
    const throwing = stubRun(() => {
      throw new Error("spawn ENOENT");
    });
    await expect(trialRunEslintProducer(dir, throwing, producer)).resolves.toMatchObject({
      ok: false,
      findings: null,
    });
    const garbage = stubRun(() => ({ ...ESLINT_VERSION, stdout: "not json" }));
    const failed = await trialRunEslintProducer(dir, garbage, producer);
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("not JSON");
  });
});

describe("writeEslintAttribution", () => {
  const plan = buildEslintAttributionPlan("eslint");

  it("creates a new config with an active block", async () => {
    const result = await writeEslintAttribution(dir, plan, { active: true });
    expect(result).toEqual({ action: "created", active: true });
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: true");
    expect(text).toContain(plan.producer);
    expect(text).toContain("format: eslint-json");
  });

  it("writes inert blocks naming eslint in the reason comment", async () => {
    await writeEslintAttribution(dir, plan, { active: false, reason: "boom" });
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: false");
    expect(text).toContain("# boom");
  });

  it("leaves an existing attribution block untouched", async () => {
    await writeFile(
      join(dir, ".dev-framework.yml"),
      "gate:\n  attribution:\n    findings: true\n    check: old\n",
    );
    await expect(writeEslintAttribution(dir, plan, { active: true })).resolves.toEqual({
      action: "skipped-present",
    });
  });

  it("fails loudly with eslint wording on shape errors", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), "gate: 42\n");
    await expect(writeEslintAttribution(dir, plan, { active: true })).rejects.toThrowError(
      "Cannot wire eslint attribution",
    );
    await writeFile(join(dir, ".dev-framework.yml"), 'test: "npm test"\n');
    await expect(checkEslintWirable(dir)).rejects.toThrowError("Cannot wire eslint attribution");
  });

  it("round-trips through the reader and refresher", async () => {
    await writeEslintAttribution(dir, plan, { active: true });
    const state = await readEslintAttribution(dir);
    expect(state).toMatchObject({ findings: true, format: "eslint-json" });
    if (state === undefined) throw new Error("expected a wired block");
    const refreshed = await refreshEslintAttribution(state, { ...plan, check: "other" });
    expect(refreshed).toEqual({ action: "updated", changes: ["check"] });
    expect(await readEslintAttribution(dir)).toMatchObject({ check: "other", findings: true });
  });
});

function happyRun(trialStdout: string): RunCommand {
  return stubRun((command) => {
    if (command[0] === "eslint" && command[1] === "--version") return ESLINT_VERSION;
    if (command[0] === "npx") return ESLINT_VERSION;
    return { ...ESLINT_VERSION, stdout: trialStdout };
  });
}

async function setupEslint(withLint?: string): Promise<void> {
  await writeFile(join(dir, "eslint.config.js"), "export default [];\n");
  if (withLint !== undefined) {
    await writeFile(join(dir, ".dev-framework.yml"), `commands:\n  lint: "${withLint}"\n`);
  }
}

describe("runEslintInit", () => {
  it("writes nothing without an ESLint config", async () => {
    const outcome = await runEslintInit(dir, happyRun(ESLINT_FINDING));
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(true);
    expect(outcome.lines.join("\n")).toContain("no ESLint config");
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("writes nothing when eslint is missing, with install guidance", async () => {
    await writeFile(join(dir, "eslint.config.js"), "export default [];\n");
    const outcome = await runEslintInit(
      dir,
      stubRun(() => {
        throw new Error("spawn ENOENT");
      }),
    );
    expect(outcome.clean).toBe(true);
    expect(outcome.lines.join("\n")).toContain("npm i -D eslint");
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("wires an active block on the happy path", async () => {
    await setupEslint();
    const outcome = await runEslintInit(dir, happyRun(ESLINT_FINDING));
    expect(outcome.clean).toBe(false);
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: true");
    expect(text).toContain("eslint --format json .");
    expect(text).toContain("eslint --max-warnings 0 .");
    expect(text).toContain("format: eslint-json");
    // No plain lint step — no wiring-rule question.
    expect(outcome.questions).toHaveLength(0);
  });

  it("names the flat config in the report", async () => {
    await setupEslint();
    const outcome = await runEslintInit(dir, happyRun(ESLINT_FINDING));
    expect(outcome.lines.join("\n")).toContain("flat config eslint.config.js");
  });

  it("asks the wiring-rule question when commands.lint runs eslint", async () => {
    await setupEslint("npx eslint {file}");
    const outcome = await runEslintInit(dir, happyRun(ESLINT_FINDING));
    expect(outcome.clean).toBe(false);
    expect(outcome.questions.join("\n")).toContain("commands.lint still runs eslint");
  });

  it("wires an active block on a clean tree (zero findings pass the trial)", async () => {
    await setupEslint();
    const outcome = await runEslintInit(dir, happyRun("[]"));
    expect(outcome.clean).toBe(false);
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toContain("findings: true");
  });

  it("wires through the npx prefix when only a local eslint exists", async () => {
    await setupEslint();
    const run = stubRun((command) => {
      if (command[0] === "eslint" && command[1] === "--version") {
        return { ...ESLINT_VERSION, exitCode: 127 };
      }
      if (command[0] === "npx") return ESLINT_VERSION;
      return { ...ESLINT_VERSION, stdout: ESLINT_FINDING };
    });
    const outcome = await runEslintInit(dir, run);
    expect(outcome.clean).toBe(false);
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toContain(
      "npx --no-install eslint --format json .",
    );
  });

  it("writes inert when the trial fails", async () => {
    await setupEslint();
    const outcome = await runEslintInit(dir, happyRun("not json"));
    expect(outcome.clean).toBe(false);
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: false");
  });

  it("writes nothing on a cancelled trial", async () => {
    await setupEslint();
    const run = stubRun((command) => {
      if (command[0] === "eslint" && command[1] === "--version") return ESLINT_VERSION;
      return { ...ESLINT_VERSION, cancelled: true as const };
    });
    const outcome = await runEslintInit(dir, run);
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(false);
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("writes nothing on a pre-aborted signal even when the runner reports success", async () => {
    await setupEslint();
    const controller = new AbortController();
    controller.abort();
    const outcome = await runEslintInit(dir, happyRun(ESLINT_FINDING), {
      signal: controller.signal,
    });
    expect(outcome.clean).toBe(true);
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("reports a missing translator through a fresh registry instead of writing", async () => {
    await setupEslint();
    // Fresh module graph: the stub translator registered at this file's
    // import time lives in the original registry, so the re-imported
    // flow sees no translator — the branch no stubbed test can reach.
    vi.resetModules();
    const fresh = await import("../src/init/eslint-init.js");
    const outcome = await fresh.runEslintInit(dir, happyRun(ESLINT_FINDING));
    expect(outcome.clean).toBe(true);
    expect(outcome.lines.join("\n")).toContain("no translator is registered");
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("throws a readable error on flat-shape configs before the trial", async () => {
    await setupEslint();
    await writeFile(join(dir, ".dev-framework.yml"), 'test: "npm test"\n');
    const run = stubRun((command) => {
      if (command[0] === "eslint") return ESLINT_VERSION;
      return { ...ESLINT_VERSION, stdout: ESLINT_FINDING };
    });
    await expect(runEslintInit(dir, run)).rejects.toThrowError("flat shape");
  });
});

describe("runEslintInitCommand", () => {
  it("delivers precondition failures instead of staying silent", async () => {
    const deliver = vi.fn();
    const delivered = await runEslintInitCommand({
      directory: dir,
      run: stubRun(() => ESLINT_VERSION),
      delivery: undefined,
      refresh: false,
      checkAlive: () => {},
      reload: vi.fn(),
      deliver,
      note: vi.fn(),
    });
    expect(delivered).toBe(true);
    expect(deliver).toHaveBeenCalledOnce();
    expect(String(deliver.mock.calls[0]?.[0] ?? "")).toContain("df-init-eslint:");
  });

  it("returns false without delivering when already wired", async () => {
    await setupEslint();
    await writeFile(
      join(dir, ".dev-framework.yml"),
      "gate:\n  attribution:\n    findings: true\n    check: old\n",
    );
    const deliver = vi.fn();
    const delivered = await runEslintInitCommand({
      directory: dir,
      run: happyRun(ESLINT_FINDING),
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
    await setupEslint();
    const reload = vi.fn();
    const deliver = vi.fn();
    const delivered = await runEslintInitCommand({
      directory: dir,
      run: happyRun(ESLINT_FINDING),
      delivery: undefined,
      refresh: false,
      checkAlive: () => {},
      reload,
      deliver,
      note: vi.fn(),
    });
    expect(delivered).toBe(true);
    expect(reload).toHaveBeenCalled();
    expect(String(deliver.mock.calls[0]?.[0] ?? "")).toContain("df-init-eslint:");
  });

  it("warns inside the prompt when reload fails", async () => {
    await setupEslint();
    const deliver = vi.fn();
    await runEslintInitCommand({
      directory: dir,
      run: happyRun(ESLINT_FINDING),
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

describe("runEslintInit refresh", () => {
  function wiredYaml(findings: boolean): string {
    return [
      "# keep me",
      "gate:",
      "  attribution:",
      `    findings: ${findings}`,
      "    check: eslint --max-warnings 0 .",
      "    producer: eslint --format json .",
      "    format: eslint-json",
      "",
    ].join("\n");
  }

  it("reports current without writing when detection matches", async () => {
    await setupEslint();
    await writeFile(join(dir, ".dev-framework.yml"), wiredYaml(true));
    const before = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    const outcome = await runEslintInit(dir, happyRun(ESLINT_FINDING), { refresh: true });
    expect(outcome.clean).toBe(true);
    expect(outcome.lines.join("\n")).toContain("already current");
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toBe(before);
  });

  it("rewrites a stale producer, preserving findings and comments", async () => {
    await setupEslint();
    await writeFile(
      join(dir, ".dev-framework.yml"),
      wiredYaml(true).replaceAll("eslint --", "eslint --old-"),
    );
    const outcome = await runEslintInit(dir, happyRun(ESLINT_FINDING), { refresh: true });
    expect(outcome.clean).toBe(false);
    expect(outcome.lines.join("\n")).toContain("refreshed (check, producer)");
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("--format json");
    expect(text).toContain("findings: true");
    expect(text).toContain("# keep me");
  });

  it("leaves the existing block untouched when the trial fails", async () => {
    await setupEslint();
    await writeFile(join(dir, ".dev-framework.yml"), wiredYaml(true));
    const outcome = await runEslintInit(dir, happyRun("garbage"), { refresh: true });
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(true);
    expect(outcome.lines.join("\n")).toContain("left untouched");
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toBe(wiredYaml(true));
  });

  it("wires an unwired directory like init", async () => {
    await setupEslint();
    const outcome = await runEslintInit(dir, happyRun(ESLINT_FINDING), { refresh: true });
    expect(outcome.clean).toBe(false);
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toContain("findings: true");
  });

  it("refuses malformed attribution blocks with a readable error", async () => {
    await setupEslint();
    await writeFile(join(dir, ".dev-framework.yml"), "gate:\n  attribution: 42\n");
    await expect(
      runEslintInit(dir, happyRun(ESLINT_FINDING), { refresh: true }),
    ).rejects.toThrowError("gate.attribution is not a mapping");
  });
});
