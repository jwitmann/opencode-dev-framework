import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AttributionError,
  EmptyFindingsError,
  registerFindingTranslator,
} from "opencode-dev-framework/dist/core/attribution.js";
import { clearConfigCache, loadConfig } from "opencode-dev-framework/dist/core/config.js";
import type { CommandResult, RunCommand } from "opencode-dev-framework/dist/core/host.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAttributionInitCommand } from "../src/init/attribution-init.js";
import {
  buildTscAttributionPlan,
  checkTscBinary,
  checkTscWirable,
  detectTsconfig,
  detectTsconfigProjects,
  readTscAttribution,
  refreshTscAttribution,
  runTscInit,
  runTscInitCommand,
  trialRunTscProducer,
  writeTscAttribution,
} from "../src/init/tsc-init.js";
import { TSC_FORMAT } from "../src/scanners/formats.js";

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
  it("pins the project with -p so trial and gate share the scope", () => {
    expect(buildTscAttributionPlan("tsc", "tsconfig.json")).toEqual({
      check: "tsc --noEmit --pretty false -p tsconfig.json",
      producer: "tsc --noEmit --pretty false -p tsconfig.json",
      format: TSC_FORMAT,
    });
  });

  it("carries a project-local prefix into both commands", () => {
    const plan = buildTscAttributionPlan("npx --no-install tsc", "tsconfig.json");
    expect(plan.check).toBe("npx --no-install tsc --noEmit --pretty false -p tsconfig.json");
    expect(plan.producer).toBe(plan.check);
  });

  it("emits single shell-less commands without {files}", () => {
    for (const plan of [
      buildTscAttributionPlan("tsc", "tsconfig.json"),
      buildTscAttributionPlan("npx tsc", "packages/a/tsconfig.json"),
    ]) {
      for (const command of [plan.check, plan.producer]) {
        expect(command).not.toMatch(/&&|\|\||;/);
        expect(command).not.toContain("{files}");
      }
    }
  });
});

