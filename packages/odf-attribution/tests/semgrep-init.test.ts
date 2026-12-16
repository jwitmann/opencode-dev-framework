import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AttributionError,
  registerFindingTranslator,
} from "opencode-dev-framework/dist/core/attribution.js";
import type { CommandResult, RunCommand } from "opencode-dev-framework/dist/core/host.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translatorRegistered } from "../src/init/attribution-init.js";
import {
  buildSemgrepAttributionPlan,
  checkSemgrepBinary,
  checkSemgrepWirable,
  detectSemgrepRules,
  runSemgrepInit,
  runSemgrepInitCommand,
  scaffoldStarter,
  starterRuleFor,
  trialRunSemgrepProducer,
  writeSemgrepAttribution,
} from "../src/init/semgrep-init.js";
import { SARIF_FORMAT } from "../src/scanners/formats.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "odf-semgrep-init-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function stubRun(handler: (command: string[]) => CommandResult): RunCommand {
  return vi.fn(async (command: string[]) => handler(command));
}

const SEMGREP_VERSION: CommandResult = {
  stdout: "1.189.0",
  stderr: "",
  exitCode: 0,
  timedOut: false,
};

describe("detectSemgrepRules", () => {
  it("returns null when no rules exist", async () => {
    await expect(detectSemgrepRules(dir)).resolves.toBeNull();
  });

  it("prefers .semgrep/ over file names", async () => {
    await mkdir(join(dir, ".semgrep"));
    await writeFile(join(dir, "semgrep.yaml"), "rules: []\n");
    await expect(detectSemgrepRules(dir)).resolves.toBe(".semgrep/");
  });

  it("falls through the lookup order", async () => {
    await writeFile(join(dir, "semgrep.yml"), "rules: []\n");
    await expect(detectSemgrepRules(dir)).resolves.toBe("semgrep.yml");
  });

  it("ignores a .semgrep/ path that is a file, not a directory", async () => {
    await writeFile(join(dir, ".semgrep"), "not a dir\n");
    await writeFile(join(dir, ".semgrep.yaml"), "rules: []\n");
    await expect(detectSemgrepRules(dir)).resolves.toBe(".semgrep.yaml");
  });
});

describe("buildSemgrepAttributionPlan", () => {
  it("builds registry-only commands without a baseline", () => {
    expect(buildSemgrepAttributionPlan(null)).toEqual({
      check: "semgrep scan --error --config auto",
      producer: "semgrep scan --sarif --quiet --config auto",
      format: SARIF_FORMAT,
      rulesSource: null,
    });
  });

  it("layers local rules into both commands without a baseline", () => {
    const plan = buildSemgrepAttributionPlan(".semgrep/");
    expect(plan.check).toBe("semgrep scan --error --config auto --config .semgrep/");
    expect(plan.producer).toBe("semgrep scan --sarif --quiet --config auto --config .semgrep/");
  });

  it("emits single shell-less commands without {files}", () => {
    const plan = buildSemgrepAttributionPlan(".semgrep/");
    for (const command of [plan.check, plan.producer]) {
      expect(command).not.toMatch(/&&|\|\||;/);
      expect(command).not.toContain("{files}");
    }
  });
});

describe("starterRuleFor", () => {
  it("scaffolds python", async () => {
    const starter = await starterRuleFor("python", dir);
    expect(starter).toContain("languages: [python]");
    expect(starter).toContain("pattern: eval(...)");
  });

  it("maps node to typescript when a tsconfig exists", async () => {
    await writeFile(join(dir, "tsconfig.json"), "{}\n");
    await expect(starterRuleFor("node", dir)).resolves.toContain("languages: [typescript]");
  });

  it("maps node to javascript without a tsconfig", async () => {
    await expect(starterRuleFor("node", dir)).resolves.toContain("languages: [javascript]");
  });

  it("returns null for unsupported or unknown languages", async () => {
    await expect(starterRuleFor("go", dir)).resolves.toBeNull();
    await expect(starterRuleFor(null, dir)).resolves.toBeNull();
  });
});

