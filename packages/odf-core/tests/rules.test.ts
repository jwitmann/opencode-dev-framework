import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../src/core/config";
import {
  BUNDLED_CONSTITUTION_DIR,
  CONSTITUTION_PREFIX_LENGTH,
  constitutionPresent,
  injectConstitution,
  LOCAL_RULES_DIR,
  loadConstitution,
} from "../src/core/rules";
import type { Config, ResolvedConfig } from "../src/core/types";

const CONFIG_PATH = "/project/.opencode-dev-framework.yml";

const bundledReads = vi.hoisted(() => ({ count: 0 }));

// Count reads under the packaged `rules/` directory without changing
// filesystem behavior: every other call delegates to the original, so
// temp-dir fixtures stay real. The packaged dir lives under the
// `opencode-dev-framework` package root; project-local rule dirs
// (`.dev-framework/rules`, `odf-rules-*` temp fixtures) never match.
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const touchesBundled = (target: unknown): boolean =>
    typeof target === "string" && target.includes("opencode-dev-framework/rules");
  return {
    ...original,
    readdir: (async (...args: Parameters<typeof original.readdir>) => {
      if (touchesBundled(args[0])) {
        bundledReads.count += 1;
      }
      return original.readdir(...args);
    }) as typeof original.readdir,
    readFile: (async (...args: Parameters<typeof original.readFile>) => {
      if (touchesBundled(args[0])) {
        bundledReads.count += 1;
      }
      return original.readFile(...args);
    }) as typeof original.readFile,
  };
});

function resolve(raw: Config): ResolvedConfig {
  return resolveConfig(raw, CONFIG_PATH);
}

async function makeTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "odf-rules-"));
}

describe("bundled constitution", () => {
  it("loads all numbered rule files from the bundled rules directory", async () => {
    const result = await loadConstitution(resolve({ profile: "standard" }));
    expect(result.source).toBe("bundled");
    expect(result.constitution).toContain("Activation Gate");
    expect(result.constitution).toContain("Quality Bar");
    expect(result.constitution).toContain("Match Existing Patterns");
    expect(result.constitution).toContain("Testing Discipline");
    expect(result.constitution).toContain("Delegation");
    expect(BUNDLED_CONSTITUTION_DIR).toMatch(/rules$/);
  });

  it("pins per-host review-battery ownership and keeps agent_preset DSH-only", async () => {
    const { constitution } = await loadConstitution(resolve({ profile: "standard" }));
    expect(constitution).toContain("ODF never auto-dispatches reviewers");
    expect(constitution).toContain("alternatives for the same");
    expect(constitution).toContain('agent_preset: "odf-reviewer"');
    expect(constitution).toContain("wait_agent");
    expect(constitution).toContain("**On Pi**");
    const piStart = constitution.indexOf("**On Pi**");
    const piEnd = constitution.indexOf("## The specialists", piStart);
    expect(piStart).toBeGreaterThan(0);
    expect(piEnd).toBeGreaterThan(piStart);
    const piBullet = constitution.slice(piStart, piEnd);
    expect(piBullet).not.toContain("agent_preset");
    expect(piBullet).toContain("synchronously");
  });

  it("peer-review template branches host battery ownership rather than unconditional subagent fan-out", async () => {
    const templatePath = join(
      BUNDLED_CONSTITUTION_DIR,
      "..",
      "templates",
      ".opencode",
      "skills",
      "peer-review",
      "SKILL.md",
    );
    const template = await readFile(templatePath, "utf8");
    expect(template).not.toContain("Delegate each as a subagent");
    expect(template).toContain("run the three checks **inline**");
    expect(template).toContain('agent_preset: "odf-reviewer"');
    expect(template).toContain("wait_agent");
  });
});

