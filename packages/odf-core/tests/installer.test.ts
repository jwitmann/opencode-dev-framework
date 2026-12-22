import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearConfigCache, loadConfig } from "../src/core/config";
import type { CommandResult, RunCommand, RunCommandOptions } from "../src/core/host";
import type { TrialRunResult } from "../src/core/installer";
import {
  BASELINE_GITIGNORE,
  buildWizardBrief,
  ensureBaselineGitignore,
  formatTrialRun,
  formatWizardBrief,
  frameworkHygieneStatus,
  installTemplates,
  listMakefileTargets,
  listTemplateFiles,
  mirrorSkillsToDsh,
  printBaseline,
  pruneBaseline,
  statusTemplates,
  storeGateIgnores,
  trialRunDetectedCommands,
  writeBaseline,
  writeDetectedConfig,
} from "../src/core/installer";
import { expectGolden } from "./snapshot";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "odf-installer-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("listTemplateFiles", () => {
  it("returns the bundled template files", async () => {
    const files = await listTemplateFiles();
    expect(files).not.toContain(".opencode-dev-framework.yml");
    expect(files).toContain(".opencode/agents/test-grounder.md");
    expect(files).toContain(".opencode/agents/style-enforcer.md");
    expect(files).toContain(".opencode/agents/code-reviewer.md");
    expect(files).toContain(".opencode/skills/peer-review/SKILL.md");
    expect(files).toContain(".opencode/skills/code-review/SKILL.md");
  });
});

describe("installTemplates", () => {
  it("creates all templates in an empty directory", async () => {
    const result = await installTemplates(dir, { skipExisting: true });
    expect(result.created.length).toBeGreaterThan(0);
    expect(result.skipped).toEqual([]);
    expect(result.overwritten).toEqual([]);
    expect(result.created).not.toContain(".opencode-dev-framework.yml");
  });

  it("skips existing files when skipExisting is true", async () => {
    await installTemplates(dir, { skipExisting: true });
    const result = await installTemplates(dir, { skipExisting: true });
    expect(result.created).toEqual([]);
    expect(result.skipped.length).toBeGreaterThan(0);
    expect(result.overwritten).toEqual([]);
  });

  it("overwrites existing files when overwriteExisting is true", async () => {
    await installTemplates(dir, { skipExisting: true });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, ".opencode/agents/test-grounder.md"), "custom", "utf8");
    const result = await installTemplates(dir, { overwriteExisting: true });
    expect(result.overwritten).toContain(".opencode/agents/test-grounder.md");
  });

  it("applies an 'overwrite-all' prompt answer to subsequent files", async () => {
    await installTemplates(dir, { skipExisting: true });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(dir, ".opencode/agents/test-grounder.md"),
      "---\ndescription: custom\n---\ncustom body\n",
      "utf8",
    );
    await writeFile(join(dir, ".opencode/agents/style-enforcer.md"), "custom", "utf8");

    let promptCalls = 0;
    const result = await installTemplates(dir, {
      prompt: async () => {
        promptCalls += 1;
        return "overwrite-all";
      },
    });

    expect(promptCalls).toBe(1);
    expect(result.overwritten).toContain(".opencode/agents/test-grounder.md");
    expect(result.overwritten).toContain(".opencode/agents/style-enforcer.md");
  });
});

describe("writeDetectedConfig", () => {
  it("creates a config file for an empty project", async () => {
    const result = await writeDetectedConfig(dir, { skipExisting: true });
    expect(result.action).toBe("created");
    const { readFile } = await import("node:fs/promises");
    const content = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(content).toContain("profile: standard");
    expect(content).toContain("protect:");
    expect(content).toContain("# findings_budget: 10");
  });

  it("detects Go tooling when go.mod is present", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, "go.mod"), "module example.com/foo\n", "utf8");
    const result = await writeDetectedConfig(dir, { skipExisting: true });
    expect(result.action).toBe("created");
    const { readFile } = await import("node:fs/promises");
    const content = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(content).toContain("test: go test ./...");
    expect(content).toContain("typecheck: go build ./...");
    expect(content).toContain("lint: golangci-lint run {dir}");
  });

  it("skips an existing config when skipExisting is true", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, ".opencode-dev-framework.yml"), "profile: strict\n", "utf8");
    const result = await writeDetectedConfig(dir, { skipExisting: true });
    expect(result.action).toBe("skipped");
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(dir, ".dev-framework.yml"))).toBe(false);
  });

  it("overwrites an existing config when overwriteExisting is true", async () => {
    const { writeFile, readFile } = await import("node:fs/promises");
    await writeFile(join(dir, ".opencode-dev-framework.yml"), "profile: strict\n", "utf8");
    const result = await writeDetectedConfig(dir, { overwriteExisting: true });
    expect(result.action).toBe("overwritten");
    const content = await readFile(join(dir, ".opencode-dev-framework.yml"), "utf8");
    expect(content).toContain("profile: standard");
  });
});

