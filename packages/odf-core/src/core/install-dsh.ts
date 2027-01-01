import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseDocument, stringify as stringifyYaml } from "yaml";
import { runCommand as defaultRunCommand, type RunCommand } from "./host.js";

/**
 * One-command DSH profile wiring (`df install-dsh`). Writes a managed block
 * into the profile's `cordis.patch.yml` — never rewrites user content:
 * everything outside the markers is preserved byte-for-byte, so user
 * comments and foreign entries survive every run.
 */

export const ODF_ENTRY_ID = "odf-gates";
/** Default entry name (npm-first): resolves once the package ships `./dsh`. */
export const ODF_NPM_SPEC = "opencode-dev-framework/dsh";
export const ODF_MANAGED_BEGIN =
  "# BEGIN odf-gates (managed by `df install-dsh` — do not hand-edit)";
export const ODF_MANAGED_END = "# END odf-gates";
/** Seams every profile provides. `agentPresets` joins only where detected.
 * `systemPrompt` carries the hidden constitution section (plan 34) — a core
 * service, present in every composition, so it belongs in the base set. */
export const ODF_BASE_SEAMS = ["tools", "goals", "approval", "subagents", "systemPrompt"];

const PRESET_PATCH_MODULE = "@deepseek-harness-tui/dsh-tui/preset-patch";
const REVIEWER_ALLOWLIST_PRESETS = ["standard", "ptc", "cordis"] as const;
const STOCK_TOOL_SUBAGENT_CONFIG: Record<string, unknown> = {
  provider: "spawn",
  toolName: "subagent",
  modelSelection: true,
  modelDiscovery: true,
};
const JS_EXPR_TAG = {
  tag: "tag:yaml.org,2002:js",
  identify: (value: unknown): boolean => isRecord(value) && typeof value.__jsExpr === "string",
  resolve: (value: unknown): unknown => ({ __jsExpr: value }),
  stringify: (item: { value: unknown }): string =>
    String((item.value as { __jsExpr: unknown }).__jsExpr),
};

export interface InstallDshOptions {
  profile: string;
  dshHome?: string;
  /** Local adapter build (absolute path). Mutually exclusive with packageSpec. */
  distFile?: string;
  /** Package specifier. Defaults to {@link ODF_NPM_SPEC} (npm-first). */
  packageSpec?: string;
  /** Preset seam: auto-detect (default), force on, or force off. */
  withPresets?: "auto" | true | false;
  /** Expose `agent_preset: "odf-reviewer"` on `subagent` in `dsh-tui` presets
   * via `preset-patch` rows (default true when `agentPresets` is included;
   * set false or pass `--no-reviewer-allowlist` to opt out). */
  withReviewerAllowlist?: boolean;
  /** Replace a hand-maintained (unmarked) odf-gates entry. */
  force?: boolean;
  dryRun?: boolean;
  dshBin?: string;
  run?: RunCommand;
}

export interface InstallDshResult {
  profileDir: string;
  patchFile: string;
  createdPatchFile: boolean;
  changed: boolean;
  entryName: string;
  seams: string[];
  presetIncluded: boolean;
  packageSupportsDsh: boolean | undefined;
  warnings: string[];
}

export function resolveDshHome(explicit?: string): string {
  const fromEnv = process.env.DSH_HOME;
  return (
    explicit ?? (typeof fromEnv === "string" && fromEnv !== "" ? fromEnv : join(homedir(), ".dsh"))
  );
}

/** Probe one composed dump for preset-registry presence AND an
 * already-resolving `odf-gates` entry (bundle-provided base). A single
 * read-only subprocess call answers both; any failure degrades to
 * "absent / unsupported". */
