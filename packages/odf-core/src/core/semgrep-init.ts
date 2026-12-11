/**
 * Shared `/df-init-semgrep` flow: wire a Semgrep findings producer into
 * `.dev-framework.yml` so the gate attributes findings to the session
 * instead of failing the agent for the team's old ones.
 *
 * Preconditions run before any write (companion translator registered,
 * semgrep binary runnable). Detection picks the rules source
 * (`--config auto` always — proven to work logged-out — plus a local
 * rules path when one exists). The exact producer string is trial-run
 * through the real runner and translator; the block is written active
 * on pass and inert (`findings: false` with the reason as a comment —
 * commented-out YAML would be invisible to the next re-run, so the
 * command could never detect and repair it) on failure.
 *
 * All three hosts and `bin/df` are callers of this implementation; the
 * per-caller difference is prompting (TTY asks, in-session resolves
 * the brief).
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { isMap, isScalar, Pair, parseDocument, Scalar, YAMLMap } from "yaml";
import { translateProducerOutput } from "./attribution.js";
import { splitCommand } from "./command-utils.js";
import { existingConfigPath } from "./config.js";
import { detectProject } from "./detect.js";
import { type CommandResult, isAbortedSignal, type RunCommand } from "./host.js";
import { TRIAL_RUN_TIMEOUT_SECONDS } from "./installer.js";

/** Local rules locations, highest precedence first. First hit wins. */
export const SEMGREP_RULES_CANDIDATES = [
  ".semgrep/",
  ".semgrep.yaml",
  ".semgrep.yml",
  "semgrep.yaml",
  "semgrep.yml",
] as const;

/** Format this command wires. SARIF, not JSON: logged-out `--json`
 * redacts `extra.lines` to "requires login" while `region.snippet`
 * still carries the code (proven 2026-12-11, semgrep 1.189.0). */
export const SEMGREP_FORMAT = "sarif";

/**
 * First rules location that exists under the directory (relative form
 * as written into `--config`), or null when the project has no local
 * rules. Directories count (`.semgrep/`); anything else must be a file.
 */
export async function detectSemgrepRules(directory: string): Promise<string | null> {
  for (const candidate of SEMGREP_RULES_CANDIDATES) {
    try {
      const stat = await fs.stat(join(directory, candidate));
      if (candidate.endsWith("/") ? stat.isDirectory() : stat.isFile()) {
        return candidate;
      }
    } catch {
      // Absent — try the next candidate.
    }
  }
  return null;
}