describe("loadConstitution", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("returns null for the off profile without reading anything", async () => {
    const result = await loadConstitution(resolve({ profile: "off" }), dir);
    expect(result.constitution).toBeNull();
    expect(result.source).toBeNull();
    expect(result.warning).toBeUndefined();
  });

  it("loads the bundled constitution when none is configured", async () => {
    const result = await loadConstitution(resolve({ profile: "standard" }), dir);
    expect(result.source).toBe("bundled");
    expect(result.constitution).toBeTruthy();
    expect(result.warning).toBeUndefined();
  });

  it("replaces the bundled constitution with explicit rules files", async () => {
    await writeFile(join(dir, "TEAM.md"), "# Team Rules\nDo the thing.");
    const result = await loadConstitution(
      resolve({ profile: "standard", rules: ["TEAM.md"] }),
      dir,
    );
    expect(result.source).toBe("custom");
    expect(result.constitution).toContain("Team Rules");
    expect(result.constitution).not.toContain("Quality Bar");
  });

  it("appends explicit rules files to the bundled constitution when mode is append", async () => {
    await writeFile(join(dir, "TEAM.md"), "# Team Rules\nDo the thing.");
    const result = await loadConstitution(
      resolve({ profile: "standard", rules: { mode: "append", files: ["TEAM.md"] } }),
      dir,
    );
    expect(result.source).toBe("bundled");
    expect(result.constitution).toContain("Quality Bar");
    expect(result.constitution).toContain("Team Rules");
    expect(result.constitution?.indexOf("Quality Bar")).toBeLessThan(
      result.constitution?.indexOf("Team Rules") ?? 0,
    );
  });

  it("skips the bundled read when append mode has a local override (plan 33 WP-15)", async () => {
    await writeFile(join(dir, "TEAM.md"), "# Team Rules\nDo the thing.");
    const localDir = join(dir, LOCAL_RULES_DIR);
    await mkdir(localDir, { recursive: true });
    await writeFile(join(localDir, "99-local.md"), "# Local Rule");
    bundledReads.count = 0;
    const result = await loadConstitution(
      resolve({ profile: "standard", rules: { mode: "append", files: ["TEAM.md"] } }),
      dir,
    );
    expect(result.source).toBe("custom");
    expect(result.constitution).toContain("Local Rule");
    expect(result.constitution).toContain("Team Rules");
    expect(result.constitution).not.toContain("Quality Bar");
    // The winning local override makes the bundled directory unread.
    expect(bundledReads.count).toBe(0);
  });

  it("still reads the bundled constitution when append mode has no local override", async () => {
    await writeFile(join(dir, "TEAM.md"), "# Team Rules\nDo the thing.");
    bundledReads.count = 0;
    const result = await loadConstitution(
      resolve({ profile: "standard", rules: { mode: "append", files: ["TEAM.md"] } }),
      dir,
    );
    expect(result.source).toBe("bundled");
    expect(result.constitution).toContain("Quality Bar");
    expect(bundledReads.count).toBeGreaterThan(0);
  });

  it("discovers local .dev-framework/rules/*.md overrides", async () => {
    const localDir = join(dir, LOCAL_RULES_DIR);
    await mkdir(localDir, { recursive: true });
    await writeFile(join(localDir, "99-local.md"), "# Local Rule");
    const result = await loadConstitution(resolve({ profile: "standard" }), dir);
    expect(result.source).toBe("custom");
    expect(result.constitution).toContain("Local Rule");
    expect(result.constitution).not.toContain("Quality Bar");
  });

  it("reads legacy-home local rules when no new-home rules exist", async () => {
    const legacyDir = join(dir, ".opencode/opencode-dev-framework/rules");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(join(legacyDir, "99-legacy.md"), "# Legacy Rule");
    const result = await loadConstitution(resolve({ profile: "standard" }), dir);
    expect(result.source).toBe("custom");
    expect(result.constitution).toContain("Legacy Rule");
  });

  it("prefers new-home rules when both homes exist", async () => {
    const legacyDir = join(dir, ".opencode/opencode-dev-framework/rules");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(join(legacyDir, "99-legacy.md"), "# Legacy Rule");
    const localDir = join(dir, LOCAL_RULES_DIR);
    await mkdir(localDir, { recursive: true });
    await writeFile(join(localDir, "99-local.md"), "# Local Rule");
    const result = await loadConstitution(resolve({ profile: "standard" }), dir);
    expect(result.constitution).toContain("Local Rule");
    expect(result.constitution).not.toContain("Legacy Rule");
  });

  it("falls back to bundled rules when the local override directory is empty", async () => {
    await mkdir(join(dir, LOCAL_RULES_DIR), { recursive: true });
    const result = await loadConstitution(resolve({ profile: "standard" }), dir);
    expect(result.source).toBe("bundled");
    expect(result.constitution).toContain("Quality Bar");
  });

  it("warns and skips missing explicit rules files", async () => {
    const result = await loadConstitution(
      resolve({ profile: "standard", rules: ["missing.md"] }),
      dir,
    );
    expect(result.source).toBeNull();
    expect(result.constitution).toBeNull();
    expect(result.warning).toContain("missing.md");
  });

  it("injects the configured style guide", async () => {
    await writeFile(join(dir, "STYLE.md"), "Use 2 spaces.");
    const result = await loadConstitution(
      resolve({ profile: "standard", style_guide: "STYLE.md" }),
      dir,
    );
    expect(result.constitution).toContain("Quality Bar");
    expect(result.constitution).toContain("Style Guide");
    expect(result.constitution).toContain("Use 2 spaces.");
  });

  it("warns when the configured style guide is missing", async () => {
    const result = await loadConstitution(
      resolve({ profile: "standard", style_guide: "missing.md" }),
      dir,
    );
    expect(result.warning).toContain("missing.md");
    expect(result.constitution).toContain("Quality Bar");
  });

  it("auto-discovers a style guide file when style_guide is not configured", async () => {
    await writeFile(join(dir, "CONTRIBUTING.md"), "# Contributing\nBe kind.");
    const result = await loadConstitution(resolve({ profile: "standard" }), dir);
    expect(result.constitution).toContain("# Style Guide");
    expect(result.constitution).toContain("Be kind.");
  });

  it("auto-discovers docs/STYLE.md before CONTRIBUTING.md", async () => {
    await writeFile(join(dir, "CONTRIBUTING.md"), "# Contributing");
    await mkdir(join(dir, "docs"), { recursive: true });
    await writeFile(join(dir, "docs", "STYLE.md"), "# Docs Style");
    const result = await loadConstitution(resolve({ profile: "standard" }), dir);
    expect(result.constitution).toContain("Docs Style");
    expect(result.constitution).not.toContain("Contributing");
  });

  it("uses explicit style_guide over auto-discovery", async () => {
    await writeFile(join(dir, "CONTRIBUTING.md"), "# Contributing");
    await writeFile(join(dir, "TEAM.md"), "# Team");
    const result = await loadConstitution(
      resolve({ profile: "standard", style_guide: "TEAM.md" }),
      dir,
    );
    expect(result.constitution).toContain("# Team");
    expect(result.constitution).not.toContain("Contributing");
  });
});