export async function probeComposition(
  run: RunCommand,
  dshBin: string,
  profile: string,
): Promise<{
  dump: string;
  stdout: string;
  exitCode: number;
  presetsSupported: boolean;
  bundleEntry: boolean;
}> {
  const empty = { dump: "", stdout: "", exitCode: 1, presetsSupported: false, bundleEntry: false };
  try {
    const probe = await run([dshBin, "--profile", profile, "--dump-config"], {});
    const dump = `${probe.stdout}\n${probe.stderr}`;
    return {
      dump,
      stdout: probe.stdout,
      exitCode: probe.exitCode,
      presetsSupported: /agent-preset-registry|agent-presets/i.test(dump),
      bundleEntry: /(^|\n)\s*-\s*id:\s*odf-gates\b/.test(dump),
    };
  } catch {
    return empty;
  }
}

/** Probe the composed tree for the agent-preset registry. False on any failure. */
export async function detectPresetSupport(
  run: RunCommand,
  dshBin: string,
  profile: string,
): Promise<boolean> {
  return (await probeComposition(run, dshBin, profile)).presetsSupported;
}

/** Whether the profile's installed package already ships `./dsh`. Unknown on any failure. */
export async function checkPackageSupportsDsh(profileDir: string): Promise<boolean | undefined> {
  try {
    const manifestRaw = await readFile(join(profileDir, "package.json"), "utf8");
    const manifest = JSON.parse(manifestRaw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const version =
      manifest.dependencies?.["opencode-dev-framework"] ??
      manifest.devDependencies?.["opencode-dev-framework"];
    if (version === undefined) {
      return undefined;
    }
    const installedRaw = await readFile(
      join(profileDir, "node_modules", "opencode-dev-framework", "package.json"),
      "utf8",
    );
    const installed = JSON.parse(installedRaw) as { exports?: unknown };
    return (
      typeof installed.exports === "object" &&
      installed.exports !== null &&
      "./dsh" in installed.exports
    );
  } catch {
    return undefined;
  }
}

export function buildManagedBlock(
  entryName: string,
  seams: string[],
  extraEntries?: Array<Record<string, unknown>>,
): string {
  const extraLines =
    extraEntries !== undefined && extraEntries.length > 0
      ? stringifyYaml(extraEntries, { customTags: [JS_EXPR_TAG] })
          .trimEnd()
          .split("\n")
          .map((line) => `    ${line}`)
      : [];
  const lines = [
    ODF_MANAGED_BEGIN,
    "- insert:",
    `    - id: ${ODF_ENTRY_ID}`,
    `      name: ${entryName}`,
    ...extraLines,
    `- id: ${ODF_ENTRY_ID}`,
    "  inject:",
    ...seams.map((seam) => `    - ${seam}`),
    ODF_MANAGED_END,
  ];
  return `${lines.join("\n")}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Top-level composed entries (plus `insert` children when a caller supplies raw patch YAML).
 * Returns null when the dump is not a clean YAML sequence. */
function collectDumpEntries(dump: string): Array<Record<string, unknown>> | null {
  try {
    const doc = parseDocument(dump, {
      customTags: [JS_EXPR_TAG],
      logLevel: "silent",
    });
    if (doc.errors.length > 0) return null;
    const parsed: unknown = doc.toJS();
    if (!Array.isArray(parsed)) return null;
    const out: Array<Record<string, unknown>> = [];
    for (const item of parsed) {
      if (!isRecord(item)) continue;
      out.push(item);
      if (Array.isArray(item.insert)) {
        for (const child of item.insert) {
          if (isRecord(child)) out.push(child);
        }
      }
    }
    return out;
  } catch {
    return null;
  }
}

async function profileUsesDshTui(
  entries: Array<Record<string, unknown>>,
  profileDir: string,
): Promise<boolean> {
  if (
    entries.some(
      (entry) =>
        typeof entry.name === "string" && /^@deepseek-harness-tui\/dsh-tui(\/|$)/.test(entry.name),
    )
  ) {
    return true;
  }
  try {
    const manifest = JSON.parse(await readFile(join(profileDir, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return (
      manifest.dependencies?.["@deepseek-harness-tui/dsh-tui"] !== undefined ||
      manifest.devDependencies?.["@deepseek-harness-tui/dsh-tui"] !== undefined
    );
  } catch {
    return false;
  }
}

/** Build the `preset-patch` rows exposing `agent_preset: "odf-reviewer"` on
 * `standard`, `ptc`, and `cordis` (the `dsh-tui` presets mounting `tool-subagent`).
 * Stock defaults keep wholesale row replacement lossless; existing user
 * `preset-patch` config keys and `allowedAgentPresets` are merged, never dropped. */
async function buildReviewerAllowlistEntries(
  dump: string | null,
  profileDir: string,
): Promise<{ entries: Array<Record<string, unknown>>; warnings: string[] }> {
  const entries = dump === null ? null : collectDumpEntries(dump);
  const isTui =
    (entries !== null && (await profileUsesDshTui(entries, profileDir))) ||
    (await profileUsesDshTui([], profileDir)) ||
    (dump !== null && dump.includes("@deepseek-harness-tui/dsh-tui"));
  if (!isTui) {
    return { entries: [], warnings: [] };
  }
  if (entries === null) {
    return {
      entries: [],
      warnings: [
        "reviewer allowlist skipped: could not read a clean --dump-config sequence (exit 0); rerun `df install-dsh` once the dump succeeds rather than overwrite custom tool-subagent settings with stock defaults.",
      ],
    };
  }

  const existing = new Map<
    string,
    { toolConfig: Record<string, unknown>; allowed: string[]; nonArrayAllowed: boolean }
  >();
  for (const entry of entries) {
    if (entry.name !== PRESET_PATCH_MODULE || !isRecord(entry.config)) continue;
    // Never feed ODF's own previously emitted rows back in as user input, and
    // ignore disabled (or conditionally disabled) rows like presetPatches does.
    if (typeof entry.id === "string" && entry.id.startsWith("odf-subagent-preset-")) continue;
    if (entry.disabled) continue;
    const preset = entry.config.preset;
    const rows = entry.config.config;
    if (typeof preset !== "string" || !isRecord(rows) || !isRecord(rows["tool-subagent"])) {
      continue;
    }
    const toolSubagent = rows["tool-subagent"];
    const slot = existing.get(preset) ?? {
      toolConfig: { ...STOCK_TOOL_SUBAGENT_CONFIG },
      allowed: [],
      nonArrayAllowed: false,
    };
    slot.toolConfig = { ...slot.toolConfig, ...toolSubagent };
    if (toolSubagent.allowedAgentPresets !== undefined) {
      if (Array.isArray(toolSubagent.allowedAgentPresets)) {
        for (const item of toolSubagent.allowedAgentPresets) {
          if (typeof item === "string" && !slot.allowed.includes(item)) slot.allowed.push(item);
        }
      } else {
        slot.nonArrayAllowed = true;
      }
    }
    existing.set(preset, slot);
  }

  const out: Array<Record<string, unknown>> = [];
  const warnings: string[] = [];
  for (const preset of REVIEWER_ALLOWLIST_PRESETS) {
    const slot = existing.get(preset);
    const toolConfig = { ...STOCK_TOOL_SUBAGENT_CONFIG, ...slot?.toolConfig };
    if (slot?.nonArrayAllowed) {
      warnings.push(
        `reviewer allowlist skipped for preset "${preset}": existing allowedAgentPresets is not a static array (user config preserved).`,
      );
      continue;
    }
    if (toolConfig.agentPreset !== undefined) {
      warnings.push(
        `reviewer allowlist skipped for preset "${preset}": existing tool-subagent config sets agentPreset (user config preserved).`,
      );
      continue;
    }
    const allowed = [...(slot?.allowed ?? [])];
    if (!allowed.includes("odf-reviewer")) allowed.push("odf-reviewer");
    toolConfig.allowedAgentPresets = allowed;
    out.push({
      id: `odf-subagent-preset-${preset}`,
      name: PRESET_PATCH_MODULE,
      config: { preset, config: { "tool-subagent": toolConfig } },
    });
  }
  return { entries: out, warnings };
}

/** True when the text already carries our managed block (idempotent reruns). */
export function hasManagedBlock(patchText: string): boolean {
  return patchText.includes(ODF_MANAGED_BEGIN);
}

/** True when an odf-gates entry exists OUTSIDE the managed block. */
export function hasHandMaintainedEntry(patchText: string): boolean {
  const withoutManaged = patchText.replace(
    new RegExp(
      `${escapeRegExp(ODF_MANAGED_BEGIN)}[\\s\\S]*?${escapeRegExp(ODF_MANAGED_END)}\n?`,
      "g",
    ),
    "",
  );
  return new RegExp(`(^|\\n)\\s*(-\\s+id:\\s+${ODF_ENTRY_ID}\\b|id:\\s+${ODF_ENTRY_ID}\\b)`).test(
    withoutManaged,
  );
}

export function upsertManagedBlock(patchText: string | null, block: string): string {
  const previous = patchText ?? "";
  const stripped = previous.replace(
    new RegExp(
      `${escapeRegExp(ODF_MANAGED_BEGIN)}[\\s\\S]*?${escapeRegExp(ODF_MANAGED_END)}\n?`,
      "g",
    ),
    "",
  );
  const trimmed = stripped.replace(/\s+$/, "");
  return trimmed === "" ? block : `${trimmed}\n\n${block}`;
}

/**
 * Remove unmarked odf-gates entries (force mode): a header line naming the
 * id plus its more-indented continuation lines. Foreign entries and comments
 * are untouched — only lines that DECLARE the id match.
 */
export function removeUnmarkedEntries(patchText: string): string {
  const lines = patchText.split("\n");
  const kept: string[] = [];
  let skippingIndent: number | null = null;
  for (const line of lines) {
    if (skippingIndent !== null) {
      const indent = line.match(/^\s*/)?.[0].length ?? 0;
      if (line.trim() === "" || indent > skippingIndent) {
        continue;
      }
      skippingIndent = null;
    }
    const header = line.match(/^(\s*)(?:-\s+id|id):\s+odf-gates\b/);
    if (header !== null) {
      skippingIndent = header[1].length;
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function installDshProfile(options: InstallDshOptions): Promise<InstallDshResult> {
  const {
    profile,
    distFile,
    packageSpec = ODF_NPM_SPEC,
    withPresets = "auto",
    withReviewerAllowlist = true,
    force = false,
    dryRun = false,
    dshBin = "dsh",
    run = defaultRunCommand,
  } = options;
  if (distFile !== undefined && options.packageSpec !== undefined) {
    throw new Error("df install-dsh: --dist and --package are mutually exclusive");
  }
  const profileDir = join(resolveDshHome(options.dshHome), "profiles", profile);
  if (!(await fileExists(profileDir))) {
    throw new Error(
      `df install-dsh: profile directory not found: ${profileDir} (create it with \`dsh plugin --profile ${profile} ...\` first)`,
    );
  }
  const entryName = distFile ?? packageSpec;
  const warnings: string[] = [];
  const explicitEntry = distFile !== undefined;

  const patchFile = join(profileDir, "cordis.patch.yml");
  const existing = (await fileExists(patchFile)) ? await readFile(patchFile, "utf8") : null;
  const handMaintained = !force && existing !== null && hasHandMaintainedEntry(existing);
  if (handMaintained) {
    throw new Error(
      "df install-dsh: a hand-maintained odf-gates entry already exists in cordis.patch.yml (refusing to touch it; rerun with --force to replace it with the managed block)",
    );
  }

  // One read-only probe answers preset support AND whether the bundle
  // layer already provides the entry (post-release world).
  const probe = await probeComposition(run, dshBin, profile);
  const bundleMode =
    !explicitEntry && existing !== null && !hasManagedBlock(existing) && probe.bundleEntry;

  if (bundleMode) {
    // The bundle base already resolves: only the profile-dependent
    // preset seam can still need a user-layer override.
    let presetIncluded: boolean;
    if (withPresets === false) {
      presetIncluded = false;
    } else {
      presetIncluded = probe.presetsSupported;
    }
    if (!presetIncluded) {
      return {
        profileDir,
        patchFile,
        createdPatchFile: false,
        changed: false,
        entryName,
        seams: [...ODF_BASE_SEAMS],
        presetIncluded,
        packageSupportsDsh: undefined,
        warnings: ["bundle base entry already resolves; no user-layer override needed."],
      };
    }
    const seams = [...ODF_BASE_SEAMS, "agentPresets"];
    const allowlist = withReviewerAllowlist
      ? await buildReviewerAllowlistEntries(probe.exitCode === 0 ? probe.stdout : null, profileDir)
      : { entries: [], warnings: [] };
    const next = upsertManagedBlock(
      existing,
      buildManagedBlock(entryName, seams, allowlist.entries),
    );
    const changed = next !== existing;
    if (!dryRun && changed) {
      await writeFile(patchFile, next, "utf8");
    }
    return {
      profileDir,
      patchFile,
      createdPatchFile: false,
      changed: changed && !dryRun,
      entryName,
      seams,
      presetIncluded,
      packageSupportsDsh: undefined,
      warnings: [
        "preset seam added as a user-layer override of the bundle base.",
        ...allowlist.warnings,
      ],
    };
  }

  let presetIncluded: boolean;
  if (withPresets === true) {
    presetIncluded = true;
  } else if (withPresets === false) {
    presetIncluded = false;
  } else {
    presetIncluded = probe.presetsSupported;
    if (!presetIncluded) {
      warnings.push(
        "agent-preset registry not detected in this profile: spawning without the read-only preset (prompt-level restriction + guards).",
      );
    }
  }
  const seams = presetIncluded ? [...ODF_BASE_SEAMS, "agentPresets"] : [...ODF_BASE_SEAMS];
  const allowlist =
    withReviewerAllowlist && presetIncluded
      ? await buildReviewerAllowlistEntries(probe.exitCode === 0 ? probe.stdout : null, profileDir)
      : { entries: [], warnings: [] };
  warnings.push(...allowlist.warnings);

  const packageSupportsDsh =
    entryName === packageSpec ? await checkPackageSupportsDsh(profileDir) : undefined;
  if (packageSupportsDsh === false) {
    warnings.push(
      `installed opencode-dev-framework predates DSH support (no ./dsh export): run \`dsh plugin --profile ${profile} add opencode-dev-framework@latest\`, or reinstall with --dist.`,
    );
  } else if (packageSupportsDsh === undefined && entryName === packageSpec) {
    warnings.push(
      `could not confirm opencode-dev-framework is installed in this profile: run \`dsh plugin --profile ${profile} add opencode-dev-framework\` if the entry fails to resolve.`,
    );
  }

  const base = force && existing !== null ? removeUnmarkedEntries(existing) : (existing ?? "");
  const next = upsertManagedBlock(
    base === "" ? null : base,
    buildManagedBlock(entryName, seams, allowlist.entries),
  );
  const changed = next !== (existing ?? "");
  if (!dryRun && changed) {
    if (existing === null) {
      await mkdir(profileDir, { recursive: true });
    }
    await writeFile(patchFile, next, "utf8");
  }
  return {
    profileDir,
    patchFile,
    createdPatchFile: existing === null && !dryRun,
    changed: changed && !dryRun,
    entryName,
    seams,
    presetIncluded,
    packageSupportsDsh,
    warnings,
  };
}
