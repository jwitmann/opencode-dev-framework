import { promises as fs } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isMap, isScalar, isSeq, parseDocument, type YAMLMap } from "yaml";
import {
  type BaselineEntry,
  type BaselineFile,
  baselinePairKey,
  fullyStaleEntries,
  gateFailureSignature,
  loadBaselineFile,
  mergeBaselineEntries,
  writeBaselineFile,
} from "./baseline.js";
import { splitCommand } from "./command-utils.js";
import {
  checkConfigEnforceable,
  DEFAULT_PROTECT,
  docHasNativeKeys,
  existingConfigPath,
  loadConfig,
  resolveConfig,
} from "./config.js";
import { detectProject, parseMakefileTargetLine, renderCommandsYaml } from "./detect.js";
import { type GateReport, runGate } from "./gate.js";
import { filterGateIgnored, gitChangedFiles } from "./harness.js";
import type { CommandResult, RunCommand } from "./host.js";
import type { BaselineConfig, CommandsConfig, Profile, ResolvedConfig } from "./types.js";

/** Directory containing the project templates shipped with the package. */
export const TEMPLATES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "templates");

export type OverwriteDecision = "overwrite" | "skip" | "overwrite-all" | "skip-all";

export type PromptFn = (relativePath: string) => Promise<OverwriteDecision>;

export interface InstallOptions {
  /** How to handle files that already exist with different content. */
  overwriteExisting?: boolean;
  /** Non-interactive mode: never prompt. Defaults to skip when false. */
  skipExisting?: boolean;
  /** Custom prompt function for interactive installs. */
  prompt?: PromptFn;
}

export interface InstallResult {
  created: string[];
  skipped: string[];
  overwritten: string[];
}

/**
 * Resolve one copy verdict for a file that exists with different content.
 * Folds the `-all` answers into the sticky decision so later files stop
 * prompting; returns the per-file verdict plus the sticky decision to
 * carry forward. Shared by `mirrorSkillsToDsh` and `installTemplates`
 * (previously an identical block in each).
 */
async function decideCopy(
  sticky: "overwrite" | "skip" | null,
  options: InstallOptions,
  prompt: PromptFn,
  relative: string,
): Promise<{ decision: "overwrite" | "skip"; sticky: "overwrite" | "skip" | null }> {
  let decision: OverwriteDecision;
  if (sticky !== null) {
    decision = sticky;
  } else if (options.skipExisting) {
    decision = "skip";
  } else if (options.overwriteExisting) {
    decision = "overwrite";
  } else {
    decision = await prompt(relative);
  }

  if (decision === "overwrite-all") {
    sticky = "overwrite";
    decision = "overwrite";
  } else if (decision === "skip-all") {
    sticky = "skip";
    decision = "skip";
  }

  return { decision, sticky };
}

/**
 * Record one copy verdict: write on overwrite, count skips.
 */
async function applyCopyDecision(
  decision: "overwrite" | "skip",
  destination: string,
  sourceContent: string,
  relative: string,
  result: InstallResult,
): Promise<void> {
  if (decision === "overwrite") {
    await fs.writeFile(destination, sourceContent, "utf8");
    result.overwritten.push(relative);
  } else {
    result.skipped.push(relative);
  }
}

export interface TemplateStatus {
  missing: string[];
  present: string[];
  different: string[];
}

/**
 * DSH skill roots scanned by the host skill-filesystem provider, highest
 * rank first. `.opencode/skills` (the OpenCode layout `installTemplates`
 * writes) is not among them, so a DSH `df-init` must mirror the bundled
 * skills here or the `skill` tool never catalogs them and the setup brief
 * names something the agent cannot load — the framework would not start.
 */
export const DSH_SKILL_ROOTS = [".dsh/skills", ".agents/skills"] as const;

/**
 * Mirror the bundled `.opencode/skills` templates into a DSH-scanned skill
 * root so the host `skill` tool catalogs them. Same skip/overwrite
 * semantics as `installTemplates`: never clobber user files unasked.
 * Returns created/skipped/overwritten paths relative to the target dir.
 * `statusTemplates` only iterates the template set, so these copies never
 * read as drift.
 */
export async function mirrorSkillsToDsh(
  targetDir: string,
  root: string = DSH_SKILL_ROOTS[0],
  options: InstallOptions = {},
): Promise<InstallResult> {
  const result: InstallResult = { created: [], skipped: [], overwritten: [] };
  const prompt = options.prompt ?? defaultPrompt;
  /** Sticky decision set when the user answers "all" or "none". */
  let stickyDecision: "overwrite" | "skip" | null = null;

  // Loud like `listTemplateFiles`: a missing/unreadable skills dir is
  // packaging breakage, and silence would present a clean init whose brief
  // names a skill the host can never catalog.
  const names = await listSkillNames();

  for (const name of names) {
    // Shipped side comes from the package cache (plan 33 WP-09.2), same
    // bytes the drift scan compares against — a mid-process package edit
    // installs what status reports, never phantom drift.
    const sourceContent = await readPackagedSource(join(".opencode", "skills", name, "SKILL.md"));
    if (sourceContent === null) {
      continue;
    }
    const relative = `${root}/${name}/SKILL.md`;
    const destination = join(targetDir, relative);

    if (!(await fileExists(destination))) {
      await fs.mkdir(dirname(destination), { recursive: true });
      await fs.writeFile(destination, sourceContent, "utf8");
      result.created.push(relative);
      continue;
    }

    if ((await readFileSafe(destination)) === sourceContent) {
      result.skipped.push(relative);
      continue;
    }

    const resolved = await decideCopy(stickyDecision, options, prompt, relative);
    stickyDecision = resolved.sticky;
    await applyCopyDecision(resolved.decision, destination, sourceContent, relative, result);
  }

  return result;
}