describe("injectConstitution", () => {
  it("appends the constitution to the last system prompt entry", () => {
    expect(injectConstitution(["You are helpful."], "RULES")).toEqual([
      "You are helpful.\n\nRULES",
    ]);
  });

  it("returns a single-entry array when system is empty", () => {
    expect(injectConstitution([], "RULES")).toEqual(["RULES"]);
  });

  it("returns the array unchanged when constitution is null", () => {
    const system = ["You are helpful."];
    expect(injectConstitution(system, null)).toBe(system);
  });

  it("does not inject twice when already present", () => {
    const system = ["header\n\nRULES"];
    expect(injectConstitution(system, "RULES")).toBe(system);
  });

  it("does not inject when an existing entry already contains the text", () => {
    const system = ["header\nRULES\nfooter"];
    expect(injectConstitution(system, "RULES")).toBe(system);
  });

  it("appends to the last entry when there are multiple system parts", () => {
    expect(injectConstitution(["part 1", "part 2"], "RULES")).toEqual([
      "part 1",
      "part 2\n\nRULES",
    ]);
  });
});

describe("constitutionPresent", () => {
  const constitution = `${"x".repeat(CONSTITUTION_PREFIX_LENGTH)}-tail-marker`;

  it("detects the constitution in any system part", () => {
    expect(
      constitutionPresent([{ text: "hello" }, { text: `pre ${constitution} post` }], constitution),
    ).toBe(true);
  });

  it("returns false when the constitution is absent", () => {
    expect(constitutionPresent([{ text: "hello" }, { text: "world" }], constitution)).toBe(false);
  });

  it("returns false for an empty system array", () => {
    expect(constitutionPresent([], constitution)).toBe(false);
  });

  it("rejects a part containing only the prefix (fast-precheck decoy)", () => {
    const prefixOnly = constitution.slice(0, CONSTITUTION_PREFIX_LENGTH);
    expect(constitutionPresent([{ text: `pre ${prefixOnly} post` }], constitution)).toBe(false);
  });

  it("handles constitutions shorter than the prefix length", () => {
    expect(constitutionPresent([{ text: "ab" }], "abc")).toBe(false);
    expect(constitutionPresent([{ text: "xabcx" }], "abc")).toBe(true);
  });
});
