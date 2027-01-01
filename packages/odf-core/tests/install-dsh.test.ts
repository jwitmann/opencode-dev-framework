import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  buildManagedBlock,
  hasHandMaintainedEntry,
  installDshProfile,
  ODF_MANAGED_BEGIN,
  ODF_MANAGED_END,
  upsertManagedBlock,
} from "../src/core/install-dsh.js";

const HEADER = [
  "# Your patch layer for this dsh profile, applied after every bundle layer:",
  "# a top-level YAML array of loader patch entries (id-targeted config",
  "# overrides, disables, and insert lists; `!!js` expressions allowed).",
  "",
].join("\n");

function dumpWithRegistry(): { stdout: string; stderr: string; exitCode: number } {
  return {
    stdout: "- id: dsh-tui-agent-preset-registry\n  name: '@deepseek-ai/dsh-agent-preset-registry'",
    stderr: "",
    exitCode: 0,
  };
}

function dumpWithoutRegistry(): { stdout: string; stderr: string; exitCode: number } {
  return {
    stdout: "- id: tool-subagent\n  name: '@deepseek-ai/dsh-tool-subagent'",
    stderr: "",
    exitCode: 0,
  };
}

const PRESET_PATCH_NAME = "@deepseek-harness-tui/dsh-tui/preset-patch";

function dshTuiDump(extraRows: unknown[] = []): {
  stdout: string;
  stderr: string;
  exitCode: number;
} {
  return {
    stdout: stringifyYaml([
      { id: "dsh-tui", name: "@deepseek-harness-tui/dsh-tui" },
      { id: "dsh-tui-agent-preset-registry", name: "@deepseek-ai/dsh-agent-preset-registry" },
      ...extraRows,
    ]),
    stderr: "",
    exitCode: 0,
  };
}

function collectPresetPatchRows(patchText: string): Array<Record<string, unknown>> {
  const doc = parseYaml(patchText) as Array<Record<string, unknown>> | null;
  const rows: Array<Record<string, unknown>> = [];
  for (const item of Array.isArray(doc) ? doc : []) {
    if (item.name === PRESET_PATCH_NAME) rows.push(item);
    if (Array.isArray(item.insert)) {
      for (const child of item.insert as Array<Record<string, unknown>>) {
        if (child.name === PRESET_PATCH_NAME) rows.push(child);
      }
    }
  }
  return rows;
}