describe("checkSemgrepBinary", () => {
  it("reports the version on success", async () => {
    const run = stubRun(() => SEMGREP_VERSION);
    await expect(checkSemgrepBinary(dir, run)).resolves.toEqual({ ok: true, version: "1.189.0" });
  });

  it("probes in the target directory, not the process cwd", async () => {
    const seen: Array<{ command: string[]; options?: unknown }> = [];
    const run = (async (command: string[], options?: unknown) => {
      seen.push({ command, options });
      return SEMGREP_VERSION;
    }) as RunCommand;
    await checkSemgrepBinary(dir, run);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.command).toEqual(["semgrep", "--version"]);
    expect(seen[0]?.options).toMatchObject({ cwd: dir });
  });

  it("fails closed on spawn errors, timeouts, and nonzero exits", async () => {
    await expect(
      checkSemgrepBinary(
        dir,
        stubRun(() => {
          throw new Error("spawn ENOENT");
        }),
      ),
    ).resolves.toEqual({ ok: false, error: "spawn ENOENT" });
    await expect(
      checkSemgrepBinary(
        dir,
        stubRun(() => ({ ...SEMGREP_VERSION, timedOut: true })),
      ),
    ).resolves.toEqual({ ok: false, error: expect.stringContaining("timed out") });
    await expect(
      checkSemgrepBinary(
        dir,
        stubRun(() => ({ ...SEMGREP_VERSION, exitCode: 1, stderr: "boom" })),
      ),
    ).resolves.toEqual({ ok: false, error: expect.stringContaining("exit 1") });
  });
});

describe("translatorRegistered", () => {
  it("is false for an unknown format", () => {
    expect(translatorRegistered("odf-test-unknown-format")).toBe(false);
  });

  it("is true once a translator is registered, even when it throws", () => {
    // Registered before this block runs: see the sarif stub below.
    expect(translatorRegistered(SARIF_FORMAT)).toBe(true);
  });
});

// Test-double sarif translator: parses canned `{"count": n}` payloads,
// returning what it parses (possibly empty) — the core owns the empty
// error, same as real translators. Registered here (not in a hook) so
// the ordering test above is honest: the "unknown format" assert runs
// before this line executes.
registerFindingTranslator(SARIF_FORMAT, (stdout) => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new AttributionError("Producer stdout is not JSON");
  }
  const count =
    typeof parsed === "object" && parsed !== null && "count" in parsed
      ? (parsed as { count: unknown }).count
      : undefined;
  if (typeof count !== "number" || count < 0) {
    throw new AttributionError("Producer stdout is not JSON");
  }
  return Array.from({ length: count }, (_, i) => ({
    path: "app.py",
    startLine: i + 1,
    endLine: i + 1,
    ruleId: "no-eval",
    message: "eval() is banned here",
  }));
});

describe("trialRunSemgrepProducer", () => {
  const producer = "semgrep scan --sarif --quiet --config auto";

  it("passes on findings and reports the count", async () => {
    const run = stubRun(() => ({ ...SEMGREP_VERSION, stdout: '{"count": 2}' }));
    await expect(trialRunSemgrepProducer(dir, run, producer)).resolves.toMatchObject({
      ok: true,
      findings: 2,
    });
  });

  it("ignores the producer exit code (semgrep exits 1 with findings)", async () => {
    const run = stubRun(() => ({ ...SEMGREP_VERSION, stdout: '{"count": 1}', exitCode: 1 }));
    await expect(trialRunSemgrepProducer(dir, run, producer)).resolves.toMatchObject({ ok: true });
  });

  it("passes with zero findings on a clean tree", async () => {
    const run = stubRun(() => ({ ...SEMGREP_VERSION, stdout: '{"count": 0}' }));
    await expect(trialRunSemgrepProducer(dir, run, producer)).resolves.toMatchObject({
      ok: true,
      findings: 0,
    });
  });

  it("fails on timeouts with the cause in the report", async () => {
    const timedOut = stubRun(() => ({ ...SEMGREP_VERSION, timedOut: true }));
    const failed = await trialRunSemgrepProducer(dir, timedOut, producer);
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("timed out after");
  });

  it("reports cancelled runs so the caller skips all writes", async () => {
    const cancelled = stubRun(() => ({ ...SEMGREP_VERSION, cancelled: true as const }));
    await expect(trialRunSemgrepProducer(dir, cancelled, producer)).resolves.toMatchObject({
      ok: false,
      cancelled: true,
    });
  });

  it("fails on spawn errors and unparseable output", async () => {
    const throwing = stubRun(() => {
      throw new Error("spawn ENOENT");
    });
    await expect(trialRunSemgrepProducer(dir, throwing, producer)).resolves.toMatchObject({
      ok: false,
      findings: null,
    });
    const garbage = stubRun(() => ({ ...SEMGREP_VERSION, stdout: "not json" }));
    const failed = await trialRunSemgrepProducer(dir, garbage, producer);
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("Producer stdout is not JSON");
  });
});