/** List all template files relative to TEMPLATES_DIR. */
export async function listTemplateFiles(): Promise<string[]> {
  if (packageFileList === undefined) {
    packageFileList = await walkTemplateFiles();
  }
  return packageFileList;
}

/** List the bundled skill names (subdirectories of `.opencode/skills`). */
export async function listSkillNames(): Promise<string[]> {
  if (packageSkillNames === undefined) {
    const skillsDir = join(TEMPLATES_DIR, ".opencode", "skills");
    packageSkillNames = (await fs.readdir(skillsDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  }
  return packageSkillNames;
}

async function walkTemplateFiles(): Promise<string[]> {
  const files: string[] = [];

  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(join(dir, entry.name), relative);
      } else if (entry.isFile()) {
        files.push(relative);
      }
    }
  }

  await walk(TEMPLATES_DIR, "");
  return files.sort();
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await fs.access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Package-owned template caches (plan 33 WP-09.2). The bundled template
 * enumeration, skill-name enumeration, and every shipped source content
 * are immutable for a loaded package: production `dist/` never changes
 * at runtime, so one load per process is exact and every drift scan
 * reuses it instead of re-reading the same bytes (in particular,
 * `statusMirror` reuses the skill sources the template scan already
 * loaded rather than reading them again).
 *
 * A writable development checkout breaks that immutability: editing
 * `templates/` and re-running init/status flows in the SAME long-lived
 * process (a dev server, a watch-mode test run) keeps serving the old
 * bytes until `invalidatePackageCaches()` runs. Call it after editing
 * the shipment, or restart the process. A process-lifetime source cache
 * never claims to see live template edits — that staleness is the
 * documented price of skipping the re-read, and it only bites checkouts
 * that mutate the package under a running process.
 */
let packageFileList: string[] | undefined;
let packageSkillNames: string[] | undefined;
let packageSourceContents: Map<string, string | null> | undefined;

/** Drop every package-owned template cache (see above). */
export function invalidatePackageCaches(): void {
  packageFileList = undefined;
  packageSkillNames = undefined;
  packageSourceContents = undefined;
}

/**
 * Read one shipped source file, loading each relative path at most once
 * per package generation. Project destination files always read live —
 * only the immutable shipment side is cached.
 */
async function readPackagedSource(relative: string): Promise<string | null> {
  let cache = packageSourceContents;
  if (cache === undefined) {
    cache = new Map<string, string | null>();
    packageSourceContents = cache;
  }
  if (!cache.has(relative)) {
    cache.set(relative, await readFileSafe(join(TEMPLATES_DIR, relative)));
  }
  return cache.get(relative) ?? null;
}

export async function readFileSafe(path: string): Promise<string | null> {
  try {
    return await fs.readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function defaultPrompt(relativePath: string): Promise<OverwriteDecision> {
  if (!process.stdin.isTTY) {
    return "skip";
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.question(
        `File exists with different content: ${relativePath}\nOverwrite? [o]verwrite / [s]kip / [a]ll / [n]one: `,
        resolve,
      );
    });
    const normalized = answer.trim().toLowerCase();
    if (normalized === "o" || normalized === "overwrite") {
      return "overwrite";
    }
    if (normalized === "s" || normalized === "skip") {
      return "skip";
    }
    if (normalized === "a" || normalized === "all") {
      return "overwrite-all";
    }
    if (normalized === "n" || normalized === "none") {
      return "skip-all";
    }
    return "skip";
  } finally {
    rl.close();
  }
}

/**
 * Install all bundled templates into a target project directory.
 * Returns lists of created, skipped, and overwritten files (relative paths).
 */
export async function installTemplates(
  targetDir: string,
  options: InstallOptions = {},
): Promise<InstallResult> {
  const result: InstallResult = { created: [], skipped: [], overwritten: [] };
  const files = await listTemplateFiles();
  const prompt = options.prompt ?? defaultPrompt;
  /** Sticky decision set when the user answers "all" or "none". */
  let stickyDecision: "overwrite" | "skip" | null = null;

  for (const relative of files) {
    const destination = join(targetDir, relative);
    // Shipped side comes from the package cache (plan 33 WP-09.2): install
    // and status agree on the same bytes within a package generation.
    const sourceContent = await readPackagedSource(relative);
    if (sourceContent === null) {
      continue;
    }

    if (!(await fileExists(destination))) {
      await fs.mkdir(dirname(destination), { recursive: true });
      await fs.writeFile(destination, sourceContent, "utf8");
      result.created.push(relative);
      continue;
    }

    const existing = await readFileSafe(destination);
    if (existing === sourceContent) {
      result.skipped.push(relative);
      continue;
    }

    const resolved = await decideCopy(stickyDecision, options, prompt, relative);
    stickyDecision = resolved.sticky;
    await applyCopyDecision(resolved.decision, destination, sourceContent, relative, result);
  }

  return result;
}

/**
 * Compare a skill mirror root against its `.opencode/skills` sources.
 * Returns mirror-relative drift: absent mirrors read as `add`, differing
 * ones as `refresh`. Orphaned mirrors (no template source — a skill the
 * shipment dropped) are ignored: never nag about files we no longer ship.
 * Like `statusTemplates`, a broken source dir throws instead of reading
 * as clean. Shares the `TemplateStatus` shape so drift merges trivially.
 */