/** `semgrep --version` through the host runner. Never throws. */
export async function checkSemgrepBinary(
  run: RunCommand,
): Promise<{ ok: true; version: string } | { ok: false; error: string }> {
  let result: CommandResult;
  try {
    result = await run(["semgrep", "--version"], { timeout: TRIAL_RUN_TIMEOUT_SECONDS });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (result.timedOut || result.exitCode !== 0) {
    const detail = result.timedOut ? "timed out" : `exit ${result.exitCode}`;
    const stderr = result.stderr.trim();
    return { ok: false, error: `semgrep --version ${detail}${stderr ? `: ${stderr}` : ""}` };
  }
  return { ok: true, version: result.stdout.trim() };
}

/**
 * Whether a translator is registered for the format. Probes the real
 * core registry: `{}` is valid JSON no translator accepts, so an
 * "Unknown findings format" throw means absent and any other outcome
 * (including a different throw) means present. Core-owned check —
 * no companion knowledge required.
 */
export function translatorRegistered(format: string): boolean {
  try {
    translateProducerOutput("{}", format);
    return true;
  } catch (error) {
    return !(error instanceof Error && /Unknown findings format/.test(error.message));
  }
}

/** Newest reachable release tag, or null when git/tags are absent. */
export async function detectReleaseTag(directory: string, run: RunCommand): Promise<string | null> {
  try {
    const result = await run(["git", "describe", "--tags", "--abbrev=0"], {
      cwd: directory,
      timeout: TRIAL_RUN_TIMEOUT_SECONDS,
    });
    if (result.exitCode !== 0 || result.timedOut) {
      return null;
    }
    const tag = result.stdout.trim();
    return tag === "" ? null : tag;
  } catch {
    return null;
  }
}

export interface SemgrepAttributionPlan {
  check: string;
  producer: string;
  format: typeof SEMGREP_FORMAT;
  rulesSource: string | null;
  releaseTag: string | null;
}

/**
 * Build the exact check/producer strings. `--error` on the check is
 * load-bearing (without it semgrep exits 0 and the producer never
 * runs); the producer flag matches the format. `--baseline-commit`
 * only when a tag was detected. Single shell-less commands —
 * the loader rejects chaining and `{files}`.
 */
export function buildSemgrepAttributionPlan(
  rulesSource: string | null,
  releaseTag: string | null,
): SemgrepAttributionPlan {
  const configs = ["--config auto", ...(rulesSource === null ? [] : [`--config ${rulesSource}`])];
  const baseline = releaseTag === null ? [] : [`--baseline-commit ${releaseTag}`];
  const configPart = configs.join(" ");
  const baselinePart = baseline.length > 0 ? ` ${baseline.join(" ")}` : "";
  return {
    check: `semgrep scan --error${baselinePart} ${configPart}`,
    producer: `semgrep scan --sarif --quiet${baselinePart} ${configPart}`,
    format: SEMGREP_FORMAT,
    rulesSource,
    releaseTag,
  };
}

/** Starter example rule per detected language. Null means no scaffold (note it instead). */
export async function starterRuleFor(
  language: string | null,
  directory: string,
): Promise<string | null> {
  let semgrepLanguage: string | null = null;
  switch (language) {
    case "python":
    case "ruby":
    case "php":
      semgrepLanguage = language;
      break;
    case "node": {
      // The detector only says "node" — a tsconfig means TypeScript rules.
      try {
        await fs.stat(join(directory, "tsconfig.json"));
        semgrepLanguage = "typescript";
      } catch {
        semgrepLanguage = "javascript";
      }
      break;
    }
    default:
      return null;
  }
  return [
    "rules:",
    "  - id: no-eval",
    "    message: eval() is banned here",
    "    severity: WARNING",
    `    languages: [${semgrepLanguage}]`,
    "    pattern: eval(...)",
    "",
  ].join("\n");
}

export type AttributionWriteResult =
  | { action: "created" | "merged"; active: boolean }
  | { action: "skipped-present" };

/**
 * Merge the attribution block into the project config (highest-
 * precedence existing file, else a new `.dev-framework.yml`). Never
 * touches an existing `gate.attribution` — reports `skipped-present`
 * instead. Inert writes (`active: false`) keep the values but set
 * `findings: false` with the reason as a comment above the block
 * (YAML only — JSON has no comments; the report carries the reason).
 * `.json` configs merge as JSON; flat-shape YAML configs are refused
 * with a readable error — a native `gate:` mapping would make them
 * unloadable (same shape rule as `storeGateIgnores`).
 */
export async function writeSemgrepAttribution(
  directory: string,
  plan: SemgrepAttributionPlan,
  opts: { active: boolean; reason?: string },
): Promise<AttributionWriteResult> {
  const existing = existingConfigPath(directory);
  const configPath = existing ?? join(directory, ".dev-framework.yml");
  if (configPath.endsWith(".json")) {
    return writeSemgrepAttributionJson(configPath, plan, opts, existing === undefined);
  }
  let text = "";
  if (existing !== undefined) {
    text = await fs.readFile(existing, "utf8");
  }
  const doc = parseDocument(text);
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error(`Cannot wire semgrep attribution in ${configPath}: root is not a mapping.`);
  }
  assertNativeShape(doc, configPath);
  // NB: `doc.set("gate", {})` stores a raw object, not a node — build
  // real YAMLMaps so the inert reason comment has a node to hang on.
  let gateMap: YAMLMap;
  const gateValue = doc.contents === null ? undefined : doc.get("gate", true);
  if (
    gateValue === undefined ||
    gateValue === null ||
    (isScalar(gateValue) && gateValue.value == null)
  ) {
    gateMap = new YAMLMap();
    doc.set("gate", gateMap);
  } else if (!isMap(gateValue)) {
    throw new Error(`Cannot wire semgrep attribution in ${configPath}: gate: is not a mapping.`);
  } else {
    gateMap = gateValue;
  }
  const current = gateMap.get("attribution", true);
  if (current !== undefined && current !== null && !(isScalar(current) && current.value == null)) {
    return { action: "skipped-present" };
  }
  const block = new YAMLMap();
  block.set("findings", opts.active);
  block.set("check", plan.check);
  block.set("producer", plan.producer);
  block.set("format", plan.format);
  if (!opts.active) {
    const pair = new Pair(new Scalar("attribution"), block);
    pair.key.commentBefore = ` ${opts.reason ?? "trial-run failed — set findings: true after fixing"} `;
    gateMap.add(pair);
  } else {
    gateMap.set("attribution", block);
  }
  await fs.writeFile(configPath, String(doc), "utf8");
  return { action: existing === undefined ? "created" : "merged", active: opts.active };
}