describe("mirrorSkillsToDsh", () => {
  it("mirrors every bundled skill into the host-scanned root", async () => {
    const result = await mirrorSkillsToDsh(dir, ".dsh/skills", { skipExisting: true });
    for (const name of [
      "code-review",
      "ground-in-tests",
      "guide-to-rules",
      "match-patterns",
      "peer-review",
      "project-config",
    ]) {
      expect(result.created).toContain(`.dsh/skills/${name}/SKILL.md`);
    }
    expect(result.created).toHaveLength(6);
    expect(result.skipped).toEqual([]);
    expect(result.overwritten).toEqual([]);
  });

  it("skips identical mirrors on re-run", async () => {
    await mirrorSkillsToDsh(dir, ".dsh/skills", { skipExisting: true });
    const result = await mirrorSkillsToDsh(dir, ".dsh/skills", { skipExisting: true });
    expect(result.created).toEqual([]);
    expect(result.skipped.length).toBeGreaterThan(0);
    expect(result.overwritten).toEqual([]);
  });

  it("preserves user-edited mirrors unless overwriteExisting", async () => {
    await mirrorSkillsToDsh(dir, ".dsh/skills", { skipExisting: true });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, ".dsh/skills/peer-review/SKILL.md"), "custom", "utf8");
    const skipped = await mirrorSkillsToDsh(dir, ".dsh/skills", { skipExisting: true });
    expect(skipped.overwritten).toEqual([]);
    expect(skipped.skipped).toContain(".dsh/skills/peer-review/SKILL.md");
    const overwritten = await mirrorSkillsToDsh(dir, ".dsh/skills", { overwriteExisting: true });
    expect(overwritten.overwritten).toContain(".dsh/skills/peer-review/SKILL.md");
  });

  it("leaves the template drift check untouched (mirrors are not templates)", async () => {
    await mirrorSkillsToDsh(dir, ".dsh/skills", { skipExisting: true });
    const status = await statusTemplates(dir);
    expect(status.missing.length).toBeGreaterThan(0);
  });
});

describe("statusTemplates", () => {
  it("reports missing files in an empty directory", async () => {
    const status = await statusTemplates(dir);
    expect(status.missing.length).toBeGreaterThan(0);
    expect(status.present).toEqual([]);
    expect(status.different).toEqual([]);
  });

  it("reports present files after install", async () => {
    await installTemplates(dir, { skipExisting: true });
    const status = await statusTemplates(dir);
    expect(status.missing).toEqual([]);
    expect(status.present.length).toBeGreaterThan(0);
    expect(status.different).toEqual([]);
  });
});