export async function statusMirror(
  targetDir: string,
  root: string = DSH_SKILL_ROOTS[0],
): Promise<TemplateStatus> {
  const drift: TemplateStatus = { present: [], different: [], missing: [] };
  for (const name of await listSkillNames()) {
    const sourceContent = await readPackagedSource(join(".opencode", "skills", name, "SKILL.md"));
    if (sourceContent === null) {
      continue;
    }
    const relative = `${root}/${name}/SKILL.md`;
    const existing = await readFileSafe(join(targetDir, relative));
    if (existing === null) {
      drift.missing.push(relative);
    } else if (existing === sourceContent) {
      drift.present.push(relative);
    } else {
      drift.different.push(relative);
    }
  }
  return drift;
}

/**
 * Compare the target project against the bundled templates.
 */
export async function statusTemplates(targetDir: string): Promise<TemplateStatus> {
  const files = await listTemplateFiles();
  const status: TemplateStatus = { missing: [], present: [], different: [] };

  for (const relative of files) {
    // Shipped side comes from the package cache (loaded once per package
    // generation); the project destination always reads live so a later
    // sequential scan sees real edits.
    const sourceContent = await readPackagedSource(relative);
    const existing = await readFileSafe(join(targetDir, relative));

    if (existing === null) {
      status.missing.push(relative);
    } else if (existing === sourceContent) {
      status.present.push(relative);
    } else {
      status.different.push(relative);
    }
  }

  return status;
}

export interface ConfigWriteResult {
  action: "created" | "skipped" | "overwritten";
}

function buildDefaultConfigYaml(
  language: string | null,
  commands: CommandsConfig,
  hasPreCommitConfig: boolean,
): string {
  const lines: string[] = ["# opencode-dev-framework configuration"];
  lines.push("# Edit the commands to match your project's toolchain.");
  lines.push("");
  lines.push("profile: standard");
  if (language !== null) {
    lines.push(`# Detected language: ${language}`);
  }
  lines.push(...renderCommandsYaml(commands));
  if (hasPreCommitConfig) {
    lines.push("");
    lines.push("# Pre-commit config detected; use it for per-file linting.");
    lines.push("precommit: auto");
  }
  lines.push("");
  lines.push("protect:");
  for (const pattern of DEFAULT_PROTECT) {
    lines.push(`  - "${pattern}"`);
  }
  lines.push("");
  lines.push("exclude: []");
  lines.push("");
  lines.push("gate:");
  lines.push("  run_typecheck: true");
  lines.push("  run_tests: true");
  lines.push("  block_on_failure: true");
  lines.push("  skip_unchanged: true");
  lines.push("  scope: all");
  lines.push("  lint_changed: false");
  lines.push("  # standard/strict default: sessions that changed files must produce a");
  lines.push("  # peer-review artifact (.dev-framework/review.md).");
  lines.push("  require_review: true");
  lines.push("  timeout: 300");
  lines.push("  max_blocks: 3");
  lines.push("  # Optional: finding rows before the overflow line (default 10).");
  lines.push("  # findings_budget: 10");
  lines.push("");
  lines.push("# Optional: pre-flight task list. When set, edit tools are denied");
  lines.push("# (standard/strict) until the agent writes its findings to");
  lines.push("# .dev-framework/preflight.md. Use for work that");
  lines.push("# must establish baseline state/knowledge before editing.");
  lines.push("# preflight:");
  lines.push('#   - "Summarize the current state of the component you will change"');
  lines.push('#   - "Record the baseline metrics this work will be judged against"');
  lines.push("");
  lines.push("on_edit:");
  lines.push("  format: true");
  lines.push("  lint: true");
  return lines.join("\n");
}

/**
 * Write a project-level `.dev-framework.yml` based on detected
 * tooling. Respects the same overwrite/skip flags and prompt as
 * `installTemplates`. An existing legacy `.opencode-dev-framework.yml`
 * is left alone (the loader still reads it) — new files use the
 * neutral name.
 */
export async function writeDetectedConfig(
  targetDir: string,
  options: InstallOptions = {},
): Promise<ConfigWriteResult> {
  const { language, commands, hasPreCommitConfig } = detectProject(targetDir);
  const content = buildDefaultConfigYaml(language, commands, hasPreCommitConfig);
  // Honor the deployment's established name: a config under any supported
  // name keeps its name (no shadowing duplicate); new deployments get the
  // neutral one.
  const destination = existingConfigPath(targetDir) ?? join(targetDir, ".dev-framework.yml");
  const relativePath = destination.slice(targetDir.length + 1);

  const existing = await readFileSafe(destination);
  if (existing === null) {
    await fs.writeFile(destination, content, "utf8");
    return { action: "created" };
  }
  if (existing === content) {
    return { action: "skipped" };
  }

  const prompt = options.prompt ?? defaultPrompt;
  // Single-file site: no sticky state to carry, so the returned sticky is
  // discarded. Verdict precedence still lives only in `decideCopy`.
  const resolved = await decideCopy(null, options, prompt, relativePath);

  if (resolved.decision === "overwrite") {
    await fs.writeFile(destination, content, "utf8");
    return { action: "overwritten" };
  }
  return { action: "skipped" };
}

/** Bounded trial-run timeout (seconds): init UX, not a gate suite. */
export const TRIAL_RUN_TIMEOUT_SECONDS = 120;

export interface TrialRunResult {
  name: "test" | "typecheck";
  command: string;
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  /** Wall-clock ms when the trial completed — freshness for the don't-re-run rule. */
  ranAt: number;
  /** Spawn failure detail (run threw instead of resolving). */
  error?: string;
}

/**
 * Run each runnable detected command once to verify the guess (plan 15).
 * Only `test`/`typecheck` run bare — lint/format templates carry
 * `{file}`/`{dir}` placeholders and are reported as unverified by the
 * caller skipping them (absent or empty commands are skipped, not failed).
 * The two trials run concurrently; each is bounded by `timeout` seconds.
 * Report-only by construction: results annotate, never throw — including
 * for runners that reject despite the host never-rejects contract.
 */