describe("writeSemgrepAttribution", () => {
  const plan = buildSemgrepAttributionPlan(null);

  it("creates a new config with an active block", async () => {
    const result = await writeSemgrepAttribution(dir, plan, { active: true });
    expect(result).toEqual({ action: "created", active: true });
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: true");
    expect(text).toContain(plan.producer);
  });

  it("merges into an existing config without touching other keys", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), "profile: strict\ngate:\n  scope: all\n");
    const result = await writeSemgrepAttribution(dir, plan, { active: true });
    expect(result.action).toBe("merged");
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("profile: strict");
    expect(text).toContain("scope: all");
    expect(text).toContain("findings: true");
  });

  it("writes inert blocks with findings:false and the reason as a comment", async () => {
    await writeSemgrepAttribution(dir, plan, { active: false, reason: "boom" });
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: false");
    expect(text).toContain("# boom");
  });

  it("leaves an existing attribution block untouched", async () => {
    await writeFile(
      join(dir, ".dev-framework.yml"),
      "gate:\n  attribution:\n    findings: true\n    check: old\n",
    );
    await expect(writeSemgrepAttribution(dir, plan, { active: true })).resolves.toEqual({
      action: "skipped-present",
    });
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("check: old");
  });

  it("fails loudly on non-mapping roots and gates", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), "- just\n- a\n- list\n");
    await expect(writeSemgrepAttribution(dir, plan, { active: true })).rejects.toThrowError(
      "root is not a mapping",
    );
    await writeFile(join(dir, ".dev-framework.yml"), "gate: 42\n");
    await expect(writeSemgrepAttribution(dir, plan, { active: true })).rejects.toThrowError(
      "gate: is not a mapping",
    );
  });

  it("refuses flat-shape configs instead of mixing shapes", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), 'test: "npm test"\ngate_run_tests: true\n');
    await expect(writeSemgrepAttribution(dir, plan, { active: true })).rejects.toThrowError(
      "flat shape",
    );
    await expect(checkSemgrepWirable(dir)).rejects.toThrowError("flat shape");
  });

  it("accepts update-only configs as native shape", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), "update:\n  exclude:\n    - dist/**\n");
    await checkSemgrepWirable(dir);
  });

  it("merges .json configs as JSON without comments", async () => {
    await writeFile(join(dir, ".dev-framework.json"), '{"profile": "strict"}');
    const result = await writeSemgrepAttribution(dir, plan, {
      active: false,
      reason: "boom",
    });
    expect(result).toEqual({ action: "merged", active: false });
    const parsed = JSON.parse(await readFile(join(dir, ".dev-framework.json"), "utf8")) as {
      gate: { attribution: { findings: boolean; format: string } };
    };
    expect(parsed.gate.attribution.findings).toBe(false);
    expect(parsed.gate.attribution.format).toBe("sarif");
  });

  it("leaves an existing .json attribution block untouched", async () => {
    await writeFile(
      join(dir, ".dev-framework.json"),
      '{"gate": {"attribution": {"findings": true, "check": "old"}}}',
    );
    await expect(writeSemgrepAttribution(dir, plan, { active: true })).resolves.toEqual({
      action: "skipped-present",
    });
    const text = await readFile(join(dir, ".dev-framework.json"), "utf8");
    expect(text).toContain("old");
  });

  it("rejects non-object .json roots", async () => {
    await writeFile(join(dir, ".dev-framework.json"), "[1, 2]");
    await expect(writeSemgrepAttribution(dir, plan, { active: true })).rejects.toThrowError(
      "root is not an object",
    );
  });

  it("fails loudly on non-mapping .json gates instead of replacing them", async () => {
    await writeFile(join(dir, ".dev-framework.json"), '{"gate": "foo"}');
    await expect(writeSemgrepAttribution(dir, plan, { active: true })).rejects.toThrowError(
      "gate: is not a mapping",
    );
    expect(await readFile(join(dir, ".dev-framework.json"), "utf8")).toBe('{"gate": "foo"}');
  });
});