describe("trialRunDetectedCommands (Phase 15)", () => {
  const ok: CommandResult = { stdout: "", stderr: "", exitCode: 0, timedOut: false };
  const fail: CommandResult = { stdout: "", stderr: "", exitCode: 1, timedOut: false };

  function stubRun(results: Record<string, CommandResult>): {
    run: RunCommand;
    calls: string[][];
  } {
    const calls: string[][] = [];
    const run: RunCommand = async (command) => {
      calls.push(command);
      return results[command[0]] ?? ok;
    };
    return { run, calls };
  }

  it("reports PASS per command with the command echoed", async () => {
    const { run, calls } = stubRun({});
    const results = await trialRunDetectedCommands(
      dir,
      { test: "npm test", typecheck: "true" },
      run,
    );
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ name: "test", command: "npm test", ok: true, exitCode: 0 });
    expect(results[1]).toMatchObject({ name: "typecheck", command: "true", ok: true });
    expect(calls).toEqual([["npm", "test"], ["true"]]);
    const lines = formatTrialRun(results);
    expect(lines[1]).toContain("test (npm test): PASS");
    expect(lines[2]).toContain("typecheck (true): PASS");
  });

  it("stamps trials with a fresh completion time and tells the agent not to re-run a PASS", async () => {
    const before = Date.now();
    const { run } = stubRun({});
    const results = await trialRunDetectedCommands(dir, { test: "npm test" }, run);
    expect(results[0].ranAt).toBeGreaterThanOrEqual(before);
    expect(results[0].ranAt).toBeLessThanOrEqual(Date.now());
    const lines = formatTrialRun(results);
    expect(lines[1]).toContain("ran 0s ago");
    expect(lines[1]).toContain("do not re-run the identical command");
  });

  it("reports FAIL naming the command and exit code", async () => {
    const { run } = stubRun({ npm: fail });
    const results = await trialRunDetectedCommands(
      dir,
      { test: "npm test", typecheck: "true" },
      run,
    );
    expect(results[0]).toMatchObject({ name: "test", ok: false, exitCode: 1 });
    expect(results[1]).toMatchObject({ name: "typecheck", ok: true });
    const lines = formatTrialRun(results);
    expect(lines[1]).toContain("FAIL (exit 1)");
    expect(lines[1]).toContain("verify this command");
  });

  it("skips absent commands without failing", async () => {
    const { run, calls } = stubRun({});
    const results = await trialRunDetectedCommands(dir, { test: "npm test" }, run);
    expect(results).toHaveLength(1);
    expect(calls).toEqual([["npm", "test"]]);
  });

  it("reports nothing runnable when no commands are detected", async () => {
    const { run, calls } = stubRun({});
    const results = await trialRunDetectedCommands(dir, {}, run);
    expect(results).toEqual([]);
    expect(calls).toEqual([]);
    expect(formatTrialRun(results)[0]).toContain("no runnable commands");
  });

  it("records spawn failures as errors instead of throwing", async () => {
    const run: RunCommand = async () => {
      throw new Error("spawn ENOENT");
    };
    const results = await trialRunDetectedCommands(dir, { test: "npm test" }, run);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ name: "test", ok: false, exitCode: 127 });
    expect(results[0].error).toContain("ENOENT");
    expect(formatTrialRun(results)[1]).toContain("ERROR");
  });

  it("passes the timeout through to run and renders timed-out results", async () => {
    const seen: (RunCommandOptions | undefined)[] = [];
    const run: RunCommand = async (_command, options) => {
      seen.push(options);
      return { stdout: "", stderr: "", exitCode: 1, timedOut: true };
    };
    const results = await trialRunDetectedCommands(
      dir,
      { test: "npm test", typecheck: "true" },
      run,
      { timeout: 5 },
    );
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ timeout: 5 });
    expect(results[0]).toMatchObject({ name: "test", ok: false, timedOut: true });
    const lines = formatTrialRun(results);
    expect(lines[1]).toContain("FAIL (exit 1, timed out)");
    expect(lines[1]).toContain("verify this command");
  });
});

describe("project-config skill pin (Phase 15)", () => {
  it("ships the skill with the required section hooks", async () => {
    const files = await listTemplateFiles();
    expect(files).toContain(".opencode/skills/project-config/SKILL.md");
  });

  it("covers build truth, wrappers, acceptance, hardening draft, self-check, and review-only handoff", async () => {
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { TEMPLATES_DIR } = await import("../src/core/installer");
    const content = await readFile(
      join(TEMPLATES_DIR, ".opencode/skills/project-config/SKILL.md"),
      "utf8",
    );
    for (const hook of [
      "CI workflow", // build truth, authority order
      "Prefer wrappers", // wrappers over bare tools
      "gate.acceptance", // non-unit scope placement
      "hardening.md", // hardening draft
      "block_on_failure", // enforceability self-check
      "Never write without review", // review-only handoff
    ]) {
      expect(content).toContain(hook);
    }
  });
});

describe("guide-to-rules skill pin", () => {
  it("ships the skill with the required section hooks", async () => {
    const files = await listTemplateFiles();
    expect(files).toContain(".opencode/skills/guide-to-rules/SKILL.md");
  });

  it("covers inventory, reuse-first, fixture proof, init wiring, and honest coverage", async () => {
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { TEMPLATES_DIR } = await import("../src/core/installer");
    const content = await readFile(
      join(TEMPLATES_DIR, ".opencode/skills/guide-to-rules/SKILL.md"),
      "utf8",
    );
    for (const hook of [
      "Inventory the claims", // scope + claim inventory
      "Reuse before writing", // existing checks first
      "Prove it on fixtures", // violating + allowed proof
      "dev_framework_init_semgrep", // host-neutral init wiring
      "stays prose", // honest uncovered reporting
    ]) {
      expect(content).toContain(hook);
    }
  });
});