export async function trialRunDetectedCommands(
  directory: string,
  commands: { test?: string; typecheck?: string },
  run: RunCommand,
  opts: { timeout?: number } = {},
): Promise<TrialRunResult[]> {
  const entries = [
    ["test", commands.test],
    ["typecheck", commands.typecheck],
  ] as const;
  const runnable: { name: "test" | "typecheck"; command: string }[] = [];
  for (const [name, template] of entries) {
    if (typeof template === "string" && template !== "") runnable.push({ name, command: template });
  }
  return Promise.all(
    runnable.map(async ({ name, command }): Promise<TrialRunResult> => {
      const started = Date.now();
      let result: CommandResult;
      try {
        result = await run(splitCommand(command), {
          cwd: directory,
          timeout: opts.timeout ?? TRIAL_RUN_TIMEOUT_SECONDS,
        });
      } catch (error) {
        return {
          name,
          command,
          ok: false,
          exitCode: 127,
          timedOut: false,
          durationMs: Date.now() - started,
          ranAt: Date.now(),
          error: error instanceof Error ? error.message : String(error),
        };
      }
      return {
        name,
        command,
        ok: result.exitCode === 0 && !result.timedOut,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        durationMs: Date.now() - started,
        ranAt: Date.now(),
      };
    }),
  );
}

/** Render trial-run results as CLI/tool output lines. `now` is injectable for deterministic tests. */
export function formatTrialRun(results: TrialRunResult[], now: number = Date.now()): string[] {
  if (results.length === 0) {
    return ["Trial-run: no runnable commands detected — verify manually."];
  }
  return [
    "Trial-run:",
    ...results.map((r) => {
      const secs = (r.durationMs / 1000).toFixed(1);
      const ageSecs = Math.max(0, Math.round((now - r.ranAt) / 1000));
      const age = `ran ${ageSecs}s ago`;
      if (r.error !== undefined) {
        return `  ${r.name} (${r.command}): ERROR (${r.error}) (${age}) — verify this command`;
      }
      const status = r.ok ? "PASS" : `FAIL (exit ${r.exitCode}${r.timedOut ? ", timed out" : ""})`;
      const suffix = r.ok ? " — do not re-run the identical command" : " — verify this command";
      return `  ${r.name} (${r.command}): ${status} (${secs}s, ${age})${suffix}`;
    }),
  ];
}

/** Resolve a user-supplied directory (default cwd) to an absolute path. */
export function resolveTargetDir(dir?: string): string {
  return resolve(dir ?? process.cwd());
}

/**
 * List Makefile target names (plan 16). Names only, no semantics: the
 * agent decides which (if any) are canonical wrappers. Capped at 30.
 * Grouped targets (`lint test: deps`) split into both names; pattern
 * rules, dot-directives, assignments, and make keywords never match.
 * Probes GNUmakefile/makefile/Makefile in GNU make precedence order.
 * Empty when no makefile exists or none is readable — report-only.
 */
export async function listMakefileTargets(directory: string): Promise<string[]> {
  let content: string | null = null;
  for (const name of ["GNUmakefile", "makefile", "Makefile"]) {
    try {
      content = await fs.readFile(join(directory, name), "utf8");
      break;
    } catch {
      // Not present or unreadable — try the next name.
    }
  }
  if (content === null) return [];
  const keywords =
    /^(export|unexport|override|define|endef|ifeq|ifneq|ifdef|ifndef|else|endif|include|-include|sinclude)$/;
  const namePattern = /^[A-Za-z0-9_][A-Za-z0-9_.%-]*$/;
  const targets: string[] = [];
  for (const line of content.split("\n")) {
    // Leading char excludes comments, recipes, dot-directives, and `%`
    // pattern rules; `[^:=]` keeps the match left of any assignment.
    const tokens = parseMakefileTargetLine(line);
    if (tokens === null) continue;
    for (const token of tokens) {
      if (!namePattern.test(token) || keywords.test(token) || targets.includes(token)) continue;
      targets.push(token);
      if (targets.length >= 30) break;
    }
    if (targets.length >= 30) break;
  }
  return targets;
}

export interface WizardBrief {
  language: string | null;
  commands: { test?: string; typecheck?: string };
  trial: TrialRunResult[];
  makeTargets: string[];
  enforceability: { ok: true } | { ok: false; error: string };
  /** Open questions for the agent, capped at 3 — never exhaustive. */
  questions: string[];
  /** Verbatim string-valued `package.json` scripts (plan 44 slice 1). */
  scripts: Record<string, string>;
  /** Verbatim `run:` lines from `.github/workflows/*`, capped at 10. */
  ciRuns: string[];
  /** CI systems detected by presence (github-actions, gitlab-ci, …). */
  ciSystems: string[];
  /** Recipe lines per detected make target: target line + following
   * recipe lines, up to 8 targets × 5 lines (plan 44 slice 1). */
  makeRecipes: { target: string; lines: string[] }[];
  /** Presence evidence: lockfiles and lint configs by filename. */
  presence: { lockfiles: string[]; lintConfigs: string[] };
}

/**
 * Collect CI + presence + recipe evidence for the brief (plan 44 slice 1:
 * the brief carries evidence, not pointers, so the agent verifies instead
 * of hunting). All report-only: unreadable files read as absent, never throw.
 */