describe("detectTsconfigProjects", () => {
  it("returns an empty list with no tsconfig", async () => {
    await expect(detectTsconfigProjects(dir)).resolves.toEqual([]);
  });

  it("lists a lone root tsconfig", async () => {
    await writeFile(join(dir, "tsconfig.json"), "{}\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual(["tsconfig.json"]);
  });

  it("lists root sibling configs", async () => {
    await writeFile(join(dir, "tsconfig.json"), "{}\n");
    await writeFile(join(dir, "tsconfig.tui.json"), "{}\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual([
      "tsconfig.json",
      "tsconfig.tui.json",
    ]);
  });

  it("excludes an extends-only base config", async () => {
    await writeFile(
      join(dir, "tsconfig.json"),
      `${JSON.stringify({ extends: "./tsconfig.base.json" })}\n`,
    );
    await writeFile(join(dir, "tsconfig.base.json"), "{}\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual(["tsconfig.json"]);
  });

  it("excludes chained bases and keeps the leaf", async () => {
    await writeFile(
      join(dir, "tsconfig.project.json"),
      `${JSON.stringify({ extends: "./tsconfig.shared.json" })}\n`,
    );
    await writeFile(
      join(dir, "tsconfig.shared.json"),
      `${JSON.stringify({ extends: "./tsconfig.base.json" })}\n`,
    );
    await writeFile(join(dir, "tsconfig.base.json"), "{}\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual(["tsconfig.project.json"]);
  });

  it("keeps independent projects sharing one base", async () => {
    for (const name of ["tsconfig.a.json", "tsconfig.b.json"]) {
      await writeFile(join(dir, name), `${JSON.stringify({ extends: "./tsconfig.base.json" })}\n`);
    }
    await writeFile(join(dir, "tsconfig.base.json"), "{}\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual([
      "tsconfig.a.json",
      "tsconfig.b.json",
    ]);
  });

  it("handles array-form extends", async () => {
    await writeFile(
      join(dir, "tsconfig.json"),
      `${JSON.stringify({ extends: ["./tsconfig.base.json"] })}\n`,
    );
    await writeFile(join(dir, "tsconfig.base.json"), "{}\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual(["tsconfig.json"]);
  });

  it("never excludes an unreferenced config", async () => {
    await writeFile(
      join(dir, "tsconfig.json"),
      `${JSON.stringify({ extends: "@tsconfig/node20/tsconfig.json" })}\n`,
    );
    await writeFile(join(dir, "tsconfig.base.json"), "{}\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual([
      "tsconfig.base.json",
      "tsconfig.json",
    ]);
  });

  it("keeps configs with unparseable JSON", async () => {
    await writeFile(
      join(dir, "tsconfig.json"),
      `${JSON.stringify({ extends: "./tsconfig.base.json" })}\n`,
    );
    await writeFile(join(dir, "tsconfig.base.json"), "not json\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual([
      "tsconfig.base.json",
      "tsconfig.json",
    ]);
  });

  it("resolves extends across workspace directories", async () => {
    await setupMonorepo(["a"]);
    await writeFile(
      join(dir, "packages", "a", "tsconfig.json"),
      `${JSON.stringify({ extends: "../../tsconfig.base.json" })}\n`,
    );
    await writeFile(join(dir, "tsconfig.base.json"), "{}\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual([
      "packages/a/tsconfig.json",
      "tsconfig.json",
    ]);
  });

  it("never demotes a plain tsconfig.json, even when extended", async () => {
    await setupMonorepo(["a", "b"]);
    await writeFile(
      join(dir, "packages", "b", "tsconfig.json"),
      `${JSON.stringify({ extends: "../a/tsconfig.json" })}\n`,
    );
    await expect(detectTsconfigProjects(dir)).resolves.toEqual([
      "packages/a/tsconfig.json",
      "packages/b/tsconfig.json",
      "tsconfig.json",
    ]);
  });

  it("handles extensionless extends", async () => {
    await writeFile(
      join(dir, "tsconfig.json"),
      `${JSON.stringify({ extends: "./tsconfig.base" })}\n`,
    );
    await writeFile(join(dir, "tsconfig.base.json"), "{}\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual(["tsconfig.json"]);
  });

  it("falls back to the full list on an extends cycle", async () => {
    await writeFile(
      join(dir, "tsconfig.a.json"),
      `${JSON.stringify({ extends: "./tsconfig.b.json" })}\n`,
    );
    await writeFile(
      join(dir, "tsconfig.b.json"),
      `${JSON.stringify({ extends: "./tsconfig.a.json" })}\n`,
    );
    await expect(detectTsconfigProjects(dir)).resolves.toEqual([
      "tsconfig.a.json",
      "tsconfig.b.json",
    ]);
  });

  it("ignores a tsconfig.json path that is a directory", async () => {
    await mkdir(join(dir, "tsconfig.json"));
    await expect(detectTsconfigProjects(dir)).resolves.toEqual([]);
  });

  it("includes workspace package projects", async () => {
    await setupMonorepo(["a"]);
    await expect(detectTsconfigProjects(dir)).resolves.toEqual([
      "packages/a/tsconfig.json",
      "tsconfig.json",
    ]);
  });

  it("skips workspace packages without a tsconfig", async () => {
    await setupMonorepo(["a", "b"]);
    await rm(join(dir, "packages", "b", "tsconfig.json"));
    await expect(detectTsconfigProjects(dir)).resolves.toEqual([
      "packages/a/tsconfig.json",
      "tsconfig.json",
    ]);
  });

  it("ignores tsconfigs outside the declared workspaces", async () => {
    await setupMonorepo(["a"]);
    await mkdir(join(dir, "other"), { recursive: true });
    await writeFile(join(dir, "other", "tsconfig.json"), "{}\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual([
      "packages/a/tsconfig.json",
      "tsconfig.json",
    ]);
  });

  it("treats an unreadable package.json as no workspaces", async () => {
    await writeFile(join(dir, "tsconfig.json"), "{}\n");
    await writeFile(join(dir, "package.json"), "not json\n");
    await mkdir(join(dir, "packages", "a"), { recursive: true });
    await writeFile(join(dir, "packages", "a", "tsconfig.json"), "{}\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual(["tsconfig.json"]);
  });

  it("supports the object workspaces form", async () => {
    await writeFile(join(dir, "tsconfig.json"), "{}\n");
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ workspaces: { packages: ["packages/*"] } }),
    );
    await mkdir(join(dir, "packages", "a"), { recursive: true });
    await writeFile(join(dir, "packages", "a", "tsconfig.json"), "{}\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual([
      "packages/a/tsconfig.json",
      "tsconfig.json",
    ]);
  });

  it("drops empty workspace entries instead of throwing", async () => {
    await writeFile(join(dir, "tsconfig.json"), "{}\n");
    await writeFile(join(dir, "package.json"), JSON.stringify({ workspaces: [""] }));
    await expect(detectTsconfigProjects(dir)).resolves.toEqual(["tsconfig.json"]);
  });

  it("drops blank workspace entries instead of throwing", async () => {
    await writeFile(join(dir, "tsconfig.json"), "{}\n");
    await writeFile(join(dir, "package.json"), JSON.stringify({ workspaces: ["   "] }));
    await mkdir(join(dir, "packages", "a"), { recursive: true });
    await writeFile(join(dir, "packages", "a", "tsconfig.json"), "{}\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual(["tsconfig.json"]);
  });

  it("follows globstar patterns past their own segment depth", async () => {
    await writeFile(join(dir, "tsconfig.json"), "{}\n");
    await writeFile(join(dir, "package.json"), JSON.stringify({ workspaces: ["packages/**"] }));
    await mkdir(join(dir, "packages", "a", "nested"), { recursive: true });
    await writeFile(join(dir, "packages", "a", "tsconfig.json"), "{}\n");
    await writeFile(join(dir, "packages", "a", "nested", "tsconfig.json"), "{}\n");
    await expect(detectTsconfigProjects(dir)).resolves.toEqual([
      "packages/a/nested/tsconfig.json",
      "packages/a/tsconfig.json",
      "tsconfig.json",
    ]);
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
    const { translatorRegistered } = await import("../src/init/attribution-init.js");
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
  const plan = buildTscAttributionPlan("tsc", "tsconfig.json");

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

/** Resolved attribution entries for the fixture dir. The flow's
 * precheck reads (and caches) the pre-write config, so clear first —
 * the command executor's reload does the same in production. */
function wiredEntries() {
  clearConfigCache();
  return loadConfig(dir).gate.attribution ?? [];
}

async function setupMonorepo(members: string[]): Promise<void> {
  await writeFile(join(dir, "tsconfig.json"), "{}\n");
  await writeFile(join(dir, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
  for (const member of members) {
    await mkdir(join(dir, "packages", member), { recursive: true });
    await writeFile(join(dir, "packages", member, "tsconfig.json"), "{}\n");
  }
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

  it("wires -p pinning on a single-project tree", async () => {
    await setupTsconfig();
    const outcome = await runTscInit(dir, happyRun(TSC_ERROR));
    expect(outcome.clean).toBe(false);
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toContain(
      "tsc --noEmit --pretty false -p tsconfig.json",
    );
  });

  it("wires a multi-project tree as a list instead of refusing it (plan 49 slice 4)", async () => {
    await setupMonorepo(["a"]);
    const outcome = await runTscInit(dir, happyRun(TSC_ERROR));
    expect(outcome.clean).toBe(false);
    const text = outcome.lines.join("\n");
    expect(text).toContain("2 tsconfig projects");
    expect(text).toContain("packages/a/tsconfig.json");
    const entries = wiredEntries();
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.producer).sort()).toEqual([
      "tsc --noEmit --pretty false -p packages/a/tsconfig.json",
      "tsc --noEmit --pretty false -p tsconfig.json",
    ]);
  });

  it("wires root sibling configs as a two-block list", async () => {
    await writeFile(join(dir, "tsconfig.json"), "{}\n");
    await writeFile(join(dir, "tsconfig.tui.json"), "{}\n");
    const outcome = await runTscInit(dir, happyRun(""));
    expect(outcome.clean).toBe(false);
    expect(outcome.lines.join("\n")).toContain("2 tsconfig projects");
    expect(wiredEntries()).toHaveLength(2);
  });

  it("wires a base-plus-main tree instead of refusing it as multi-project", async () => {
    await writeFile(
      join(dir, "tsconfig.json"),
      `${JSON.stringify({ extends: "./tsconfig.base.json" })}\n`,
    );
    await writeFile(join(dir, "tsconfig.base.json"), "{}\n");
    const outcome = await runTscInit(dir, happyRun(TSC_ERROR));
    expect(outcome.clean).toBe(false);
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toContain(
      "tsc --noEmit --pretty false -p tsconfig.json",
    );
  });

  it("caps a long project list in the report while wiring every project", async () => {
    const members = Array.from({ length: 12 }, (_, i) => `pkg${i}`);
    await setupMonorepo(members);
    const outcome = await runTscInit(dir, happyRun(""));
    expect(outcome.clean).toBe(false);
    expect(outcome.lines.join("\n")).toContain("more");
    expect(wiredEntries()).toHaveLength(13);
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

describe("runTscInit multi-project lists (plan 49 slice 4)", () => {
  /** Per-project trial stub: garbage output only for the named project. */
  function perProjectRun(failingProject?: string): RunCommand {
    return stubRun((command) => {
      if (command[0] === "tsc" && command[1] === "--version") return TSC_VERSION;
      if (command[0] === "npx") return TSC_VERSION;
      const joined = command.join(" ");
      if (failingProject !== undefined && joined.includes(`-p ${failingProject}`)) {
        return { ...TSC_VERSION, stdout: "not a diagnostic" };
      }
      return { ...TSC_VERSION, stdout: TSC_ERROR };
    });
  }

  it("wires one -p block per project as a scoped list the loader accepts", async () => {
    await setupMonorepo(["a", "b"]);
    const outcome = await runTscInit(dir, perProjectRun());
    expect(outcome.clean).toBe(false);
    const entries = wiredEntries();
    expect(entries).toHaveLength(3);
    const byProducer = new Map(entries.map((e) => [e.producer ?? "", e]));
    expect(byProducer.get("tsc --noEmit --pretty false -p tsconfig.json")).toMatchObject({
      findings: true,
      format: "tsc",
    });
    expect(byProducer.get("tsc --noEmit --pretty false -p tsconfig.json")?.scope).toBeUndefined();
    expect(byProducer.get("tsc --noEmit --pretty false -p packages/a/tsconfig.json")).toMatchObject(
      { findings: true, scope: "packages/a", name: "packages/a/tsconfig.json" },
    );
    expect(byProducer.get("tsc --noEmit --pretty false -p packages/b/tsconfig.json")).toMatchObject(
      { findings: true, scope: "packages/b", name: "packages/b/tsconfig.json" },
    );
    // Names are the key namespace — all distinct.
    expect(new Set(entries.map((e) => e.name)).size).toBe(3);
    expect(outcome.lines.join("\n")).toContain("3 tsconfig projects");
  });

  it("wires root sibling configs as two root blocks with distinct -p pins", async () => {
    await writeFile(join(dir, "tsconfig.json"), "{}\n");
    await writeFile(join(dir, "tsconfig.tui.json"), "{}\n");
    const outcome = await runTscInit(dir, perProjectRun());
    expect(outcome.clean).toBe(false);
    const entries = wiredEntries();
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.producer).sort()).toEqual([
      "tsc --noEmit --pretty false -p tsconfig.json",
      "tsc --noEmit --pretty false -p tsconfig.tui.json",
    ]);
    expect(entries.every((e) => e.scope === undefined)).toBe(true);
  });

  it("writes only the failed project's block inert on a partial trial failure", async () => {
    await setupMonorepo(["a", "b"]);
    const outcome = await runTscInit(dir, perProjectRun("packages/a/tsconfig.json"));
    expect(outcome.clean).toBe(false);
    const entries = wiredEntries();
    const byName = new Map(entries.map((e) => [e.name ?? e.producer ?? "", e]));
    expect(byName.get("packages/a/tsconfig.json")?.findings).toBe(false);
    expect(byName.get("packages/b/tsconfig.json")?.findings).toBe(true);
    expect(byName.get("tsconfig.json")?.findings).toBe(true);
    const text = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    expect(text).toContain("# ");
    expect(outcome.lines.join("\n")).toContain("packages/a/tsconfig.json");
  });

  it("refresh drops a vanished directory's block loudly and converges", async () => {
    await setupMonorepo(["a", "b"]);
    await runTscInit(dir, perProjectRun());
    await rm(join(dir, "packages", "b"), { recursive: true, force: true });
    const outcome = await runTscInit(dir, perProjectRun(), { refresh: true });
    expect(outcome.clean).toBe(false);
    expect(outcome.lines.join("\n")).toContain("packages/b");
    const entries = wiredEntries();
    expect(entries.map((e) => e.name).sort()).toEqual([
      "packages/a/tsconfig.json",
      "tsconfig.json",
    ]);
  });

  it("refresh refuses the write when the directory persists but the project is undiscoverable", async () => {
    await setupMonorepo(["a", "b"]);
    await runTscInit(dir, perProjectRun());
    const before = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    await rm(join(dir, "packages", "b", "tsconfig.json"));
    await expect(runTscInit(dir, perProjectRun(), { refresh: true })).rejects.toThrowError(
      /undiscoverable|persists/,
    );
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toBe(before);
  });

  it("refresh reports current and writes nothing when detection matches the wired list", async () => {
    await setupMonorepo(["a"]);
    await runTscInit(dir, perProjectRun());
    const before = await readFile(join(dir, ".dev-framework.yml"), "utf8");
    const outcome = await runTscInit(dir, perProjectRun(), { refresh: true });
    expect(outcome.clean).toBe(true);
    expect(outcome.handoff).toBe(false);
    expect(await readFile(join(dir, ".dev-framework.yml"), "utf8")).toBe(before);
  });

  it("refresh converts a legacy single map to a list when a member project appears", async () => {
    await setupTsconfig();
    await runTscInit(dir, perProjectRun());
    // A workspace member appears later; refresh re-discovery converts.
    await writeFile(join(dir, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
    await mkdir(join(dir, "packages", "a"), { recursive: true });
    await writeFile(join(dir, "packages", "a", "tsconfig.json"), "{}\n");
    const outcome = await runTscInit(dir, perProjectRun(), { refresh: true });
    expect(outcome.clean).toBe(false);
    const entries = wiredEntries();
    expect(entries).toHaveLength(2);
    const byName = new Map(entries.map((e) => [e.name ?? "", e]));
    expect(byName.get("tsconfig.json")).toMatchObject({
      findings: true,
      producer: "tsc --noEmit --pretty false -p tsconfig.json",
    });
    expect(byName.get("packages/a/tsconfig.json")).toMatchObject({
      findings: true,
      scope: "packages/a",
    });
  });

  it("refresh converges a multi list back to one entry when the last member vanishes", async () => {
    await setupMonorepo(["a"]);
    await runTscInit(dir, perProjectRun());
    expect(wiredEntries()).toHaveLength(2);
    await rm(join(dir, "packages", "a"), { recursive: true, force: true });
    const outcome = await runTscInit(dir, perProjectRun(), { refresh: true });
    expect(outcome.clean).toBe(false);
    expect(outcome.lines.join("\n")).toContain("dropped packages/a/tsconfig.json");
    const entries = wiredEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      findings: true,
      producer: "tsc --noEmit --pretty false -p tsconfig.json",
    });
    expect(entries[0]?.name).toBeUndefined();
    expect(entries[0]?.scope).toBeUndefined();
  });

  it("writes and re-syncs a JSON list container (name/scope preserved)", async () => {
    await setupMonorepo(["a"]);
    await writeFile(join(dir, ".dev-framework.json"), "{}\n");
    const outcome = await runTscInit(dir, perProjectRun());
    expect(outcome.clean).toBe(false);
    const readJson = async () =>
      JSON.parse(await readFile(join(dir, ".dev-framework.json"), "utf8")) as {
        gate: { attribution: Array<Record<string, unknown>> };
      };
    let parsed = await readJson();
    expect(Array.isArray(parsed.gate.attribution)).toBe(true);
    expect(parsed.gate.attribution).toHaveLength(2);
    expect(
      parsed.gate.attribution.find((e) => e.name === "packages/a/tsconfig.json"),
    ).toMatchObject({
      scope: "packages/a",
      findings: true,
    });
    // Refresh drop path through the JSON rewriter.
    await rm(join(dir, "packages", "a"), { recursive: true, force: true });
    const refreshed = await runTscInit(dir, perProjectRun(), { refresh: true });
    expect(refreshed.clean).toBe(false);
    parsed = await readJson();
    expect(parsed.gate.attribution).toHaveLength(1);
    expect(parsed.gate.attribution[0]).toMatchObject({
      producer: "tsc --noEmit --pretty false -p tsconfig.json",
    });
    expect(parsed.gate.attribution[0]?.name).toBeUndefined();
  });

  it("refresh re-syncs producer lines when the binary prefix changes", async () => {
    await setupMonorepo(["a"]);
    await runTscInit(dir, perProjectRun());
    const npxOnly = stubRun((command) => {
      if (command[0] === "tsc" && command[1] === "--version") {
        return { ...TSC_VERSION, exitCode: 127 };
      }
      if (command[0] === "npx" && command.includes("--version")) return TSC_VERSION;
      return { ...TSC_VERSION, stdout: TSC_ERROR };
    });
    const outcome = await runTscInit(dir, npxOnly, { refresh: true });
    expect(outcome.clean).toBe(false);
    const entries = wiredEntries();
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.producer?.startsWith("npx --no-install tsc"))).toBe(true);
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
      "    check: tsc --noEmit --pretty false -p tsconfig.json",
      "    producer: tsc --noEmit --pretty false -p tsconfig.json",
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