describe("wizard brief (Phase 32)", () => {
  const ok: CommandResult = { stdout: "", stderr: "", exitCode: 0, timedOut: false };

  async function writeMakefile(content: string): Promise<void> {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, "Makefile"), content, "utf8");
  }

  function stubRun(result: CommandResult): RunCommand {
    return async () => result;
  }

  it("lists Makefile targets, skipping dot-directives, vars, and pattern rules", async () => {
    await writeMakefile(
      ".PHONY: check test\n\ncheck: lint test\n\ntest:\n\tgo test ./...\n\n%.gz: %\n\tgzip -cn $< > $@\n\nFOO := bar\n",
    );
    expect(await listMakefileTargets(dir)).toEqual(["check", "test"]);
  });

  it("splits grouped targets and skips make keywords", async () => {
    await writeMakefile("lint test: deps\n\nexport FOO\n\ninclude extra.mk\n");
    expect(await listMakefileTargets(dir)).toEqual(["lint", "test"]);
  });

  it("prefers GNUmakefile, then lowercase makefile", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeMakefile("wrong:\n\tfalse\n");
    await writeFile(join(dir, "GNUmakefile"), "right:\n\ttrue\n", "utf8");
    expect(await listMakefileTargets(dir)).toEqual(["right"]);
  });

  it("returns no targets without a Makefile", async () => {
    expect(await listMakefileTargets(dir)).toEqual([]);
  });

  it("briefs detection, trial, targets, and skips the answered wrapper question", async () => {
    await writeMakefile("check: lint test\n\ntest:\n\tgo test ./...\n");
    const brief = await buildWizardBrief(dir, stubRun(ok));
    expect(brief.makeTargets).toEqual(["check", "test"]);
    expect(brief.commands.test).toBe("make test");
    expect(brief.trial).toHaveLength(1); // wrapper-first guess is trial-run
    expect(brief.enforceability.ok).toBe(true); // standard review default carries the bar
    expect(brief.questions.length).toBeLessThanOrEqual(3);
    expect(brief.questions.some((q) => q.includes("Makefile targets detected"))).toBe(false);
    const lines = formatWizardBrief(brief);
    expect(lines[0]).toContain("Wizard brief");
    expect(lines.some((l) => l.includes("Makefile targets: check, test"))).toBe(true);
    expect(lines[lines.length - 1]).toContain("project-config skill");
  });

  it("still asks the wrapper question when the guess is a bare command", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ scripts: { test: "vitest run" } }),
      "utf8",
    );
    await writeMakefile("lint:\n\teslint .\n");
    const brief = await buildWizardBrief(dir, stubRun(ok));
    expect(brief.commands.test).toBe("npm test");
    expect(brief.questions[0]).toContain("Makefile targets detected");
  });

  it("still asks the Makefile question when the test guess is a just wrapper", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, "justfile"), "test:\n\tvitest run\n", "utf8");
    await writeMakefile("lint:\n\teslint .\n");
    const brief = await buildWizardBrief(dir, stubRun(ok));
    expect(brief.commands.test).toBe("just test");
    expect(brief.questions[0]).toContain("Makefile targets detected");
  });

  it("renders the unenforceable verdict distinctly", () => {
    const lines = formatWizardBrief({
      language: "none",
      commands: {},
      trial: [],
      makeTargets: [],
      enforceability: { ok: false, error: "profile is off" },
      questions: ["Draft is not enforceable: profile is off"],
      scripts: {},
      ciRuns: [],
      ciSystems: [],
      makeRecipes: [],
      presence: { lockfiles: [], lintConfigs: [] },
    });
    expect(lines.some((l) => l.includes("Enforceability: FAIL"))).toBe(true);
    expect(lines.some((l) => l.includes("1. Draft is not enforceable"))).toBe(true);
  });

  it("caps open questions at 3 with wrappers first", async () => {
    await writeMakefile("check:\n\tmake test\n");
    const fail: CommandResult = { stdout: "", stderr: "", exitCode: 1, timedOut: false };
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, "package.json"), '{"scripts":{"test":"exit 1"}}', "utf8");
    await writeFile(join(dir, "tsconfig.json"), "{}", "utf8");
    const brief = await buildWizardBrief(dir, stubRun(fail));
    expect(brief.questions).toHaveLength(3);
    expect(brief.questions[0]).toContain("Makefile targets detected");
    expect(brief.questions[1]).toContain("Trial-run flagged test");
  });

  it("matches the golden trial pass row", () => {
    const fixedNow = 1_700_000_000_000;
    const results: TrialRunResult[] = [
      {
        name: "test",
        command: "npm test",
        ok: true,
        exitCode: 0,
        timedOut: false,
        durationMs: 120,
        ranAt: fixedNow,
      },
    ];
    expectGolden(formatTrialRun(results, fixedNow).join("\n"), "installer/trial-pass.txt");
  });

  it("matches the golden trial fail row", () => {
    const fixedNow = 1_700_000_000_000;
    const results: TrialRunResult[] = [
      {
        name: "test",
        command: "npm test",
        ok: false,
        exitCode: 1,
        timedOut: false,
        durationMs: 340,
        ranAt: fixedNow,
      },
    ];
    expectGolden(formatTrialRun(results, fixedNow).join("\n"), "installer/trial-fail.txt");
  });

  it("matches the golden trial empty set", () => {
    expectGolden(formatTrialRun([]).join("\n"), "installer/trial-empty.txt");
  });

  it("matches the golden unenforceable brief", () => {
    const lines = formatWizardBrief({
      language: "none",
      commands: {},
      trial: [],
      makeTargets: [],
      enforceability: { ok: false, error: "profile is off" },
      questions: ["Draft is not enforceable: profile is off"],
      scripts: {},
      ciRuns: [],
      ciSystems: [],
      makeRecipes: [],
      presence: { lockfiles: [], lintConfigs: [] },
    });
    expectGolden(lines.join("\n"), "installer/brief-unenforceable.txt");
  });

  it("matches the golden live brief", async () => {
    await writeMakefile("check: lint test\n\ntest:\n\tgo test ./...\n");
    const brief = await buildWizardBrief(dir, stubRun(ok));
    expectGolden(formatWizardBrief(brief).join("\n"), "installer/brief-live.txt");
  });

  it("carries package.json scripts verbatim and drops non-strings", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(dir, "package.json"),
      '{"scripts":{"test":"vitest run","check":"npm run lint && npm test","nested":{"x":1}}}',
      "utf8",
    );
    const brief = await buildWizardBrief(dir, stubRun(ok));
    expect(brief.scripts).toEqual({ test: "vitest run", check: "npm run lint && npm test" });
    const lines = formatWizardBrief(brief);
    expect(lines.some((l) => l.includes("test: vitest run"))).toBe(true);
    expect(lines.some((l) => l.includes("check: npm run lint && npm test"))).toBe(true);
  });

  it("extracts CI run steps verbatim and flags the system", async () => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(join(dir, ".github", "workflows"), { recursive: true });
    await writeFile(
      join(dir, ".github", "workflows", "ci.yml"),
      "jobs:\n  check:\n    steps:\n      - run: npm ci\n      - uses: actions/setup-node@v5\n      - run: npm run check\n",
      "utf8",
    );
    const brief = await buildWizardBrief(dir, stubRun(ok));
    expect(brief.ciRuns).toEqual(["npm ci", "npm run check"]);
    expect(brief.ciSystems).toEqual(["github-actions"]);
  });

  it("reads malformed workflows as absent CI, not a failure", async () => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(join(dir, ".github", "workflows"), { recursive: true });
    await writeFile(join(dir, ".github", "workflows", "broken.yml"), "jobs: [unclosed\n", "utf8");
    const brief = await buildWizardBrief(dir, stubRun(ok));
    expect(brief.ciRuns).toEqual([]);
    expect(brief.ciSystems).toEqual(["github-actions"]);
  });

  it("collects makefile recipes per target, capped per target", async () => {
    await writeMakefile(
      "check: lint test\n\tmake lint\n\tmake test\n\textra1\n\textra2\n\textra3\n\textra4\n\ntest:\n\tgo test ./...\n",
    );
    const brief = await buildWizardBrief(dir, stubRun(ok));
    const check = brief.makeRecipes.find((r) => r.target === "check");
    expect(check?.lines).toEqual([
      "check: lint test",
      "make lint",
      "make test",
      "extra1",
      "extra2",
      "extra3",
    ]);
    const test = brief.makeRecipes.find((r) => r.target === "test");
    expect(test?.lines).toEqual(["test:", "go test ./..."]);
  });

  it("caps CI run steps at ten and truncates overlong lines", async () => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(join(dir, ".github", "workflows"), { recursive: true });
    const longLine = `echo ${"x".repeat(200)}`;
    const steps = Array.from({ length: 12 }, (_, i) => `      - run: echo step${i}`).join("\n");
    await writeFile(
      join(dir, ".github", "workflows", "ci.yml"),
      `jobs:\n  check:\n    steps:\n      - run: ${longLine}\n${steps}\n`,
      "utf8",
    );
    const brief = await buildWizardBrief(dir, stubRun(ok));
    expect(brief.ciRuns).toHaveLength(10);
    expect(brief.ciRuns[0]).toBe(`${longLine.slice(0, 120)}…`);
  });

  it("caps makefile recipes at eight targets", async () => {
    const bodies = Array.from({ length: 10 }, (_, i) => `t${i + 1}:\n\techo t${i + 1}\n`).join(
      "\n",
    );
    await writeMakefile(bodies);
    const brief = await buildWizardBrief(dir, stubRun(ok));
    expect(brief.makeRecipes).toHaveLength(8);
    expect(brief.makeRecipes[0]).toEqual({ target: "t1", lines: ["t1:", "echo t1"] });
  });

  it("caps makefile recipes at eight stanzas despite repeated definitions", async () => {
    const bodies = Array.from({ length: 9 }, () => "t1:\n\techo again\n").join("\n");
    await writeMakefile(bodies);
    const brief = await buildWizardBrief(dir, stubRun(ok));
    expect(brief.makeRecipes).toHaveLength(8);
  });

  it("reports lockfile and lint-config presence in one line", async () => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, "package-lock.json"), "{}", "utf8");
    await writeFile(join(dir, "eslint.config.js"), "export default [];", "utf8");
    const brief = await buildWizardBrief(dir, stubRun(ok));
    expect(brief.presence).toEqual({
      lockfiles: ["package-lock.json"],
      lintConfigs: ["eslint.config.js"],
    });
    const lines = formatWizardBrief(brief);
    expect(
      lines.some((l) =>
        l.includes("Presence: lockfiles: package-lock.json; lint configs: eslint.config.js"),
      ),
    ).toBe(true);
  });
});