async function collectCiEvidence(
  directory: string,
): Promise<{ runs: string[]; systems: string[] }> {
  const systems: string[] = [];
  const workflowsDir = join(directory, ".github", "workflows");
  let workflowFiles: string[] = [];
  try {
    workflowFiles = (await fs.readdir(workflowsDir))
      .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
      .sort();
  } catch {
    // No workflows dir — presence checks below still run.
  }
  if (workflowFiles.length > 0) systems.push("github-actions");
  const presence: [string, string][] = [
    [".gitlab-ci.yml", "gitlab-ci"],
    [".circleci/config.yml", "circleci"],
    ["Jenkinsfile", "jenkins"],
    ["azure-pipelines.yml", "azure-pipelines"],
    [".buildkite/pipeline.yml", "buildkite"],
    [".travis.yml", "travis"],
  ];
  for (const [relative, name] of presence) {
    if (await fileExists(join(directory, relative))) systems.push(name);
  }
  const runs: string[] = [];
  for (const file of workflowFiles.slice(0, 5)) {
    if (runs.length >= 10) break;
    const content = await readFileSafe(join(workflowsDir, file));
    if (content === null) continue;
    let doc: ReturnType<typeof parseDocument>;
    try {
      doc = parseDocument(content);
    } catch {
      continue;
    }
    const jobs = doc.get("jobs");
    if (!isMap(jobs)) continue;
    for (const step of iterateRunSteps(jobs)) {
      for (const line of step.split("\n")) {
        if (runs.length >= 10) break;
        const trimmed = line.length > 120 ? `${line.slice(0, 120)}…` : line;
        if (trimmed.trim() !== "") runs.push(trimmed);
      }
    }
  }
  return { runs, systems };
}

/** Read Makefile recipe lines per detected target (plan 44 slice 1: names
 * alone send the agent hunting; recipes let it verify). Target line plus
 * following recipe lines, up to 8 targets × 5 lines; same file precedence
 * as `listMakefileTargets`. Unreadable makefile reads as no recipes. */
async function collectMakefileRecipes(
  directory: string,
  targets: string[],
): Promise<{ target: string; lines: string[] }[]> {
  let content: string | null = null;
  for (const name of ["GNUmakefile", "makefile", "Makefile"]) {
    content = await readFileSafe(join(directory, name));
    if (content !== null) break;
  }
  if (content === null) return [];
  const wanted = new Set(targets.slice(0, 8));
  const recipes: { target: string; lines: string[] }[] = [];
  let current: { target: string; lines: string[] } | null = null;
  for (const line of content.split("\n")) {
    const tokens = parseMakefileTargetLine(line);
    if (tokens !== null) {
      if (current !== null) recipes.push(current);
      current = null;
      const names = tokens.filter((t) => wanted.has(t));
      if (names.length > 0) current = { target: names[0], lines: [line.trimEnd()] };
      continue;
    }
    if (current !== null && (line.startsWith("\t") || line.startsWith(" ")) && line.trim() !== "") {
      if (current.lines.length <= 5) current.lines.push(line.trim());
    }
  }
  if (current !== null) recipes.push(current);
  return recipes.slice(0, 8);
}

/** Presence evidence by filename (plan 44 slice 1): lockfiles and lint configs. */
async function collectPresence(
  directory: string,
): Promise<{ lockfiles: string[]; lintConfigs: string[] }> {
  const lockfiles = [
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lockb",
    "go.sum",
    "Cargo.lock",
    "poetry.lock",
    "Gemfile.lock",
    "composer.lock",
  ];
  const lintConfigs = [
    "eslint.config.js",
    "eslint.config.mjs",
    "eslint.config.cjs",
    ".eslintrc.json",
    ".eslintrc.yml",
    "biome.json",
    "biome.jsonc",
    ".prettierrc.json",
    ".golangci.yml",
    ".golangci.yaml",
    "ruff.toml",
    ".flake8",
  ];
  const found = async (names: string[]): Promise<string[]> => {
    const hits: string[] = [];
    for (const name of names) {
      if (await fileExists(join(directory, name))) hits.push(name);
    }
    return hits;
  };
  const [lockHits, lintHits] = await Promise.all([found(lockfiles), found(lintConfigs)]);
  return { lockfiles: lockHits, lintConfigs: lintHits };
}

function* iterateRunSteps(jobs: YAMLMap): Generator<string> {
  for (const job of jobs.items) {
    if (!isMap(job.value)) continue;
    const steps = job.value.get("steps");
    if (!isSeq(steps)) continue;
    for (const step of steps.items) {
      if (!isMap(step)) continue;
      // Plain get resolves the scalar to its value (cf. `toPatternList`
      // below); only string scripts count as run steps.
      const run: unknown = step.get("run");
      if (typeof run === "string") yield run;
    }
  }
}

/**
 * Build the agent-handoff brief (plan 16): detection, trial-run, Makefile
 * target names, and the shared enforceability verdict in one bundle. The
 * LLM session agent is the wizard's presenter — this is the machine side,
 * hints only, and the project-config skill still verifies everything by
 * running. Trial/target failures annotate, never throw; a nonexistent
 * directory rejects via detection, so both callers isolate the brief in
 * try/catch (see `formatBriefSkipped`).
 */