describe("runSemgrepInit", () => {
  it("writes nothing when semgrep is missing", async () => {
    const run = stubRun(() => {
      throw new Error("spawn ENOENT");
    });
    const outcome = await runSemgrepInit(dir, run);
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(true);
    expect(outcome.lines.join("\n")).toContain("Nothing written");
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("writes nothing when the trial is cancelled", async () => {
    await writeFile(join(dir, "requirements.txt"), "semgrep\n");
    const run = stubRun((command) => {
      if (command[0] === "semgrep" && command[1] === "--version") return SEMGREP_VERSION;
      return { ...SEMGREP_VERSION, cancelled: true as const };
    });
    const outcome = await runSemgrepInit(dir, run);
    expect(outcome.clean).toBe(true);
    expect(outcome.lines.join("\n")).toContain("nothing written");
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("writes nothing on a pre-aborted signal even when the runner reports success", async () => {
    await writeFile(join(dir, "requirements.txt"), "semgrep\n");
    const run = stubRun(() => ({ ...SEMGREP_VERSION, stdout: '{"count": 1}' }));
    const controller = new AbortController();
    controller.abort();
    const outcome = await runSemgrepInit(dir, run, { signal: controller.signal });
    expect(outcome.clean).toBe(true);
    await expect(stat(join(dir, ".dev-framework.yml"))).rejects.toThrow();
  });

  it("wires an active block and starter on the full happy path", async () => {
    await writeFile(join(dir, "requirements.txt"), "semgrep\n");
    const run = stubRun((command) => {
      if (command[0] === "semgrep" && command[1] === "--version") return SEMGREP_VERSION;
      return { ...SEMGREP_VERSION, stdout: '{"count": 1}' };
    });
    const outcome = await runSemgrepInit(dir, run);
    expect(outcome.clean).toBe(false);
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: true");
    expect(text).toContain("--config auto");
    expect(text).not.toContain("baseline-commit");
    const starter = await readFile(join(dir, ".semgrep", "starter.yaml"), "utf8");
    expect(starter).toContain("languages: [python]");
    expect(outcome.questions).toEqual([]);
    expect(outcome.lines.join("\n")).toContain("Baseline: none");
  });

  it("wires an active block on a clean tree (zero findings pass the trial)", async () => {
    await writeFile(join(dir, "requirements.txt"), "semgrep\n");
    const run = stubRun((command) => {
      if (command[0] === "semgrep" && command[1] === "--version") return SEMGREP_VERSION;
      return { ...SEMGREP_VERSION, stdout: '{"count": 0}' };
    });
    const outcome = await runSemgrepInit(dir, run);
    expect(outcome.clean).toBe(false);
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toContain("findings: true");
  });

  it("writes inert when the trial fails and skips the starter", async () => {
    await writeFile(join(dir, "requirements.txt"), "semgrep\n");
    const run = stubRun((command) => {
      if (command[0] === "semgrep" && command[1] === "--version") return SEMGREP_VERSION;
      return { ...SEMGREP_VERSION, stdout: "garbage" };
    });
    const outcome = await runSemgrepInit(dir, run);
    expect(outcome.clean).toBe(false);
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: false");
    await expect(stat(join(dir, ".semgrep"))).rejects.toThrow();
  });

  it("leaves an existing starter.yaml untouched", async () => {
    await mkdir(join(dir, ".semgrep"), { recursive: true });
    await writeFile(join(dir, ".semgrep", "starter.yaml"), "# mine\n");
    const lines = await scaffoldStarter(dir, "python");
    expect(lines.join("\n")).toContain("left untouched");
    const starter = await readFile(join(dir, ".semgrep", "starter.yaml"), "utf8");
    expect(starter).toBe("# mine\n");
  });

  it("degrades a failed starter scaffold to a warning, keeping the wiring", async () => {
    await writeFile(join(dir, "requirements.txt"), "semgrep\n");
    await writeFile(join(dir, ".semgrep"), "a file, not a dir\n");
    const run = stubRun((command) => {
      if (command[0] === "semgrep" && command[1] === "--version") return SEMGREP_VERSION;
      return { ...SEMGREP_VERSION, stdout: '{"count": 1}' };
    });
    const outcome = await runSemgrepInit(dir, run);
    expect(outcome.clean).toBe(false);
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: true");
    expect(outcome.lines.join("\n")).toContain("Starter: skipped (");
  });

  it("throws a readable error on flat-shape configs before the trial", async () => {
    await writeFile(join(dir, "requirements.txt"), "semgrep\n");
    await writeFile(join(dir, ".dev-framework.yml"), 'test: "npm test"\n');
    const run = stubRun((command) => {
      if (command[0] === "semgrep" && command[1] === "--version") return SEMGREP_VERSION;
      return { ...SEMGREP_VERSION, stdout: '{"count": 1}' };
    });
    await expect(runSemgrepInit(dir, run)).rejects.toThrowError("flat shape");
  });
});

describe("runSemgrepInitCommand", () => {
  it("delivers precondition failures instead of staying silent", async () => {
    const run = stubRun(() => {
      throw new Error("spawn ENOENT");
    });
    const deliver = vi.fn();
    const delivered = await runSemgrepInitCommand({
      directory: dir,
      run,
      delivery: undefined,
      refresh: false,
      checkAlive: () => {},
      reload: vi.fn(),
      deliver,
      note: vi.fn(),
    });
    expect(delivered).toBe(true);
    expect(deliver).toHaveBeenCalledOnce();
    expect(String(deliver.mock.calls[0]?.[0] ?? "")).toContain("Nothing written");
  });

  it("returns false without delivering when already wired", async () => {
    await writeFile(
      join(dir, ".dev-framework.yml"),
      "gate:\n  attribution:\n    findings: true\n    check: old\n",
    );
    const run = stubRun((command) => {
      if (command[0] === "semgrep" && command[1] === "--version") return SEMGREP_VERSION;
      return { ...SEMGREP_VERSION, stdout: '{"count": 1}' };
    });
    const deliver = vi.fn();
    const delivered = await runSemgrepInitCommand({
      directory: dir,
      run,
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
    await writeFile(join(dir, "requirements.txt"), "semgrep\n");
    const run = stubRun((command) => {
      if (command[0] === "semgrep" && command[1] === "--version") return SEMGREP_VERSION;
      return { ...SEMGREP_VERSION, stdout: '{"count": 1}' };
    });
    const reload = vi.fn();
    const deliver = vi.fn();
    const delivered = await runSemgrepInitCommand({
      directory: dir,
      run,
      delivery: undefined,
      refresh: false,
      checkAlive: () => {},
      reload,
      deliver,
      note: vi.fn(),
    });
    expect(delivered).toBe(true);
    expect(reload).toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledOnce();
    expect(String(deliver.mock.calls[0]?.[0] ?? "")).toContain("df-init-semgrep:");
  });

  it("warns inside the prompt when reload fails", async () => {
    await writeFile(join(dir, "requirements.txt"), "semgrep\n");
    const run = stubRun((command) => {
      if (command[0] === "semgrep" && command[1] === "--version") return SEMGREP_VERSION;
      return { ...SEMGREP_VERSION, stdout: '{"count": 1}' };
    });
    const deliver = vi.fn();
    await runSemgrepInitCommand({
      directory: dir,
      run,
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

  it("reloads and delivers when refresh rewrites the block", async () => {
    await writeFile(
      join(dir, ".dev-framework.yml"),
      "gate:\n  attribution:\n    findings: true\n    check: semgrep scan --error --baseline-commit v9.9.9 --config auto\n    producer: semgrep scan --sarif --quiet --baseline-commit v9.9.9 --config auto\n    format: sarif\n",
    );
    const run = stubRun((command) => {
      if (command[0] === "semgrep" && command[1] === "--version") return SEMGREP_VERSION;
      return { ...SEMGREP_VERSION, stdout: '{"count": 1}' };
    });
    const reload = vi.fn();
    const deliver = vi.fn();
    const delivered = await runSemgrepInitCommand({
      directory: dir,
      run,
      delivery: undefined,
      refresh: true,
      checkAlive: () => {},
      reload,
      deliver,
      note: vi.fn(),
    });
    expect(delivered).toBe(true);
    expect(reload).toHaveBeenCalled();
    expect(String(deliver.mock.calls[0]?.[0] ?? "")).toContain("refreshed (check, producer)");
  });
});

describe("runSemgrepInit refresh", () => {
  const OLD_CHECK = "semgrep scan --error --config auto";
  const OLD_PRODUCER = "semgrep scan --sarif --quiet --config auto";

  function stubRefresh(trialStdout: string): RunCommand {
    return stubRun((command) => {
      if (command[0] === "semgrep" && command[1] === "--version") return SEMGREP_VERSION;
      return { ...SEMGREP_VERSION, stdout: trialStdout };
    });
  }

  const BASELINE_CHECK = "semgrep scan --error --baseline-commit v1.2.0 --config auto";
  const BASELINE_PRODUCER = "semgrep scan --sarif --quiet --baseline-commit v1.2.0 --config auto";

  function wiredYaml(findings: boolean, check = OLD_CHECK, producer = OLD_PRODUCER): string {
    return [
      "# keep me",
      "profile: standard",
      "gate:",
      "  attribution:",
      `    findings: ${findings}`,
      `    check: ${check}`,
      `    producer: ${producer}`,
      "    format: sarif",
      "",
    ].join("\n");
  }

  it("drops a stale --baseline-commit on refresh, preserving findings and comments", async () => {
    await writeFile(
      join(dir, ".dev-framework.yml"),
      wiredYaml(true, BASELINE_CHECK, BASELINE_PRODUCER),
    );
    const outcome = await runSemgrepInit(dir, stubRefresh('{"count": 1}'), {
      refresh: true,
    });
    expect(outcome.clean).toBe(false);
    expect(outcome.lines.join("\n")).toContain("refreshed (check, producer)");
    expect(outcome.lines.join("\n")).toContain("stays active");
    expect(outcome.lines.join("\n")).toContain("dropped a --baseline-commit scope");
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).not.toContain("--baseline-commit");
    expect(text).toContain("findings: true");
    expect(text).toContain("# keep me");
  });

  it("stays quiet about --baseline-commit on a refresh that strips nothing", async () => {
    await writeFile(
      join(dir, ".dev-framework.yml"),
      wiredYaml(true, "semgrep scan --error --config auto --config .semgrep/rules", OLD_PRODUCER),
    );
    const outcome = await runSemgrepInit(dir, stubRefresh('{"count": 1}'), {
      refresh: true,
    });
    expect(outcome.lines.join("\n")).toContain("refreshed (check)");
    expect(outcome.lines.join("\n")).not.toContain("dropped a --baseline-commit scope");
  });

  it("reports current without writing when detection matches", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), wiredYaml(true));
    const before = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    const outcome = await runSemgrepInit(dir, stubRefresh('{"count": 1}'), {
      refresh: true,
    });
    expect(outcome.clean).toBe(true);
    expect(outcome.lines.join("\n")).toContain("already current");
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toBe(before);
  });

  it("leaves the existing block untouched when the trial fails", async () => {
    const wired = wiredYaml(true, BASELINE_CHECK, BASELINE_PRODUCER);
    await writeFile(join(dir, ".dev-framework.yml"), wired);
    const outcome = await runSemgrepInit(dir, stubRefresh("garbage"), {
      refresh: true,
    });
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(true);
    expect(outcome.lines.join("\n")).toContain("left untouched");
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toBe(wired);
  });

  it("writes nothing on a cancelled trial when the wired block is stale", async () => {
    const wired = wiredYaml(true, BASELINE_CHECK, BASELINE_PRODUCER);
    await writeFile(join(dir, ".dev-framework.yml"), wired);
    const run = stubRun((command) => {
      if (command[0] === "semgrep" && command[1] === "--version") return SEMGREP_VERSION;
      return { ...SEMGREP_VERSION, cancelled: true as const };
    });
    const outcome = await runSemgrepInit(dir, run, { refresh: true });
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(false);
    expect(outcome.lines.join("\n")).toContain("nothing written");
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toBe(wired);
  });

  it("wires an unwired directory like init", async () => {
    const outcome = await runSemgrepInit(dir, stubRefresh('{"count": 1}'), {
      refresh: true,
    });
    expect(outcome.clean).toBe(false);
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toContain("findings: true");
  });

  it("refuses malformed attribution blocks with a readable error", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), "gate:\n  attribution: 42\n");
    await expect(
      runSemgrepInit(dir, stubRefresh('{"count": 1}'), { refresh: true }),
    ).rejects.toThrowError("gate.attribution is not a mapping");
  });

  it("updates .json blocks in place, preserving findings", async () => {
    await writeFile(
      join(dir, ".dev-framework.json"),
      JSON.stringify({
        gate: {
          attribution: {
            findings: true,
            check: BASELINE_CHECK,
            producer: BASELINE_PRODUCER,
            format: "sarif",
          },
        },
      }),
    );
    const outcome = await runSemgrepInit(dir, stubRefresh('{"count": 1}'), {
      refresh: true,
    });
    expect(outcome.lines.join("\n")).toContain("refreshed (check, producer)");
    const parsed = JSON.parse(await readFile(join(dir, ".dev-framework.json"), "utf8")) as {
      gate: { attribution: { findings: boolean; check: string } };
    };
    expect(parsed.gate.attribution.findings).toBe(true);
    expect(parsed.gate.attribution.check).toContain("--config auto");
    expect(parsed.gate.attribution.check).not.toContain("--baseline-commit");
  });

  it("preserves inert state and offers activation when the trial passes", async () => {
    await writeFile(
      join(dir, ".dev-framework.yml"),
      wiredYaml(false, BASELINE_CHECK, BASELINE_PRODUCER),
    );
    const outcome = await runSemgrepInit(dir, stubRefresh('{"count": 1}'), {
      refresh: true,
    });
    expect(outcome.lines.join("\n")).toContain("stays inert");
    expect(outcome.lines.join("\n")).toContain("flip findings: true when ready");
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: false");
    expect(text).not.toContain("--baseline-commit");
  });

  it("names the removal when a wired list entry drops its baseline", async () => {
    await writeFile(
      join(dir, ".dev-framework.yml"),
      [
        "profile: standard",
        "gate:",
        "  attribution:",
        "    - findings: true",
        `      check: ${BASELINE_CHECK}`,
        `      producer: ${BASELINE_PRODUCER}`,
        "      format: sarif",
        "",
      ].join("\n"),
    );
    const outcome = await runSemgrepInit(dir, stubRefresh('{"count": 1}'), {
      refresh: true,
    });
    expect(outcome.clean).toBe(false);
    expect(outcome.lines.join("\n")).toContain("dropped a --baseline-commit scope");
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).not.toContain("--baseline-commit");
    expect(text).toContain("findings: true");
  });
});