describe("storeGateIgnores", () => {
  it("appends to the flat gate_ignore line and preserves comments", async () => {
    const path = join(dir, ".dev-framework.yml");
    await writeFile(path, "# keep me\nprofile: standard\ngate_ignore: scratch/**\n", "utf8");
    const added = await storeGateIgnores(path, ["wip/**", "scratch/**"]);
    expect(added).toEqual(["wip/**"]);
    const content = await readFile(path, "utf8");
    expect(content).toContain("# keep me");
    expect(content).toContain("gate_ignore: scratch/** wip/**");
  });

  it("grows the native gate.ignore sequence and preserves comments", async () => {
    const path = join(dir, ".opencode-dev-framework.yml");
    await writeFile(
      path,
      "# keep me\nprofile: standard\ngate:\n  skip_unchanged: true\n  ignore:\n    - scratch/**\n",
      "utf8",
    );
    const added = await storeGateIgnores(path, ["wip/**"]);
    expect(added).toEqual(["wip/**"]);
    const content = await readFile(path, "utf8");
    expect(content).toContain("# keep me");
    expect(content).toContain("scratch/**");
    expect(content).toContain("wip/**");
  });

  it("inserts ignore under a native gate block that lacks it", async () => {
    const path = join(dir, ".opencode-dev-framework.yml");
    await writeFile(path, "profile: standard\ngate:\n  skip_unchanged: true\n", "utf8");
    await storeGateIgnores(path, ["scratch/**"]);
    const content = await readFile(path, "utf8");
    expect(content).toContain("ignore:");
    expect(content).toContain("scratch/**");
  });

  it("gains a flat line in a scalar-only file", async () => {
    const path = join(dir, ".dev-framework.yml");
    await writeFile(path, "profile: standard\n", "utf8");
    await storeGateIgnores(path, ["scratch/**"]);
    expect(await readFile(path, "utf8")).toContain("gate_ignore: scratch/**");
  });

  it("creates a missing file flat", async () => {
    const path = join(dir, ".dev-framework.yml");
    const added = await storeGateIgnores(path, ["scratch/**"]);
    expect(added).toEqual(["scratch/**"]);
    expect(await readFile(path, "utf8")).toContain("gate_ignore: scratch/**");
  });

  it("grows gate.ignore in JSON files", async () => {
    const path = join(dir, ".opencode-dev-framework.json");
    await writeFile(path, JSON.stringify({ profile: "standard" }), "utf8");
    await storeGateIgnores(path, ["scratch/**"]);
    const parsed = JSON.parse(await readFile(path, "utf8"));
    expect(parsed.gate.ignore).toEqual(["scratch/**"]);
  });

  it("throws a readable error when gate is not a mapping", async () => {
    const path = join(dir, ".opencode-dev-framework.yml");
    await writeFile(path, "profile: standard\ngate: nope\n", "utf8");
    await expect(storeGateIgnores(path, ["x"])).rejects.toThrowError(/gate: is not a mapping/);
  });

  it("stores nothing for blank patterns", async () => {
    const path = join(dir, ".dev-framework.yml");
    await writeFile(path, "profile: standard\n", "utf8");
    expect(await storeGateIgnores(path, ["  "])).toEqual([]);
    expect(await readFile(path, "utf8")).toBe("profile: standard\n");
  });
});