export async function buildWizardBrief(
  directory: string,
  run: RunCommand,
  opts: { timeout?: number } = {},
): Promise<WizardBrief> {
  const { language, commands, scripts } = detectProject(directory);
  const [trial, makeTargets] = await Promise.all([
    trialRunDetectedCommands(directory, commands, run, opts),
    listMakefileTargets(directory),
  ]);
  const [ci, makeRecipes, presence] = await Promise.all([
    collectCiEvidence(directory),
    collectMakefileRecipes(directory, makeTargets),
    collectPresence(directory),
  ]);
  const enforceability = checkConfigEnforceable(resolveConfig({ profile: "standard", commands }));
  const questions: string[] = [];
  // Answered by the machine already (wrapper-first rule): when the test
  // guess is itself a `make` invocation, the Makefile evidence produced
  // it and no bare guess remains to replace. A `just` test guess never
  // suppresses the Makefile question — different wrapper, still pending.
  // (Bare lint/format beside a make test guess stays visible in the
  // recipes evidence for the agent loop; the question only guards the
  // test slot the machine did not already answer.)
  const testIsMakeWrapper = commands.test !== undefined && /^make /.test(commands.test);
  if (makeTargets.length > 0 && !testIsMakeWrapper) {
    const shown = makeTargets.slice(0, 8).join(", ");
    questions.push(
      `Makefile targets detected (${shown}${makeTargets.length > 8 ? ", …" : ""}) — ` +
        "do canonical wrappers (e.g. make check/test/lint) replace the guessed bare commands?",
    );
  }
  for (const t of trial) {
    if (t.ok || questions.length >= 3) continue;
    questions.push(
      `Trial-run flagged ${t.name} (${t.command}) — verify the real command before trusting the guess.`,
    );
  }
  if (enforceability.ok === false && questions.length < 3) {
    questions.push(`Draft is not enforceable: ${enforceability.error}`);
  }
  return {
    language,
    commands,
    trial,
    makeTargets,
    enforceability,
    questions: questions.slice(0, 3),
    scripts,
    ciRuns: ci.runs,
    ciSystems: ci.systems,
    makeRecipes,
    presence,
  };
}

/** Render verbatim package.json scripts, capped at 10 with a remainder note. */
function formatBriefScripts(scripts: Record<string, string>): string[] {
  const entries = Object.entries(scripts);
  if (entries.length === 0) return ["package.json scripts: (none — no package.json)"];
  const lines = ["package.json scripts (verbatim):"];
  for (const [name, body] of entries.slice(0, 10)) lines.push(`  ${name}: ${body}`);
  if (entries.length > 10) lines.push(`  (+${entries.length - 10} more — see package.json)`);
  return lines;
}

/** Render verbatim CI run steps plus detected CI systems by presence. */
function formatBriefCi(runs: string[], systems: string[]): string[] {
  const lines = [
    runs.length > 0
      ? "CI run steps (.github/workflows, verbatim):"
      : "CI run steps: (none — no .github/workflows)",
    ...runs.map((r) => `  - ${r}`),
    systems.length > 0
      ? `CI systems detected: ${systems.join(", ")}`
      : "CI systems detected: (none)",
  ];
  return lines;
}

/** Render Makefile recipes per target; silent when there are none. */
function formatBriefRecipes(recipes: { target: string; lines: string[] }[]): string[] {
  if (recipes.length === 0) return [];
  return ["Makefile recipes (verbatim):", ...recipes.flatMap((r) => r.lines.map((l) => `  ${l}`))];
}

/** Render lockfile / lint-config presence evidence in one line. */
function formatBriefPresence(presence: { lockfiles: string[]; lintConfigs: string[] }): string[] {
  const lock = presence.lockfiles.length > 0 ? presence.lockfiles.join(", ") : "(none)";
  const lint = presence.lintConfigs.length > 0 ? presence.lintConfigs.join(", ") : "(none)";
  return [`Presence: lockfiles: ${lock}; lint configs: ${lint}`];
}

/** Shared report-only fallback when the brief itself cannot be built. */
export function formatBriefSkipped(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `Wizard brief: skipped (${detail}) — verify commands manually`;
}

/** Render the wizard brief as CLI/tool output lines, ending in the handoff. */
export function formatWizardBrief(brief: WizardBrief): string[] {
  const guessed = `Guessed commands: test=${brief.commands.test ?? "(none)"}, typecheck=${brief.commands.typecheck ?? "(none)"}`;
  const lines = [
    "Wizard brief (machine-generated hints — fresh trials count as evidence, see the project-config skill):",
    `Detected language: ${brief.language ?? "(unknown)"}`,
    guessed,
    ...formatTrialRun(brief.trial),
    ...formatBriefScripts(brief.scripts),
    ...formatBriefCi(brief.ciRuns, brief.ciSystems),
    brief.makeTargets.length > 0
      ? `Makefile targets: ${brief.makeTargets.join(", ")}`
      : "Makefile targets: (none — no Makefile)",
    ...formatBriefRecipes(brief.makeRecipes),
    ...formatBriefPresence(brief.presence),
    brief.enforceability.ok
      ? "Enforceability: draft passes the shared bar (blocking profile + real checks)."
      : `Enforceability: FAIL — ${brief.enforceability.error}`,
  ];
  if (brief.questions.length > 0) {
    lines.push("Open questions (at most 3):", ...brief.questions.map((q, i) => `  ${i + 1}. ${q}`));
  }
  lines.push(
    "",
    "Handoff: follow the project-config skill (templates/.opencode/skills/project-config/SKILL.md) " +
      "to resolve the questions above, run the commands the trial didn't cover, and present " +
      ".dev-framework.yml + .dev-framework/hardening.md for review. Do not write without review.",
  );
  return lines;
}

/**
 * Set the top-level `profile:` key in a config file. Edits the raw text
 * instead of re-serializing the YAML so user comments and formatting survive.
 */
export async function setProfileInFile(configPath: string, profile: Profile): Promise<void> {
  let content = "";
  try {
    content = await fs.readFile(configPath, "utf8");
  } catch {
    // File does not exist yet; it will be created below.
  }

  const line = `profile: ${profile}`;
  if (/^profile\s*:/m.test(content)) {
    content = content.replace(/^profile\s*:.*$/m, line);
  } else {
    content = content.trim() === "" ? `${line}\n` : `${content.trimEnd()}\n${line}\n`;
  }
  await fs.writeFile(configPath, content, "utf8");
}