/** A key the loader's shape sniffing would count: present with a
 * non-null value. Mirrors `hasLiveKey` (installer.ts) — same rule,
 * kept local so the writer owns its precondition. */
function hasLiveKey(doc: ReturnType<typeof parseDocument>, key: string): boolean {
  const node = doc.get(key, true);
  return node !== undefined && node !== null && !(isScalar(node) && node.value == null);
}

/**
 * Refuse flat-shape YAML configs: they carry no native keys, so adding
 * a native `gate:` mapping would mix shapes and the loader would
 * reject the file. Empty (new) documents are fine. The key list must
 * match NATIVE_OBJECT_KEYS in config.ts exactly: omitting one (as
 * happened here with `update:` before) hard-blocks valid native configs
 * with a misleading convert-to-native error.
 */
export function assertNativeShape(doc: ReturnType<typeof parseDocument>, configPath: string): void {
  if (doc.contents === null) {
    return;
  }
  const native =
    hasLiveKey(doc, "commands") ||
    hasLiveKey(doc, "gate") ||
    hasLiveKey(doc, "on_edit") ||
    hasLiveKey(doc, "update") ||
    isMap(doc.get("rules", true));
  if (!native) {
    throw new Error(
      `Cannot wire semgrep attribution in ${configPath}: config uses flat shape — ` +
        "convert to native shape (a `gate:` mapping) first, then re-run.",
    );
  }
}