describe("storeGateIgnores shape edge cases", () => {
  it("treats object-form rules as native and grows gate.ignore", async () => {
    const path = join(dir, ".opencode-dev-framework.yml");
    await writeFile(
      path,
      "profile: standard\nrules:\n  mode: replace\n  files:\n    - '**/*.md'\n",
      "utf8",
    );
    const added = await storeGateIgnores(path, ["scratch/**"]);
    expect(added).toEqual(["scratch/**"]);
    const content = await readFile(path, "utf8");
    expect(content).toContain("ignore:");
    expect(content).toContain("scratch/**");
    // The stored file must still load (the bug this guards: a flat
    // gate_ignore line in a native-shape file throws mixed-shape).
    clearConfigCache();
    expect(loadConfig(dir).gate.ignore).toEqual(["scratch/**"]);
  });

  it("treats update-only configs as native and grows gate.ignore", async () => {
    const path = join(dir, ".opencode-dev-framework.yml");
    await writeFile(path, "profile: standard\nupdate:\n  exclude:\n    - dist/**\n", "utf8");
    const added = await storeGateIgnores(path, ["scratch/**"]);
    expect(added).toEqual(["scratch/**"]);
    const content = await readFile(path, "utf8");
    expect(content).not.toContain("gate_ignore");
    expect(content).toContain("scratch/**");
    // The stored file must still load (the bug this guards: a flat
    // gate_ignore line in a native-shape file throws mixed-shape).
    clearConfigCache();
    expect(loadConfig(dir).gate.ignore).toEqual(["scratch/**"]);
  });

  it("treats null-valued gate as absent instead of throwing", async () => {
    const path = join(dir, ".opencode-dev-framework.yml");
    await writeFile(path, "profile: standard\ncommands:\n  test: npm test\ngate:\n", "utf8");
    const added = await storeGateIgnores(path, ["scratch/**"]);
    expect(added).toEqual(["scratch/**"]);
    expect(await readFile(path, "utf8")).toContain("scratch/**");
  });

  it("rejects space-containing patterns in flat files", async () => {
    const path = join(dir, ".dev-framework.yml");
    await writeFile(path, "profile: standard\ngate_ignore: scratch/**\n", "utf8");
    await expect(storeGateIgnores(path, ["my dir/**"])).rejects.toThrowError(/native shape/);
  });

  it("stores space-containing patterns in native files", async () => {
    const path = join(dir, ".opencode-dev-framework.yml");
    await writeFile(path, "profile: standard\ngate:\n  skip_unchanged: true\n", "utf8");
    await storeGateIgnores(path, ["my dir/**"]);
    expect(await readFile(path, "utf8")).toContain("my dir/**");
  });
});