/** Read a raw YAML/JSON value as a pattern list: strings split on
 * whitespace (flat `gate_ignore: "a b"` form), sequences as-is, anything
 * else as empty. YAML nodes arrive as `Seq`, not plain arrays — both are
 * handled. */
function toPatternList(value: unknown): string[] {
  if (typeof value === "string") {
    return value.split(/\s+/).filter((p) => p !== "");
  }
  const items = isSeq(value) ? value.items : Array.isArray(value) ? value : null;
  if (items === null) {
    return [];
  }
  return items
    .map((item) => (isScalar(item) ? String(item.value) : String(item)))
    .filter((p) => p !== "");
}

/**
 * Persist gate-ignore patterns to a config file, shape-aware: flat files
 * grow the `gate_ignore:` line, native files grow the `gate: ignore:`
 * sequence, scalar-only files (e.g. just `profile:`) gain a flat line,
 * and JSON files (native-only by design) grow `gate.ignore`. A missing
 * file is created flat. `parseDocument` round-trips the YAML so user
 * comments and formatting survive outside the edited node. Returns the
 * patterns newly stored (already-present ones are skipped, never
 * duplicated). Throws a readable error when the file exists but the
 * `gate:` value is not a mapping.
 */
export async function storeGateIgnores(configPath: string, patterns: string[]): Promise<string[]> {
  const fresh = patterns.map((p) => p.trim()).filter((p) => p !== "");
  if (fresh.length === 0) {
    return [];
  }
  if (configPath.endsWith(".json")) {
    return storeGateIgnoresJson(configPath, fresh);
  }
  let text = "";
  try {
    text = await fs.readFile(configPath, "utf8");
  } catch {
    // File does not exist yet; it will be created below.
  }
  const doc = parseDocument(text);
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error(`Cannot store gate ignores in ${configPath}: root is not a mapping.`);
  }
  const added: string[] = [];
  const union = (existing: string[]): string[] => {
    for (const p of fresh) {
      if (!existing.includes(p)) {
        existing.push(p);
        added.push(p);
      }
    }
    return existing;
  };
  // Native shape per the loader's own sniff (shared — never a local
  // key list, so the two cannot drift): a new key must not introduce
  // a flat line (which the loader would reject as mixed-shape).
  const hasNativeKeys = doc.contents !== null && docHasNativeKeys(doc);
  if (!hasNativeKeys) {
    // Flat shape: values are space-separated on one line, so patterns
    // with spaces cannot round-trip — fail loudly instead of silently
    // storing two bogus patterns.
    const spaced = fresh.filter((p) => /\s/.test(p));
    if (spaced.length > 0) {
      throw new Error(
        `Cannot store ${spaced.join(", ")} in ${configPath}: flat-shape ignores are ` +
          `space-separated. Convert the config to native shape (a gate: ignore: list) first.`,
      );
    }
    if (doc.has("gate_ignore")) {
      doc.set("gate_ignore", union(toPatternList(doc.get("gate_ignore"))).join(" "));
    } else {
      doc.set("gate_ignore", fresh.join(" "));
      added.push(...fresh);
    }
  } else {
    // Null-valued `gate:` counts as absent (the loader filters nulls) —
    // only a non-null non-mapping gate is a real error.
    const gate = doc.get("gate", true);
    if (gate === undefined || gate === null || (isScalar(gate) && gate.value == null)) {
      doc.set("gate", { ignore: union([]) });
    } else if (!isMap(gate)) {
      throw new Error(`Cannot store gate ignores in ${configPath}: gate: is not a mapping.`);
    } else {
      gate.set("ignore", union(toPatternList(gate.get("ignore"))));
    }
  }
  await fs.writeFile(configPath, String(doc), "utf8");
  return added;
}