async function writeSemgrepAttributionJson(
  configPath: string,
  plan: SemgrepAttributionPlan,
  opts: { active: boolean; reason?: string },
  isNew: boolean,
): Promise<AttributionWriteResult> {
  let obj: Record<string, unknown> = {};
  try {
    const text = await fs.readFile(configPath, "utf8");
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Cannot wire semgrep attribution in ${configPath}: root is not an object.`);
    }
    obj = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as { code?: unknown })?.code !== "ENOENT") {
      throw error;
    }
    // File does not exist yet; it will be created below.
  }
  // Mirror the YAML path: a present-but-malformed `gate` is refused,
  // never silently replaced. Explicit null absorbs as absent (parity
  // with the YAML branch).
  let gate: Record<string, unknown>;
  if (obj.gate === null || obj.gate === undefined) {
    gate = {};
    obj.gate = gate;
  } else if (typeof obj.gate === "object" && !Array.isArray(obj.gate)) {
    gate = obj.gate as Record<string, unknown>;
  } else {
    throw new Error(`Cannot wire semgrep attribution in ${configPath}: gate: is not a mapping.`);
  }
  if (gate.attribution !== undefined && gate.attribution !== null) {
    return { action: "skipped-present" };
  }
  gate.attribution = {
    findings: opts.active,
    check: plan.check,
    producer: plan.producer,
    format: plan.format,
  };
  await fs.writeFile(configPath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  return { action: isNew ? "created" : "merged", active: opts.active };
}

export interface SemgrepTrialResult {
  command: string;
  ok: boolean;
  exitCode: number;
  findings: number | null;
  /** True when the run was aborted: the caller must skip all writes. */
  cancelled?: true;
  error?: string;
}

/**
 * Trial-run the exact producer string through the real runner and
 * translator. Exit codes are ignored (semgrep exits 1 with findings);
 * only transport failure (spawn, timeout) or unparseable output
 * fails. Zero findings passes — the pipe works. A cancelled run
 * reports `cancelled` and must not trigger any write.
 */
export async function trialRunSemgrepProducer(
  directory: string,
  run: RunCommand,
  producer: string,
  opts: { timeout?: number; signal?: AbortSignal } = {},
): Promise<SemgrepTrialResult> {
  const timeout = opts.timeout ?? TRIAL_RUN_TIMEOUT_SECONDS;
  let result: CommandResult;
  try {
    result = await run(splitCommand(producer), {
      cwd: directory,
      timeout,
      signal: opts.signal,
    });
  } catch (error) {
    return {
      command: producer,
      ok: false,
      exitCode: 127,
      findings: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (result.cancelled === true) {
    return {
      command: producer,
      ok: false,
      exitCode: result.exitCode,
      findings: null,
      cancelled: true,
    };
  }
  if (result.timedOut) {
    return {
      command: producer,
      ok: false,
      exitCode: result.exitCode,
      findings: null,
      error: `timed out after ${timeout}s`,
    };
  }
  try {
    const findings = translateProducerOutput(result.stdout, SEMGREP_FORMAT);
    return { command: producer, ok: true, exitCode: result.exitCode, findings: findings.length };
  } catch (error) {
    return {
      command: producer,
      ok: false,
      exitCode: result.exitCode,
      findings: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface SemgrepInitOutcome {
  /** True when the run changed nothing. */
  clean: boolean;
  /** True when the report must reach the session even when clean
   * (precondition failures carry install guidance — unlike the
   * already-wired silent path, dropping them misreports). */
  handoff: boolean;
  lines: string[];
  /** Open questions for the agent/operator, capped like the init brief. */
  questions: string[];
}

/**
 * Full deterministic flow: preconditions, detection, trial-run,
 * write (active or inert), starter rules, report. Writes nothing
 * unless both preconditions pass or the trial is cancelled. Never
 * throws on a failed trial — that is the inert-write path, not an
 * error. Shape failures throw a readable error (fix the config,
 * then re-run).
 */
export async function runSemgrepInit(
  directory: string,
  run: RunCommand,
  opts: { signal?: AbortSignal } = {},
): Promise<SemgrepInitOutcome> {
  const lines: string[] = [];
  const questions: string[] = [];
  if (!translatorRegistered(SEMGREP_FORMAT)) {
    return {
      clean: true,
      handoff: true,
      lines: [
        "df-init-semgrep: no translator is registered for format `sarif` — " +
          "install the opencode-dev-framework-semgrep companion (after core) and re-run. Nothing written.",
      ],
      questions,
    };
  }
  const binary = await checkSemgrepBinary(run);
  if (!binary.ok) {
    return {
      clean: true,
      handoff: true,
      lines: [
        `df-init-semgrep: semgrep is not runnable (${binary.error}) — ` +
          "install it (`pip install semgrep` or `brew install semgrep`) and re-run. Nothing written.",
      ],
      questions,
    };
  }
  lines.push(`semgrep ${binary.version}`);
  const { language } = detectProject(directory);
  const rulesSource = await detectSemgrepRules(directory);
  lines.push(
    rulesSource === null
      ? "Local rules: none found — registry only (`--config auto`)."
      : `Local rules: ${rulesSource} (layered after --config auto).`,
  );
  const releaseTag = await detectReleaseTag(directory, run);
  if (releaseTag === null) {
    questions.push(
      "No release tag detected — the producer scans without --baseline-commit. " +
        "Add `--baseline-commit <tag>` to both commands once you tag a release.",
    );
  } else {
    lines.push(`Baseline: --baseline-commit ${releaseTag}.`);
  }
  const plan = buildSemgrepAttributionPlan(rulesSource, releaseTag);
  // Shape check before the trial: a flat-shape or JSON-broken config
  // would fail at the write anyway — fail before spending the trial.
  await checkSemgrepWirable(directory);
  const trial = await trialRunSemgrepProducer(directory, run, plan.producer, {
    signal: opts.signal,
  });
  // Transport-independent abort check: runners may surface an abort as
  // 127, a timeout, or a throw — re-reading the caller's signal after
  // the await catches every representation. Cancelled never writes.
  if (trial.cancelled === true || isAbortedSignal(opts.signal)) {
    return {
      clean: true,
      handoff: false,
      lines: ["Trial cancelled — nothing written."],
      questions,
    };
  }
  const active = trial.ok;
  if (trial.ok) {
    lines.push(
      `Trial-run: PASS (${trial.findings ?? 0} finding(s) through the ${SEMGREP_FORMAT} translator).`,
    );
  } else {
    lines.push(
      `Trial-run: FAIL (${trial.error ?? `exit ${trial.exitCode}`}) — writing the block inert.`,
    );
  }
  const write = await writeSemgrepAttribution(directory, plan, {
    active,
    reason: trial.error ?? `producer exit ${trial.exitCode}`,
  });
  if (write.action === "skipped-present") {
    lines.push("Config: gate.attribution already present — left untouched (remove it to re-wire).");
    return { clean: true, handoff: false, lines, questions };
  }
  lines.push(
    `Config: gate.attribution ${write.action} (${active ? "active" : "inert: findings: false — flip to true after fixing the trial"}).`,
  );
  if (rulesSource === null && trial.ok) {
    lines.push(...(await scaffoldStarter(directory, language)));
  }
  return { clean: false, handoff: true, lines, questions };
}

/**
 * Pre-trial writability check: the target config parses and accepts a
 * native `gate.attribution` block. Throws a readable error (fix the
 * config, then re-run) so a doomed trial never runs.
 */
export async function checkSemgrepWirable(directory: string): Promise<void> {
  const existing = existingConfigPath(directory);
  if (existing === undefined) {
    return;
  }
  if (existing.endsWith(".json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(existing, "utf8"));
    } catch (error) {
      throw new Error(
        `Cannot wire semgrep attribution in ${existing}: invalid JSON (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Cannot wire semgrep attribution in ${existing}: root is not an object.`);
    }
    return;
  }
  const doc = parseDocument(await fs.readFile(existing, "utf8"));
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error(`Cannot wire semgrep attribution in ${existing}: root is not a mapping.`);
  }
  assertNativeShape(doc, existing);
}

/**
 * Starter example rule, created only when the project has no local
 * rules and the trial passed. Never overwrites: an existing
 * `starter.yaml` is left untouched, and a scaffold failure degrades
 * to a warning line — the wiring already written stays valid.
 * Exported for direct unit tests (the exists-branch is a race guard
 * the full flow can barely reach).
 */
export async function scaffoldStarter(
  directory: string,
  language: string | null,
): Promise<string[]> {
  const starterPath = join(directory, ".semgrep", "starter.yaml");
  try {
    await fs.stat(starterPath);
    return ["Starter: .semgrep/starter.yaml already present — left untouched."];
  } catch {
    // Absent — scaffold below.
  }
  try {
    const starter = await starterRuleFor(language, directory);
    if (starter === null) {
      return [
        `Starter: skipped (no example rule for detected language ${language ?? "unknown"} — add your own under .semgrep/).`,
      ];
    }
    await fs.mkdir(join(directory, ".semgrep"), { recursive: true });
    await fs.writeFile(starterPath, starter, "utf8");
    return ["Starter: created .semgrep/starter.yaml (example rule — edit or delete)."];
  } catch (error) {
    return [
      `Starter: skipped (${error instanceof Error ? error.message : String(error)}) — add rules under .semgrep/ manually.`,
    ];
  }
}

export interface SemgrepInitCommandDeps {
  directory: string;
  run: RunCommand;
  delivery: unknown;
  /** Abort signal for the trial run, where the host exposes one. */
  signal?: AbortSignal;
  /** Throws when the owning setup/state went stale mid-run. */
  checkAlive: () => void;
  /** Reload the project config after wiring; throws on invalid config. */
  reload: () => Promise<void>;
  /** Deliver the report to the session; throws on transport failure. */
  deliver: (text: string, delivery: unknown) => Promise<void>;
  /** Side-channel observe (warn on reload failure). Never throws. */
  note: (level: "warn", message: string, extra?: Record<string, unknown>) => Promise<void>;
}

/** Command executor: run the flow, reload, deliver unless clean and unneeded. */
export async function runSemgrepInitCommand(deps: SemgrepInitCommandDeps): Promise<boolean> {
  const outcome = await runSemgrepInit(deps.directory, deps.run, { signal: deps.signal });
  deps.checkAlive();
  const warnings: string[] = [];
  if (!outcome.clean) {
    try {
      await deps.reload();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      warnings.push(
        `the wired config could not be reloaded (${detail}) — the session keeps its previous contract; fix the config and re-run.`,
      );
      await deps.note("warn", "df-init-semgrep wired but the config could not be reloaded", {
        directory: deps.directory,
        error: detail,
      });
    }
  }
  if (outcome.clean && !outcome.handoff && warnings.length === 0) {
    return false;
  }
  const text = [
    "df-init-semgrep:",
    ...outcome.lines,
    ...warnings.map((w) => `Warning: ${w}`),
    ...(outcome.questions.length > 0
      ? ["", "Open:", ...outcome.questions.map((q) => `- ${q}`)]
      : []),
  ].join("\n");
  try {
    await deps.deliver(text, deps.delivery);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `df-init-semgrep wired the config but the handoff back to the session failed (${detail}); re-run to review.`,
    );
  }
  return true;
}