describe("df baseline (plan 38)", () => {
  const CONFIG = [
    "profile: standard",
    "commands:",
    '  test: "true"',
    '  lint: "false"',
    "gate:",
    "  run_typecheck: false",
    "  require_review: false",
    "  lint_changed: true",
    "  baseline:",
    "    file: .dev-framework/baseline.json",
    "    checks: [lint]",
    "",
  ].join("\n");

  function stubRun(opts: { gitStdout?: string; gitExit?: number; revParseExit?: number } = {}) {
    const run: RunCommand = async (command) => {
      if (command[0] === "git" && command.includes("rev-parse")) {
        return { stdout: "true\n", stderr: "", exitCode: opts.revParseExit ?? 0, timedOut: false };
      }
      if (command[0] === "git") {
        return {
          stdout: opts.gitStdout ?? "",
          stderr: "",
          exitCode: opts.gitExit ?? 0,
          timedOut: false,
        };
      }
      if (command[0] === "false") return { stdout: "", stderr: "", exitCode: 1, timedOut: false };
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };
    return run;
  }

  async function setupTree(gitStdout: string) {
    await writeFile(join(dir, ".dev-framework.yml"), CONFIG, "utf8");
    await mkdir(dirname(join(dir, "src/a.ts")), { recursive: true });
    await writeFile(join(dir, "src/a.ts"), "export const x = 1;\n", "utf8");
    clearConfigCache();
    return stubRun({ gitStdout });
  }

  it("prints proposed entries for a red tree", async () => {
    const run = await setupTree(" M src/a.ts\0");
    const printed = await printBaseline(dir, run);
    const proposed = JSON.parse(printed);
    expect(proposed.version).toBe(1);
    expect(proposed.entries).toHaveLength(1);
    expect(proposed.entries[0].signature).toBe("gate:lint:src/a.ts");
    expect(proposed.entries[0].files).toEqual(["src/a.ts"]);
    expect(proposed.entries[0].reason).toContain("TODO");
  });

  it("prints tree-clean when git reports no changes", async () => {
    const run = await setupTree("");
    await expect(printBaseline(dir, run)).resolves.toContain("Tree clean");
  });

  it("refuses instead of calling a clean tree on git failure", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), CONFIG, "utf8");
    clearConfigCache();
    const run = stubRun({ gitStdout: "", gitExit: 128, revParseExit: 128 });
    await expect(printBaseline(dir, run)).rejects.toThrowError(/Not a git repo or git failed/);
  });

  it("refuses without a baseline section", async () => {
    await writeFile(join(dir, ".dev-framework.yml"), "profile: standard\n", "utf8");
    clearConfigCache();
    await expect(printBaseline(dir, stubRun())).rejects.toThrowError(/No gate.baseline in config/);
  });

  it("writes, merges without clobbering, and ensures the gitignore", async () => {
    const run = await setupTree(" M src/a.ts\0");
    const first = await writeBaseline(dir, run);
    expect(first.added).toBe(1);
    expect(first.kept).toBe(0);
    const stored = JSON.parse(await readFile(join(dir, ".dev-framework/baseline.json"), "utf8"));
    expect(stored.entries).toHaveLength(1);
    expect(await readFile(join(dir, ".dev-framework/.gitignore"), "utf8")).toBe(BASELINE_GITIGNORE);
    // Second write keeps the curated reason instead of the TODO placeholder.
    const second = await writeBaseline(dir, run);
    expect(second).toEqual({ path: join(dir, ".dev-framework/baseline.json"), added: 0, kept: 1 });
    expect(JSON.parse(await readFile(join(dir, ".dev-framework/baseline.json"), "utf8"))).toEqual(
      stored,
    );
  });

  it("refuses to merge into a corrupt file", async () => {
    const run = await setupTree(" M src/a.ts\0");
    await mkdir(join(dir, ".dev-framework"), { recursive: true });
    await writeFile(join(dir, ".dev-framework/baseline.json"), "{ not json", "utf8");
    await expect(writeBaseline(dir, run)).rejects.toThrowError(/corrupt/);
  });

  it("prunes stale entries and never adds", async () => {
    const run = await setupTree(" M src/a.ts\0");
    await writeBaseline(dir, run);
    // Fix the failure: lint now passes, so the entry is stale.
    const greenRun: RunCommand = async (command, options) => {
      if (command[0] === "false") return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
      return run(command, options);
    };
    const pruned = await pruneBaseline(dir, greenRun);
    expect(pruned.removed).toBe(1);
    expect(pruned.remaining).toBe(0);
    expect(JSON.parse(await readFile(join(dir, ".dev-framework/baseline.json"), "utf8"))).toEqual({
      version: 1,
      entries: [],
    });
  });

  it("prune reports nothing to do when clean", async () => {
    const run = await setupTree("");
    const pruned = await pruneBaseline(dir, run);
    expect(pruned.remaining).toBe(0);
  });

  it("ensureBaselineGitignore creates once and never overwrites", async () => {
    expect(await ensureBaselineGitignore(dir)).toBe("created");
    expect(await readFile(join(dir, ".dev-framework/.gitignore"), "utf8")).toBe(BASELINE_GITIGNORE);
    expect(await ensureBaselineGitignore(dir)).toBe("kept");
    await writeFile(join(dir, ".dev-framework/.gitignore"), "custom\n", "utf8");
    expect(await ensureBaselineGitignore(dir)).toBe("kept");
    expect(await readFile(join(dir, ".dev-framework/.gitignore"), "utf8")).toBe("custom\n");
  });

  it("keeps the committed files visible to git", () => {
    expect(BASELINE_GITIGNORE).toBe("*\n!baseline.json\n!hardening.md\n!.gitignore\n");
  });

  it("frameworkHygieneStatus reports presence without writing", async () => {
    expect(await frameworkHygieneStatus(dir)).toEqual({ gitignore: false });
    await ensureBaselineGitignore(dir);
    expect(await frameworkHygieneStatus(dir)).toEqual({ gitignore: true });
  });
});