async function storeGateIgnoresJson(configPath: string, fresh: string[]): Promise<string[]> {
  let obj: Record<string, unknown> = {};
  try {
    const text = await fs.readFile(configPath, "utf8");
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Cannot store gate ignores in ${configPath}: root is not an object.`);
    }
    obj = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as { code?: unknown })?.code !== "ENOENT") {
      throw error;
    }
    // File does not exist yet; it will be created below.
  }
  const added: string[] = [];
  let gate: Record<string, unknown>;
  if (typeof obj.gate === "object" && obj.gate !== null && !Array.isArray(obj.gate)) {
    gate = obj.gate as Record<string, unknown>;
  } else {
    gate = {};
    obj.gate = gate;
  }
  const current = Array.isArray(gate.ignore) ? gate.ignore.map((item) => String(item)) : [];
  for (const p of fresh) {
    if (!current.includes(p)) {
      current.push(p);
      added.push(p);
    }
  }
  gate.ignore = current;
  await fs.writeFile(configPath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  return added;
}

/** CLI-facing failure from a baseline command (usage/config errors). */
export class BaselineCommandError extends Error {}

export interface BaselineTarget {
  config: ResolvedConfig;
  baseline: BaselineConfig;
  files: string[];
  report: GateReport;
}

/**
 * Load the repo config and compute the failure-pair inputs (plan 38 §6):
 * filtered changed files plus a live gate report. Throws
 * BaselineCommandError for CLI-facing failures (missing section,
 * unusable git). Never writes.
 */
export async function evaluateBaselineTarget(
  directory: string,
  run: RunCommand,
  signal?: AbortSignal,
): Promise<BaselineTarget> {
  const config = loadConfig(directory);
  const baseline = config.gate.baseline;
  if (baseline === undefined) {
    throw new BaselineCommandError("No gate.baseline in config — add it first");
  }
  const gitFiles = await gitChangedFiles(run, directory);
  if (gitFiles.length === 0) {
    const probe = await run(["git", "rev-parse", "--is-inside-work-tree"], { cwd: directory });
    if (probe.exitCode !== 0 || probe.timedOut) {
      throw new BaselineCommandError(
        "Not a git repo or git failed — cannot compute the failure pair",
      );
    }
  }
  const files = filterGateIgnored(config, [], gitFiles, directory);
  const report = await runGate(run, config, files, { cwd: directory, signal });
  return { config, baseline, files, report };
}

/** Proposed entries for the current failure pair (plan 38 §6). */
export function proposeBaselineEntries(files: string[], report: GateReport): BaselineEntry[] {
  if (!report.ran || report.ok || report.failedSteps.length === 0) return [];
  return [
    {
      signature: gateFailureSignature(report.failedSteps.map((step) => step.name)),
      files: [...files].sort(),
      acceptedAt: new Date().toISOString().slice(0, 10),
      reason: "TODO: why this is accepted",
    },
  ];
}

/** Print proposed entries as JSON, or the tree-clean message. Never writes. */
export async function printBaseline(
  directory: string,
  run: RunCommand,
  signal?: AbortSignal,
): Promise<string> {
  const { report, files } = await evaluateBaselineTarget(directory, run, signal);
  const proposed = proposeBaselineEntries(files, report);
  if (proposed.length === 0) return "Tree clean — nothing to baseline";
  return JSON.stringify({ version: 1, entries: proposed } as BaselineFile, null, 2);
}

/**
 * Merge proposed entries into the baseline file (existing keys win —
 * a re-baseline never clobbers a curated reason). Creates the file and
 * the dir-local gitignore when absent. Refuses a corrupt file.
 */
export async function writeBaseline(
  directory: string,
  run: RunCommand,
  signal?: AbortSignal,
): Promise<{ path: string; added: number; kept: number }> {
  const { baseline, report, files } = await evaluateBaselineTarget(directory, run, signal);
  const proposed = proposeBaselineEntries(files, report);
  if (proposed.length === 0) {
    throw new BaselineCommandError("Tree clean — nothing to baseline");
  }
  const absPath = resolve(directory, baseline.file);
  let existing: BaselineEntry[] = [];
  try {
    const current = await loadBaselineFile(absPath);
    if (current !== null) existing = current.entries;
  } catch {
    throw new BaselineCommandError(`Baseline file is corrupt, refusing to merge: ${absPath}`);
  }
  const before = new Set(existing.map((entry) => baselinePairKey(entry)));
  const merged = mergeBaselineEntries(existing, proposed);
  const added = merged.filter((entry) => !before.has(baselinePairKey(entry))).length;
  await fs.mkdir(dirname(absPath), { recursive: true });
  await writeBaselineFile(absPath, { version: 1, entries: merged });
  await ensureBaselineGitignore(directory);
  return { path: absPath, added, kept: merged.length - added };
}

interface PruneResult {
  path: string;
  removed: number;
  remaining: number;
  pruned: string[];
}

/**
 * Remove fully-stale entries (never add). Absent file: nothing to do,
 * no file created. Refuses a corrupt file.
 */
export async function pruneBaseline(
  directory: string,
  run: RunCommand,
  signal?: AbortSignal,
): Promise<PruneResult> {
  const { baseline, report } = await evaluateBaselineTarget(directory, run, signal);
  const absPath = resolve(directory, baseline.file);
  let entries: BaselineEntry[];
  try {
    const current = await loadBaselineFile(absPath);
    if (current === null) return { path: absPath, removed: 0, remaining: 0, pruned: [] };
    entries = current.entries;
  } catch {
    throw new BaselineCommandError(`Baseline file is corrupt, refusing to prune: ${absPath}`);
  }
  const stale = fullyStaleEntries(entries, report);
  if (stale.length === 0) {
    return { path: absPath, removed: 0, remaining: entries.length, pruned: [] };
  }
  const staleSet = new Set(stale);
  const kept = entries.filter((entry) => !staleSet.has(entry));
  await writeBaselineFile(absPath, { version: 1, entries: kept });
  return {
    path: absPath,
    removed: stale.length,
    remaining: kept.length,
    pruned: stale.map((entry) => entry.signature),
  };
}

/**
 * Dir-local ignore for `.dev-framework/`: everything local by default,
 * with explicit carve-outs for the files teams commit. `hardening.md`
 * is agent-drafted but team-reviewed (see team-setup); `baseline.json`
 * is the committed failure baseline; the gitignore itself must stay
 * visible so fresh checkouts can commit it (a self-ignored scaffold
 * would silently never arrive). Verified: git honors the negations and
 * would otherwise ignore the gitignore file itself.
 */
export const BASELINE_GITIGNORE = "*\n!baseline.json\n!hardening.md\n!.gitignore\n";
/**
 * Ensure the dir-local baseline gitignore (plan 38 §6, DECIDED option
 * (a)): committed baseline carved out of local-only framework state.
 * Creates once, never overwrites — a custom file is always kept.
 */
export async function ensureBaselineGitignore(directory: string): Promise<"created" | "kept"> {
  const absPath = join(directory, ".dev-framework", ".gitignore");
  if (await fileExists(absPath)) return "kept";
  await fs.mkdir(dirname(absPath), { recursive: true });
  await fs.writeFile(absPath, BASELINE_GITIGNORE, "utf8");
  return "created";
}

/**
 * Report-only framework-dir hygiene for `df status`: whether the
 * dir-local gitignore exists. Never writes — healing is `df init`
 * (re-runs are safe), `df-update`, or `df baseline --write`.
 */
export async function frameworkHygieneStatus(directory: string): Promise<{ gitignore: boolean }> {
  return { gitignore: await fileExists(join(directory, ".dev-framework", ".gitignore")) };
}
