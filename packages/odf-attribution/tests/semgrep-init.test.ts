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
  detectReleaseTag,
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
  it("builds registry-only commands without a tag", () => {
    expect(buildSemgrepAttributionPlan(null, null)).toEqual({
      check: "semgrep scan --error --config auto",
      producer: "semgrep scan --sarif --quiet --config auto",
      format: SARIF_FORMAT,
      rulesSource: null,
      releaseTag: null,
    });
  });

  it("layers local rules and the baseline tag into both commands", () => {
    const plan = buildSemgrepAttributionPlan(".semgrep/", "v1.2.0");
    expect(plan.check).toBe(
      "semgrep scan --error --baseline-commit v1.2.0 --config auto --config .semgrep/",
    );
    expect(plan.producer).toBe(
      "semgrep scan --sarif --quiet --baseline-commit v1.2.0 --config auto --config .semgrep/",
    );
  });

  it("emits single shell-less commands without {files}", () => {
    const plan = buildSemgrepAttributionPlan(".semgrep/", "v1.2.0");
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

describe("detectReleaseTag", () => {
  it("returns the tag and null on any failure", async () => {
    const ok = stubRun(() => ({ ...SEMGREP_VERSION, stdout: "v1.2.0\n" }));
    await expect(detectReleaseTag(dir, ok)).resolves.toBe("v1.2.0");
    const failing = stubRun(() => ({ ...SEMGREP_VERSION, exitCode: 128 }));
    await expect(detectReleaseTag(dir, failing)).resolves.toBeNull();
    const throwing = stubRun(() => {
      throw new Error("no git");
    });
    await expect(detectReleaseTag(dir, throwing)).resolves.toBeNull();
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
  const plan = buildSemgrepAttributionPlan(null, null);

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
      if (command[0] === "git") throw new Error("no tags");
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
    expect(outcome.questions.length).toBeGreaterThan(0);
  });

  it("wires an active block on a clean tree (zero findings pass the trial)", async () => {
    await writeFile(join(dir, "requirements.txt"), "semgrep\n");
    const run = stubRun((command) => {
      if (command[0] === "git") throw new Error("no tags");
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
      if (command[0] === "git") throw new Error("no tags");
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
      if (command[0] === "git") throw new Error("no tags");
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
      if (command[0] === "git") throw new Error("no tags");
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
      if (command[0] === "git") throw new Error("no tags");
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
      if (command[0] === "git") throw new Error("no tags");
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
      "gate:\n  attribution:\n    findings: true\n    check: semgrep scan --error --config auto\n    producer: semgrep scan --sarif --quiet --config auto\n    format: sarif\n",
    );
    const run = stubRun((command) => {
      if (command[0] === "git") return { ...SEMGREP_VERSION, stdout: "v9.9.9" };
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

  function stubRefresh(tag: string | null, trialStdout: string): RunCommand {
    return stubRun((command) => {
      if (command[0] === "semgrep" && command[1] === "--version") return SEMGREP_VERSION;
      if (command[0] === "git") {
        if (tag === null) throw new Error("no tags");
        return { ...SEMGREP_VERSION, stdout: tag };
      }
      return { ...SEMGREP_VERSION, stdout: trialStdout };
    });
  }

  function wiredYaml(findings: boolean): string {
    return [
      "# keep me",
      "profile: standard",
      "gate:",
      "  attribution:",
      `    findings: ${findings}`,
      `    check: ${OLD_CHECK}`,
      `    producer: ${OLD_PRODUCER}`,
      "    format: sarif",
      "",
    ].join("\n");
  }

  it("rewrites stale check/producer when a tag appears, preserving findings and comments", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), wiredYaml(true));
    const outcome = await runSemgrepInit(dir, stubRefresh("v1.2.0", '{"count": 1}'), {
      refresh: true,
    });
    expect(outcome.clean).toBe(false);
    expect(outcome.lines.join("\n")).toContain("refreshed (check, producer)");
    expect(outcome.lines.join("\n")).toContain("stays active");
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("--baseline-commit v1.2.0");
    expect(text).toContain("findings: true");
    expect(text).toContain("# keep me");
  });

  it("reports current without writing when detection matches", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), wiredYaml(true));
    const before = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    const outcome = await runSemgrepInit(dir, stubRefresh(null, '{"count": 1}'), {
      refresh: true,
    });
    expect(outcome.clean).toBe(true);
    expect(outcome.lines.join("\n")).toContain("already current");
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toBe(before);
  });

  it("leaves the existing block untouched when the trial fails", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), wiredYaml(true));
    const outcome = await runSemgrepInit(dir, stubRefresh("v1.2.0", "garbage"), {
      refresh: true,
    });
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(true);
    expect(outcome.lines.join("\n")).toContain("left untouched");
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toBe(wiredYaml(true));
  });

  it("writes nothing on a cancelled trial even when a tag appeared", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), wiredYaml(true));
    const run = stubRun((command) => {
      if (command[0] === "semgrep" && command[1] === "--version") return SEMGREP_VERSION;
      if (command[0] === "git") return { ...SEMGREP_VERSION, stdout: "v4.0.0" };
      return { ...SEMGREP_VERSION, cancelled: true as const };
    });
    const outcome = await runSemgrepInit(dir, run, { refresh: true });
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(false);
    expect(outcome.lines.join("\n")).toContain("nothing written");
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toBe(wiredYaml(true));
  });

  it("wires an unwired directory like init", async () => {
    const outcome = await runSemgrepInit(dir, stubRefresh(null, '{"count": 1}'), {
      refresh: true,
    });
    expect(outcome.clean).toBe(false);
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toContain("findings: true");
  });

  it("refuses malformed attribution blocks with a readable error", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), "gate:\n  attribution: 42\n");
    await expect(
      runSemgrepInit(dir, stubRefresh(null, '{"count": 1}'), { refresh: true }),
    ).rejects.toThrowError("gate.attribution is not a mapping");
  });

  it("updates .json blocks in place, preserving findings", async () => {
    await writeFile(
      join(dir, ".dev-framework.json"),
      JSON.stringify({
        gate: {
          attribution: {
            findings: true,
            check: OLD_CHECK,
            producer: OLD_PRODUCER,
            format: "sarif",
          },
        },
      }),
    );
    const outcome = await runSemgrepInit(dir, stubRefresh("v2.0.0", '{"count": 1}'), {
      refresh: true,
    });
    expect(outcome.lines.join("\n")).toContain("refreshed (check, producer)");
    const parsed = JSON.parse(await readFile(join(dir, ".dev-framework.json"), "utf8")) as {
      gate: { attribution: { findings: boolean; check: string } };
    };
    expect(parsed.gate.attribution.findings).toBe(true);
    expect(parsed.gate.attribution.check).toContain("--baseline-commit v2.0.0");
  });

  it("preserves inert state and offers activation when the trial passes", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), wiredYaml(false));
    const outcome = await runSemgrepInit(dir, stubRefresh("v3.0.0", '{"count": 1}'), {
      refresh: true,
    });
    expect(outcome.lines.join("\n")).toContain("stays inert");
    expect(outcome.lines.join("\n")).toContain("flip findings: true when ready");
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("findings: false");
    expect(text).toContain("--baseline-commit v3.0.0");
  });
});