describe("install-dsh", () => {
  const tempHomes: string[] = [];
  function makeProfile(patchBody: string | null, manifest?: unknown): string {
    const home = mkdtempSync(join(tmpdir(), "odf-install-dsh-"));
    tempHomes.push(home);
    const dir = join(home, "profiles", "probe");
    mkdirSync(dir, { recursive: true });
    if (patchBody !== null) {
      writeFileSync(join(dir, "cordis.patch.yml"), patchBody, "utf8");
    }
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify(
        manifest ?? {
          name: "dsh-profile-probe",
          dependencies: { "opencode-dev-framework": "^1.0.0" },
        },
      ),
      "utf8",
    );
    return home;
  }

  it("appends a managed block, preserving user comments and entries", async () => {
    const foreign = '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n';
    const home = makeProfile(`${HEADER}${foreign}`);
    const run = vi.fn(async () => dumpWithoutRegistry());
    const result = await installDshProfile({ profile: "probe", dshHome: home, run });
    expect(result.changed).toBe(true);
    expect(result.presetIncluded).toBe(false);
    expect(result.seams).toEqual(["tools", "goals", "approval", "subagents", "systemPrompt"]);
    const written = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
    expect(written).toContain("# Your patch layer for this dsh profile");
    expect(written).toContain(foreign.trim());
    expect(written).toContain(ODF_MANAGED_BEGIN);
    expect(written).toContain(ODF_MANAGED_END);
    expect(written).toContain("name: opencode-dev-framework/dsh");
  });

  it("is idempotent: a second run changes nothing", async () => {
    const home = makeProfile(`${HEADER}`);
    const run = vi.fn(async () => dumpWithoutRegistry());
    const first = await installDshProfile({ profile: "probe", dshHome: home, run });
    expect(first.changed).toBe(true);
    const second = await installDshProfile({ profile: "probe", dshHome: home, run });
    expect(second.changed).toBe(false);
    const written = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
    expect(written.split(ODF_MANAGED_BEGIN)).toHaveLength(2);
  });

  it("includes agentPresets when the registry is detected", async () => {
    const home = makeProfile(HEADER);
    const run = vi.fn(async () => dumpWithRegistry());
    const result = await installDshProfile({ profile: "probe", dshHome: home, run });
    expect(result.presetIncluded).toBe(true);
    expect(result.seams).toContain("agentPresets");
  });

  it("honors --dist and --no-presets", async () => {
    const home = makeProfile(HEADER);
    const run = vi.fn(async () => dumpWithRegistry());
    const result = await installDshProfile({
      profile: "probe",
      dshHome: home,
      run,
      distFile: "/opt/odf/dist/adapters/dsh/index.js",
      withPresets: false,
    });
    expect(result.entryName).toBe("/opt/odf/dist/adapters/dsh/index.js");
    expect(result.seams).not.toContain("agentPresets");
    expect(run).toHaveBeenCalledTimes(1); // single composition probe (bundle + preset answers)
  });

  it("writes only the preset override when the bundle base already resolves", async () => {
    const home = makeProfile(HEADER);
    const dump =
      "entries:\n- id: odf-gates\n  name: opencode-dev-framework/dsh\n- id: tool-fs\nagent-preset-registry active\n";
    const run = vi.fn(async () => ({ stdout: dump, stderr: "", exitCode: 0 }));
    const result = await installDshProfile({ profile: "probe", dshHome: home, run });
    expect(result.changed).toBe(true);
    expect(result.presetIncluded).toBe(true);
    expect(result.seams).toContain("agentPresets");
    const written = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
    expect(written).toContain(ODF_MANAGED_BEGIN);
    expect(written).toContain("# Your patch layer for this dsh profile");
  });

  it("leaves a resolving bundle base alone when presets are unsupported", async () => {
    const home = makeProfile(HEADER);
    const dump = "entries:\n- id: odf-gates\n  name: opencode-dev-framework/dsh\n";
    const run = vi.fn(async () => ({ stdout: dump, stderr: "", exitCode: 0 }));
    const result = await installDshProfile({ profile: "probe", dshHome: home, run });
    expect(result.changed).toBe(false);
    expect(result.presetIncluded).toBe(false);
    expect(result.warnings.join(" ")).toMatch(/bundle base/);
    const written = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
    expect(written).not.toContain(ODF_MANAGED_BEGIN);
  });

  it("refuses a hand-maintained entry without --force, replaces with it", async () => {
    const hand = `${HEADER}- insert:\n    - id: odf-gates\n      name: /tmp/old.js\n`;
    const home = makeProfile(hand);
    const run = vi.fn(async () => dumpWithoutRegistry());
    await expect(installDshProfile({ profile: "probe", dshHome: home, run })).rejects.toThrow(
      /hand-maintained/,
    );
    const forced = await installDshProfile({ profile: "probe", dshHome: home, run, force: true });
    expect(forced.changed).toBe(true);
    const written = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
    expect(written).not.toContain("/tmp/old.js");
    expect(written).toContain("name: opencode-dev-framework/dsh");
    expect(written).toContain("# Your patch layer for this dsh profile");
  });

  it("dry-run writes nothing", async () => {
    const home = makeProfile(HEADER);
    const run = vi.fn(async () => dumpWithoutRegistry());
    const result = await installDshProfile({ profile: "probe", dshHome: home, run, dryRun: true });
    expect(result.changed).toBe(false);
    const written = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
    expect(written).not.toContain(ODF_MANAGED_BEGIN);
  });

  it("warns when the probe fails instead of blocking", async () => {
    const home = makeProfile(HEADER);
    const run = vi.fn(async () => {
      throw new Error("no dsh on PATH");
    });
    const result = await installDshProfile({ profile: "probe", dshHome: home, run });
    expect(result.presetIncluded).toBe(false);
    expect(result.warnings.join("\n")).toMatch(/prompt-level restriction/);
  });

  it("errors on a missing profile directory", async () => {
    const home = mkdtempSync(join(tmpdir(), "odf-install-dsh-empty-"));
    tempHomes.push(home);
    await expect(
      installDshProfile({ profile: "nope", dshHome: home, run: vi.fn() }),
    ).rejects.toThrow(/profile directory not found/);
  });

  it("detects a stale installed package without ./dsh", async () => {
    const home = makeProfile(HEADER);
    const dir = join(home, "profiles", "probe", "node_modules", "opencode-dev-framework");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "opencode-dev-framework", exports: { ".": "./dist/index.js" } }),
      "utf8",
    );
    const result = await installDshProfile({
      profile: "probe",
      dshHome: home,
      run: vi.fn(async () => dumpWithoutRegistry()),
    });
    expect(result.packageSupportsDsh).toBe(false);
    expect(result.warnings.join("\n")).toMatch(/predates DSH support/);
    expect(result.warnings.join("\n")).toContain(
      "run `dsh plugin --profile probe add opencode-dev-framework@latest`, or reinstall with --dist.",
    );
  });

  it("block builders round-trip", () => {
    const block = buildManagedBlock("opencode-dev-framework/dsh", ["tools"]);
    expect(block).toContain(ODF_MANAGED_BEGIN);
    expect(hasHandMaintainedEntry(`${HEADER}${block}`)).toBe(false);
    expect(hasHandMaintainedEntry(`${HEADER}- id: odf-gates\n`)).toBe(true);
    const merged = upsertManagedBlock(null, block);
    expect(merged).toBe(block);
  });

  it("buildManagedBlock without extraEntries stays byte-identical", () => {
    const expected = [
      ODF_MANAGED_BEGIN,
      "- insert:",
      "    - id: odf-gates",
      "      name: opencode-dev-framework/dsh",
      "- id: odf-gates",
      "  inject:",
      "    - tools",
      ODF_MANAGED_END,
      "",
    ].join("\n");
    expect(buildManagedBlock("opencode-dev-framework/dsh", ["tools"])).toBe(expected);
    expect(buildManagedBlock("opencode-dev-framework/dsh", ["tools"], [])).toBe(expected);
  });

  it("emits 3 reviewer preset-patch rows by default on dsh-tui profiles", async () => {
    const home = makeProfile(HEADER);
    const run = vi.fn(async () => dshTuiDump());
    const result = await installDshProfile({ profile: "probe", dshHome: home, run });
    expect(result.changed).toBe(true);
    const written = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
    const blockOnly = written.slice(written.indexOf(ODF_MANAGED_BEGIN));
    const managedRows = collectPresetPatchRows(blockOnly);
    expect(managedRows.map((row) => (row.config as { preset: string }).preset)).toEqual([
      "standard",
      "ptc",
      "cordis",
    ]);
    expect(managedRows.map((row) => row.id)).toEqual([
      "odf-subagent-preset-standard",
      "odf-subagent-preset-ptc",
      "odf-subagent-preset-cordis",
    ]);
    for (const row of managedRows) {
      const inner = (row.config as { config: Record<string, Record<string, unknown>> }).config;
      expect(inner["tool-subagent"]).toEqual({
        provider: "spawn",
        toolName: "subagent",
        modelSelection: true,
        modelDiscovery: true,
        allowedAgentPresets: ["odf-reviewer"],
      });
      expect("agentPreset" in inner["tool-subagent"]).toBe(false);
    }
    const parsed = parseYaml(blockOnly) as Array<{ insert?: Array<{ name: string }> }>;
    expect(parsed[0].insert?.filter((e) => e.name === PRESET_PATCH_NAME)).toHaveLength(3);
  });

  it("merges existing user preset-patch config and preserves non-managed bytes", async () => {
    const userRows = `- insert:
    - id: subagent-odf-preset-standard
      name: "${PRESET_PATCH_NAME}"
      config:
        preset: standard
        config:
          tool-subagent:
            provider: spawn
            toolName: subagent
            modelSelection: true
            modelDiscovery: false
            customOpt: 7
            allowedAgentPresets: [my-preset, odf-reviewer, my-preset]
- id: compaction-vcc-preset-takeover
  config:
    mode: !!js process.env.MODE ?? 'x'
- id: compaction-takeover-baseurl
  name: /tmp/compaction-takeover-baseurl.mjs
`;
    const original = `${HEADER}${userRows}`;
    const home = makeProfile(original);
    // Dump includes the user's existing preset-patch rows plus !!js elsewhere.
    const run = vi.fn(async () => ({
      stdout: `${stringifyYaml([
        { id: "dsh-tui", name: "@deepseek-harness-tui/dsh-tui" },
        { id: "agent-preset-registry", name: "@deepseek-ai/dsh-agent-preset-registry" },
        {
          id: "subagent-odf-preset-standard",
          name: PRESET_PATCH_NAME,
          config: {
            preset: "standard",
            config: {
              "tool-subagent": {
                provider: "spawn",
                toolName: "subagent",
                modelSelection: true,
                modelDiscovery: false,
                customOpt: 7,
                allowedAgentPresets: ["my-preset", "odf-reviewer", "my-preset"],
              },
            },
          },
        },
      ])}- id: sandbox-policy\n  config:\n    mode: !!js process.cwd()\n`,
      stderr: "",
      exitCode: 0,
    }));
    await installDshProfile({ profile: "probe", dshHome: home, run });
    const written = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
    expect(written.startsWith(`${original.trimEnd()}\n\n${ODF_MANAGED_BEGIN}`)).toBe(true);
    const rows = collectPresetPatchRows(written.slice(written.indexOf(ODF_MANAGED_BEGIN)));
    expect(rows).toHaveLength(3);
    const standard = (rows[0].config as { config: Record<string, Record<string, unknown>> }).config[
      "tool-subagent"
    ];
    expect(standard).toEqual({
      provider: "spawn",
      toolName: "subagent",
      modelSelection: true,
      modelDiscovery: false,
      customOpt: 7,
      allowedAgentPresets: ["my-preset", "odf-reviewer"],
    });
  });

  it("emits zero preset-patch rows on non-dsh-tui profiles or withReviewerAllowlist: false", async () => {
    const nonTuiHome = makeProfile(HEADER);
    await installDshProfile({
      profile: "probe",
      dshHome: nonTuiHome,
      run: vi.fn(async () => dumpWithRegistry()),
    });
    const nonTuiWritten = readFileSync(
      join(nonTuiHome, "profiles", "probe", "cordis.patch.yml"),
      "utf8",
    );
    expect(collectPresetPatchRows(nonTuiWritten)).toHaveLength(0);

    const optOutHome = makeProfile(HEADER);
    await installDshProfile({
      profile: "probe",
      dshHome: optOutHome,
      withReviewerAllowlist: false,
      run: vi.fn(async () => dshTuiDump()),
    });
    const optOutWritten = readFileSync(
      join(optOutHome, "profiles", "probe", "cordis.patch.yml"),
      "utf8",
    );
    expect(collectPresetPatchRows(optOutWritten)).toHaveLength(0);
  });

  it("skips a preset whose existing tool-subagent sets agentPreset and warns", async () => {
    const home = makeProfile(HEADER);
    const existing = {
      id: "user-standard",
      name: PRESET_PATCH_NAME,
      config: {
        preset: "standard",
        config: { "tool-subagent": { agentPreset: "fixed", allowedAgentPresets: ["x"] } },
      },
    };
    const result = await installDshProfile({
      profile: "probe",
      dshHome: home,
      run: vi.fn(async () => dshTuiDump([existing])),
    });
    expect(result.warnings.join("\n")).toMatch(/standard.*agentPreset/);
    const written = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
    const rows = collectPresetPatchRows(written);
    expect(rows.map((r) => (r.config as { preset: string }).preset)).toEqual(["ptc", "cordis"]);
  });

  it("is idempotent across normal and bundleMode paths even when dump reflects written rows", async () => {
    for (const bundleMode of [false, true]) {
      const home = makeProfile(HEADER);
      const base = dshTuiDump();
      const baseDoc = parseYaml(base.stdout) as unknown[];
      const run = vi.fn(async () => {
        const patch = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
        const doc = [...baseDoc];
        if (bundleMode) doc.push({ id: "odf-gates", name: "opencode-dev-framework/dsh" });
        for (const row of collectPresetPatchRows(patch)) doc.push(row);
        return { stdout: stringifyYaml(doc), stderr: "", exitCode: 0 };
      });
      const first = await installDshProfile({ profile: "probe", dshHome: home, run });
      expect(first.changed).toBe(true);
      const afterFirst = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
      expect(collectPresetPatchRows(afterFirst)).toHaveLength(3);
      const second = await installDshProfile({ profile: "probe", dshHome: home, run });
      expect(second.changed).toBe(false);
      const afterSecond = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
      expect(afterSecond).toBe(afterFirst);
    }
  });

  it("ignores ODF's own prior rows on rerun so user edits win", async () => {
    let userToolConfig: Record<string, unknown> = {
      modelDiscovery: false,
      customOpt: 7,
      allowedAgentPresets: ["my-preset"],
    };
    const home = makeProfile(HEADER);
    const baseDoc = parseYaml(dshTuiDump().stdout) as unknown[];
    const run = vi.fn(async () => {
      const patch = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
      const doc = [
        ...baseDoc,
        {
          id: "user-standard",
          name: PRESET_PATCH_NAME,
          config: { preset: "standard", config: { "tool-subagent": userToolConfig } },
        },
        ...collectPresetPatchRows(patch),
      ];
      return { stdout: stringifyYaml(doc), stderr: "", exitCode: 0 };
    });
    await installDshProfile({ profile: "probe", dshHome: home, run });
    userToolConfig = { modelDiscovery: true, allowedAgentPresets: ["other-preset"] };
    await installDshProfile({ profile: "probe", dshHome: home, run });
    const written = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
    const rows = collectPresetPatchRows(written);
    const standard = (rows[0].config as { config: Record<string, Record<string, unknown>> }).config[
      "tool-subagent"
    ];
    expect(standard.modelDiscovery).toBe(true);
    expect("customOpt" in standard).toBe(false);
    expect(standard.allowedAgentPresets).toEqual(["other-preset", "odf-reviewer"]);
  });

  it("uses clean stdout despite stderr noise and skips stock-only rows when dump fails", async () => {
    const dshTuiManifest = {
      name: "probe",
      dependencies: {
        "opencode-dev-framework": "^1.0.0",
        "@deepseek-harness-tui/dsh-tui": "0.22.2",
      },
    };
    const userRow = {
      id: "user-standard",
      name: PRESET_PATCH_NAME,
      config: {
        preset: "standard",
        config: { "tool-subagent": { modelDiscovery: false, customOpt: 9 } },
      },
    };
    const noisyHome = makeProfile(HEADER, dshTuiManifest);
    await installDshProfile({
      profile: "probe",
      dshHome: noisyHome,
      run: vi.fn(async () => {
        const base = dshTuiDump([userRow]);
        return { stdout: base.stdout, stderr: "dsh: patch warning: skipped row x\n", exitCode: 0 };
      }),
    });
    const noisyWritten = readFileSync(
      join(noisyHome, "profiles", "probe", "cordis.patch.yml"),
      "utf8",
    );
    const noisyStandard = (
      collectPresetPatchRows(noisyWritten)[0].config as {
        config: Record<string, Record<string, unknown>>;
      }
    ).config["tool-subagent"];
    expect(noisyStandard.modelDiscovery).toBe(false);
    expect(noisyStandard.customOpt).toBe(9);

    const tuiYaml = dshTuiDump().stdout;
    for (const failing of [
      { stdout: tuiYaml, stderr: "boom", exitCode: 1 },
      {
        stdout: `${tuiYaml}- id: broken\n  config: [unclosed\n`,
        stderr: "",
        exitCode: 0,
      },
    ]) {
      const failHome = makeProfile(HEADER, dshTuiManifest);
      const result = await installDshProfile({
        profile: "probe",
        dshHome: failHome,
        run: vi.fn(async () => failing),
      });
      expect(result.warnings.join("\n")).toMatch(/reviewer allowlist skipped/);
      const written = readFileSync(join(failHome, "profiles", "probe", "cordis.patch.yml"), "utf8");
      expect(collectPresetPatchRows(written)).toHaveLength(0);
    }
  });

  it("ignores disabled preset-patch rows and non-array allowedAgentPresets", async () => {
    const home = makeProfile(HEADER);
    const disabledRow = {
      id: "disabled-standard",
      name: PRESET_PATCH_NAME,
      disabled: true,
      config: {
        preset: "standard",
        config: { "tool-subagent": { modelDiscovery: false, agentPreset: "fixed" } },
      },
    };
    const dynamicAllowed = {
      id: "dynamic-ptc",
      name: PRESET_PATCH_NAME,
      config: {
        preset: "ptc",
        config: { "tool-subagent": { allowedAgentPresets: { __jsExpr: "process.env.P" } } },
      },
    };
    const result = await installDshProfile({
      profile: "probe",
      dshHome: home,
      run: vi.fn(async () => dshTuiDump([disabledRow, dynamicAllowed])),
    });
    const written = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
    const rows = collectPresetPatchRows(written);
    expect(rows.map((r) => (r.config as { preset: string }).preset)).toEqual([
      "standard",
      "cordis",
    ]);
    const standard = (rows[0].config as { config: Record<string, Record<string, unknown>> }).config[
      "tool-subagent"
    ];
    expect(standard.modelDiscovery).toBe(true);
    expect(standard.allowedAgentPresets).toEqual(["odf-reviewer"]);
    expect(result.warnings.join("\n")).toMatch(/ptc.*allowedAgentPresets/);
  });

  it("round-trips !!js values inside tool-subagent config without mapping leak", async () => {
    const home = makeProfile(HEADER);
    const dump =
      "- id: dsh-tui\n  name: '@deepseek-harness-tui/dsh-tui'\n" +
      "- id: reg\n  name: '@deepseek-ai/dsh-agent-preset-registry'\n" +
      `- id: user-standard\n  name: '${PRESET_PATCH_NAME}'\n  config:\n    preset: standard\n` +
      "    config:\n      tool-subagent:\n        modelDiscovery: true\n" +
      "        customExpr: !!js process.env.CUSTOM ?? true\n" +
      "        allowedAgentPresets: [keep-me]\n";
    await installDshProfile({
      profile: "probe",
      dshHome: home,
      run: vi.fn(async () => ({ stdout: dump, stderr: "", exitCode: 0 })),
    });
    const written = readFileSync(join(home, "profiles", "probe", "cordis.patch.yml"), "utf8");
    expect(written).toContain("customExpr: !!js process.env.CUSTOM ?? true");
    expect(written).not.toContain("__jsExpr:");
    expect(written).toContain("- keep-me");
  });

  afterEach(() => {
    for (const home of tempHomes.splice(0)) {
      rmSync(home, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });
});
