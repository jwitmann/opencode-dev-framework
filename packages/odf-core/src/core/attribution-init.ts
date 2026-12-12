/**
 * Shared attribution-init machinery: the producer-agnostic half of the
 * `/df-init-*` flows (block read/write/refresh, trial-run, command
 * executor). Extracted from `semgrep-init.ts` (plan 46 decision):
 * per-producer front ends (`semgrep-init.ts`, `tsc-init.ts`,
 * `eslint-init.ts`) own
 * detection, plan-building, orchestration copy, and report wording;
 * everything here is parameterized by producer `label` (report/error
 * wording) and `format` (translator registry key). Core-owned —
 * no companion knowledge required.
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { isMap, isScalar, Pair, parseDocument, Scalar, YAMLMap } from "yaml";
import type { ProducerInitCommandDeps } from "./attribution.js";
import { EmptyFindingsError, translateProducerOutput } from "./attribution.js";
import { splitCommand } from "./command-utils.js";
import { docHasNativeKeys, existingConfigPath } from "./config.js";
import { type CommandResult, isAbortedSignal, type RunCommand } from "./host.js";
import { TRIAL_RUN_TIMEOUT_SECONDS } from "./installer.js";

/**
 * Whether a translator is registered for the format. Probes the real
 * core registry: `{}` is valid JSON no translator accepts as findings
 * (each rejects it with its own shape error), so an
 * "Unknown findings format" throw means absent and any other outcome
 * (including a different throw) means present.
 */
export function translatorRegistered(format: string): boolean {
  try {
    translateProducerOutput("{}", format);
    return true;
  } catch (error) {
    return !(error instanceof Error && /Unknown findings format/.test(error.message));
  }
}

/** Check/producer/format triple every init flow writes. */
export interface AttributionPlan {
  check: string;
  producer: string;
  format: string;
}

export type ProducerVersion =
  | { ok: true; prefix: string; version: string }
  | { ok: false; error: string };

async function tryVersion(
  directory: string,
  run: RunCommand,
  command: string[],
): Promise<{ ok: true; version: string } | { ok: false; error: string }> {
  let result: CommandResult;
  try {
    result = await run(command, { cwd: directory, timeout: TRIAL_RUN_TIMEOUT_SECONDS });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (result.timedOut || result.exitCode !== 0) {
    const detail = result.timedOut ? "timed out" : `exit ${result.exitCode}`;
    const stderr = result.stderr.trim();
    return { ok: false, error: `${command.join(" ")} ${detail}${stderr ? `: ${stderr}` : ""}` };
  }
  return { ok: true, version: result.stdout.split("\n")[0]?.trim() ?? "" };
}

/**
 * `<binary> --version` through the host runner, falling back to
 * `npx --no-install <binary> --version` for project-local installs.
 * Never throws. Probes run in the target directory so the npx
 * fallback resolves the project's own install, not the process cwd's.
 * The winning prefix is wired into the plan so the trial and the gate
 * run the same binary the check found. The two-step shape lives here
 * (not in the front ends) so producers sharing it cannot drift apart;
 * semgrep keeps its own single-step probe (plan 46 non-goal).
 */
export async function probeProducerVersion(
  directory: string,
  run: RunCommand,
  binary: string,
): Promise<ProducerVersion> {
  const direct = await tryVersion(directory, run, [binary, "--version"]);
  if (direct.ok) {
    return { ok: true, prefix: binary, version: direct.version };
  }
  const local = await tryVersion(directory, run, ["npx", "--no-install", binary, "--version"]);
  if (local.ok) {
    return { ok: true, prefix: `npx --no-install ${binary}`, version: local.version };
  }
  return { ok: false, error: `${direct.error}; ${local.error}` };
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
export async function writeAttributionBlock(
  directory: string,
  plan: AttributionPlan,
  opts: { active: boolean; reason?: string },
  label: string,
): Promise<AttributionWriteResult> {
  const existing = existingConfigPath(directory);
  const configPath = existing ?? join(directory, ".dev-framework.yml");
  if (configPath.endsWith(".json")) {
    return writeAttributionBlockJson(configPath, plan, opts, existing === undefined, label);
  }
  let text = "";
  if (existing !== undefined) {
    text = await fs.readFile(existing, "utf8");
  }
  const doc = parseDocument(text);
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error(`Cannot wire ${label} attribution in ${configPath}: root is not a mapping.`);
  }
  assertNativeShape(doc, configPath, label);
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
    throw new Error(`Cannot wire ${label} attribution in ${configPath}: gate: is not a mapping.`);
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

/**
 * Refuse flat-shape YAML configs: they carry no native keys, so adding
 * a native `gate:` mapping would mix shapes and the loader would
 * reject the file. Empty (new) documents are fine. Native-ness is the
 * loader's own sniff (`docHasNativeKeys`, config.ts) — never a local
 * key list.
 */
export function assertNativeShape(
  doc: ReturnType<typeof parseDocument>,
  configPath: string,
  label: string,
): void {
  if (doc.contents === null) {
    return;
  }
  const native = docHasNativeKeys(doc);
  if (!native) {
    throw new Error(
      `Cannot wire ${label} attribution in ${configPath}: config uses flat shape — ` +
        "convert to native shape (a `gate:` mapping) first, then re-run.",
    );
  }
}

export interface AttributionBlockState {
  configPath: string;
  json: boolean;
  findings: boolean;
  check: string;
  producer: string;
  format: string;
}

/**
 * Read the wired attribution block, if any. Undefined when no config
 * file or no block exists — the caller falls through to the init
 * write path. Throws the same readable shape errors as the writers so
 * a broken file fails before the trial in both flows.
 */
export async function readAttributionBlock(
  directory: string,
  label: string,
): Promise<AttributionBlockState | undefined> {
  const existing = existingConfigPath(directory);
  if (existing === undefined) {
    return undefined;
  }
  if (existing.endsWith(".json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(existing, "utf8"));
    } catch (error) {
      throw new Error(
        `Cannot refresh ${label} attribution in ${existing}: invalid JSON (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Cannot refresh ${label} attribution in ${existing}: root is not an object.`);
    }
    const gate = (parsed as Record<string, unknown>).gate;
    if (gate === undefined || gate === null) {
      return undefined;
    }
    if (typeof gate !== "object" || Array.isArray(gate)) {
      throw new Error(
        `Cannot refresh ${label} attribution in ${existing}: gate: is not a mapping.`,
      );
    }
    const attribution = (gate as Record<string, unknown>).attribution;
    if (attribution === undefined || attribution === null) {
      return undefined;
    }
    return { configPath: existing, json: true, ...attributionFields(existing, attribution, label) };
  }
  const doc = parseDocument(await fs.readFile(existing, "utf8"));
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error(`Cannot refresh ${label} attribution in ${existing}: root is not a mapping.`);
  }
  const gateValue = doc.contents === null ? undefined : doc.get("gate", true);
  if (
    gateValue === undefined ||
    gateValue === null ||
    (isScalar(gateValue) && gateValue.value == null)
  ) {
    return undefined;
  }
  if (!isMap(gateValue)) {
    throw new Error(`Cannot refresh ${label} attribution in ${existing}: gate: is not a mapping.`);
  }
  const attribution = gateValue.get("attribution", true);
  if (
    attribution === undefined ||
    attribution === null ||
    (isScalar(attribution) && attribution.value == null)
  ) {
    return undefined;
  }
  return { configPath: existing, json: false, ...attributionFields(existing, attribution, label) };
}

/**
 * Normalize a wired attribution value (YAMLMap or plain JSON object)
 * to its four fields. Anything else — or wrong field types — is a
 * malformed block the loader would reject, so refresh refuses loudly
 * instead of writing around it.
 */
function attributionFields(
  configPath: string,
  attribution: unknown,
  label: string,
): { findings: boolean; check: string; producer: string; format: string } {
  // NB: YAML Scalar nodes are objects — exclude them explicitly so a
  // scalar block reads as not-a-mapping (parity with the JSON branch),
  // not as a record of undefined fields.
  if (isScalar(attribution)) {
    throw new Error(
      `Cannot refresh ${label} attribution in ${configPath}: gate.attribution is not a mapping.`,
    );
  }
  const record: Record<string, unknown> | undefined = isMap(attribution)
    ? {
        findings: attribution.get("findings"),
        check: attribution.get("check"),
        producer: attribution.get("producer"),
        format: attribution.get("format"),
      }
    : typeof attribution === "object" && attribution !== null && !Array.isArray(attribution)
      ? (attribution as Record<string, unknown>)
      : undefined;
  if (record === undefined) {
    throw new Error(
      `Cannot refresh ${label} attribution in ${configPath}: gate.attribution is not a mapping.`,
    );
  }
  const { findings, check, producer, format } = record;
  if (
    typeof findings !== "boolean" ||
    typeof check !== "string" ||
    typeof producer !== "string" ||
    typeof format !== "string"
  ) {
    throw new Error(
      `Cannot refresh ${label} attribution in ${configPath}: gate.attribution is malformed (want findings/check/producer/format).`,
    );
  }
  return { findings, check, producer, format };
}

export type AttributionRefreshResult =
  | { action: "current" }
  | { action: "updated"; changes: string[] };

/**
 * Rewrite a wired block's check/producer/format in place when fresh
 * detection disagrees. Findings and comments are never touched — the
 * operator owns activation, refresh only re-syncs the generated
 * lines — and the changed field names come back for the report.
 */
export async function refreshAttributionBlock(
  state: AttributionBlockState,
  plan: AttributionPlan,
  label: string,
): Promise<AttributionRefreshResult> {
  const changes: string[] = [];
  if (state.format !== plan.format) {
    throw new Error(
      `Cannot refresh ${label} attribution in ${state.configPath}: block is wired for format \`${state.format}\` — ` +
        "owned by another producer. Remove it (or re-wire without --refresh) to switch producers.",
    );
  }
  if (state.check !== plan.check) changes.push("check");
  if (state.producer !== plan.producer) changes.push("producer");
  if (state.format !== plan.format) changes.push("format");
  if (changes.length === 0) {
    return { action: "current" };
  }
  if (state.json) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(await fs.readFile(state.configPath, "utf8"));
    } catch (error) {
      throw new Error(
        `Cannot refresh ${label} attribution in ${state.configPath}: invalid JSON (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(
        `Cannot refresh ${label} attribution in ${state.configPath}: root is not an object.`,
      );
    }
    const gate = parsed.gate as Record<string, unknown> | undefined;
    const attribution = gate?.attribution as Record<string, unknown> | undefined;
    if (
      typeof gate !== "object" ||
      gate === null ||
      typeof attribution !== "object" ||
      attribution === null ||
      Array.isArray(attribution)
    ) {
      throw new Error(
        `Cannot refresh ${label} attribution in ${state.configPath}: gate.attribution is not a mapping.`,
      );
    }
    if (changes.includes("check")) attribution.check = plan.check;
    if (changes.includes("producer")) attribution.producer = plan.producer;
    if (changes.includes("format")) attribution.format = plan.format;
    await fs.writeFile(state.configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  } else {
    const doc = parseDocument(await fs.readFile(state.configPath, "utf8"));
    const gateValue = doc.get("gate", true);
    const attribution = isMap(gateValue) ? gateValue.get("attribution", true) : undefined;
    if (!isMap(attribution)) {
      throw new Error(
        `Cannot refresh ${label} attribution in ${state.configPath}: gate.attribution is not a mapping.`,
      );
    }
    if (changes.includes("check")) attribution.set("check", plan.check);
    if (changes.includes("producer")) attribution.set("producer", plan.producer);
    if (changes.includes("format")) attribution.set("format", plan.format);
    await fs.writeFile(state.configPath, String(doc), "utf8");
  }
  return { action: "updated", changes };
}

async function writeAttributionBlockJson(
  configPath: string,
  plan: AttributionPlan,
  opts: { active: boolean; reason?: string },
  isNew: boolean,
  label: string,
): Promise<AttributionWriteResult> {
  let obj: Record<string, unknown> = {};
  try {
    const text = await fs.readFile(configPath, "utf8");
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Cannot wire ${label} attribution in ${configPath}: root is not an object.`);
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
    throw new Error(`Cannot wire ${label} attribution in ${configPath}: gate: is not a mapping.`);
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

export interface AttributionTrialResult {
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
 * translator. Exit codes are ignored (producers exit nonzero with
 * findings); only transport failure (spawn, timeout) or unparseable
 * output fails. Zero findings passes — the pipe works. A cancelled run
 * reports `cancelled` and must not trigger any write.
 */
export async function trialRunProducer(
  directory: string,
  run: RunCommand,
  producer: string,
  format: string,
  opts: { timeout?: number; signal?: AbortSignal } = {},
): Promise<AttributionTrialResult> {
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
    const findings = translateProducerOutput(result.stdout, format);
    return { command: producer, ok: true, exitCode: result.exitCode, findings: findings.length };
  } catch (error) {
    if (error instanceof EmptyFindingsError) {
      // Valid pipe, clean tree — the documented contract. Findings 0
      // (not null): the count is known, unlike transport failures.
      return { command: producer, ok: true, exitCode: result.exitCode, findings: 0 };
    }
    return {
      command: producer,
      ok: false,
      exitCode: result.exitCode,
      findings: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface AttributionInitOutcome {
  /** True when the run changed nothing. */
  clean: boolean;
  /** True when the report must reach the user even when clean
   * (precondition failures carry install guidance — unlike the
   * already-wired silent path, dropping them misreports). Reaches
   * the user via deliver (a turn) or, when provided, via notify
   * (a push — no turn). */
  handoff: boolean;
  lines: string[];
  /** Open questions for the agent/operator, capped like the init brief. */
  questions: string[];
}

export interface AttributionInitCommandDeps extends ProducerInitCommandDeps {
  /** Command name for report wording (`df-init-tsc`, `df-init-semgrep`). */
  commandName: string;
  /** Producer flow: preconditions, detection, trial-run, write, report. */
  runFlow: (
    directory: string,
    run: RunCommand,
    opts: { signal?: AbortSignal; refresh?: boolean },
  ) => Promise<AttributionInitOutcome>;
}

/** Command executor: run the flow, reload, deliver unless clean and unneeded. */
export async function runAttributionInitCommand(
  deps: AttributionInitCommandDeps,
): Promise<boolean> {
  const { commandName } = deps;
  const outcome = await deps.runFlow(deps.directory, deps.run, {
    signal: deps.signal,
    refresh: deps.refresh,
  });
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
      await deps.note("warn", `${commandName} wired but the config could not be reloaded`, {
        directory: deps.directory,
        error: detail,
      });
    }
  }
  if (outcome.clean && !outcome.handoff && warnings.length === 0) {
    return false;
  }
  const text = [
    `${commandName}:`,
    ...outcome.lines,
    ...warnings.map((w) => `Warning: ${w}`),
    ...(outcome.questions.length > 0
      ? ["", "Open:", ...outcome.questions.map((q) => `- ${q}`)]
      : []),
  ].join("\n");
  if (outcome.clean && outcome.handoff && deps.notify !== undefined) {
    await deps.notify(text);
    // The toast is transient: keep the same report in the server log so
    // a dismissed toast loses nothing. `note` never throws by contract.
    await deps.note("info", `${commandName} notified without a turn`, { text });
    return true;
  }
  try {
    await deps.deliver(text, deps.delivery);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      outcome.clean
        ? `${commandName} wrote nothing but the handoff back to the session failed (${detail}); re-run to review.`
        : `${commandName} wired the config but the handoff back to the session failed (${detail}); re-run to review.`,
    );
  }
  return true;
}

/**
 * Refusal lines for a command whose init flow is not registered (the
 * adapter looked the label up and found nothing — e.g. the flow module
 * never loaded). Names the label so the report stays greppable per
 * command; writes nothing, hands off so the dead end is seen.
 */
export function missingInitFlowLines(commandName: string, label: string): string[] {
  return [
    `${commandName}: no init flow is registered for label \`${label}\` — ` +
      "the producer flows load with their modules; without the flow there is nothing to wire. Nothing written.",
  ];
}

/**
 * Adapter miss path: dispatch the unregistered-flow refusal through the
 * shared executor so delivery, notify, and handoff behave exactly like
 * every other clean+handoff refusal (no throw — a missing flow is a
 * precondition outcome, not a crash). Takes the flow-independent deps
 * only; the refusal needs no refresh flag.
 */
export async function runMissingInitFlowCommand(
  commandName: string,
  label: string,
  deps: Omit<ProducerInitCommandDeps, "refresh">,
): Promise<boolean> {
  return runAttributionInitCommand({
    ...deps,
    refresh: false,
    commandName,
    runFlow: async () => ({
      clean: true as const,
      handoff: true as const,
      lines: missingInitFlowLines(commandName, label),
      questions: [],
    }),
  });
}

/**
 * Per-producer hook set for the shared init flow. Identity (label +
 * format) is bound once here — not passed as loose strings per call —
 * so a flow cannot trial one format while writing another. The front
 * end owns detection, plan-building, and report wording (the plan 46
 * boundary); the flow owns the skeleton all producers share.
 */
export interface ProducerInitSpec {
  /** Command name for report wording (`df-init-tsc`). */
  commandName: string;
  /** Producer label for shared-function wording (`tsc`). */
  label: string;
  /** Translator registry key (`tsc`, `eslint-json`, `sarif`). */
  format: string;
  /**
   * Detection, binary check, plan, and describe/question lines. Either
   * a precondition failure (nothing written) or the plan plus the
   * lines the report opens with. Runs before the writability check so
   * a broken config reads as absent — the shape check below throws
   * readably before the trial anyway.
   */
  precheck: (
    directory: string,
    run: RunCommand,
  ) => Promise<
    | { ok: false; lines: string[]; questions?: string[] }
    | { ok: true; lines: string[]; questions: string[]; plan: AttributionPlan }
  >;
  /** Extra report lines after a write (semgrep starter scaffold). */
  postWrite?: (directory: string, run: RunCommand, trialOk: boolean) => Promise<string[]>;
}

/**
 * Shared init flow: translator precondition, producer precheck,
 * writability shape-check, refresh-read, trial, abort gate,
 * refresh/write, report. Writes nothing unless the preconditions
 * pass. Never throws on a failed trial — that is the inert-write
 * path, not an error. Shape failures throw a readable error (fix the
 * config, then re-run).
 *
 * With `refresh`, a wired block is re-synced instead of refused;
 * a failed trial leaves the existing block untouched (fail closed —
 * refresh never disarms an active gate). A wired block owned by
 * another producer (format mismatch) refuses instead of converting.
 * Refresh on an unwired directory is plain init.
 *
 * Cancellation contract: the abort gate runs once after the trial —
 * an abort landing during the final write still completes it, so
 * cancellation means "no new trial work", not "no write".
 */
export async function runProducerInitFlow(
  directory: string,
  run: RunCommand,
  opts: { signal?: AbortSignal; refresh?: boolean },
  spec: ProducerInitSpec,
): Promise<AttributionInitOutcome> {
  const { commandName, label, format } = spec;
  const lines: string[] = [];
  const questions: string[] = [];
  if (!translatorRegistered(format)) {
    return {
      clean: true,
      handoff: true,
      lines: [
        `${commandName}: no translator is registered for format \`${format}\` — ` +
          "install the opencode-dev-framework-attribution companion (after core) and re-run. Nothing written.",
      ],
      questions,
    };
  }
  const pre = await spec.precheck(directory, run);
  if (!pre.ok) {
    return { clean: true, handoff: true, lines: pre.lines, questions: pre.questions ?? [] };
  }
  lines.push(...pre.lines);
  questions.push(...pre.questions);
  // Shape check before the trial: a flat-shape or JSON-broken config
  // would fail at the write anyway — fail before spending the trial.
  await checkAttributionWirable(directory, label);
  // Refresh reads the wired block up front (same readable errors as
  // the writers, plus the foreign-format refusal); absent means this
  // refresh is plain init.
  const wired = opts.refresh ? await readAttributionBlock(directory, label) : undefined;
  const trial = await trialRunProducer(directory, run, pre.plan.producer, format, {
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
  if (wired !== undefined) {
    if (!trial.ok) {
      lines.push(
        `Trial-run: FAIL (${trial.error ?? `producer exit ${trial.exitCode}`}) — existing block left untouched.`,
      );
      return { clean: true, handoff: true, lines, questions };
    }
    lines.push(
      `Trial-run: PASS (${trial.findings ?? 0} finding(s) through the ${format} translator).`,
    );
    const refreshed = await refreshAttributionBlock(wired, pre.plan, label);
    if (refreshed.action === "current") {
      lines.push(
        "Config: gate.attribution already current (matches fresh detection) — nothing written.",
      );
      return { clean: true, handoff: false, lines, questions };
    }
    lines.push(
      `Config: gate.attribution refreshed (${refreshed.changes.join(", ")}) — findings preserved (${wired.findings ? "stays active" : "stays inert"})` +
        (wired.findings ? "." : " (trial passes now — flip findings: true when ready)."),
    );
    if (spec.postWrite !== undefined) lines.push(...(await spec.postWrite(directory, run, true)));
    return { clean: false, handoff: true, lines, questions };
  }
  const active = trial.ok;
  if (trial.ok) {
    lines.push(
      `Trial-run: PASS (${trial.findings ?? 0} finding(s) through the ${format} translator).`,
    );
  } else {
    lines.push(
      `Trial-run: FAIL (${trial.error ?? `exit ${trial.exitCode}`}) — writing the block inert.`,
    );
  }
  const write = await writeAttributionBlock(
    directory,
    pre.plan,
    {
      active,
      reason: trial.error ?? `producer exit ${trial.exitCode}`,
    },
    label,
  );
  if (write.action === "skipped-present") {
    lines.push("Config: gate.attribution already present — left untouched (remove it to re-wire).");
    return { clean: true, handoff: false, lines, questions };
  }
  lines.push(
    `Config: gate.attribution ${write.action} (${active ? "active" : "inert: findings: false — flip to true after fixing the trial"}).`,
  );
  if (spec.postWrite !== undefined) {
    lines.push(...(await spec.postWrite(directory, run, trial.ok)));
  }
  return { clean: false, handoff: true, lines, questions };
}

/**
 * Pre-trial writability check: the target config parses and accepts a
 * native `gate.attribution` block. Throws a readable error (fix the
 * config, then re-run) so a doomed trial never runs.
 */
export async function checkAttributionWirable(directory: string, label: string): Promise<void> {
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
        `Cannot wire ${label} attribution in ${existing}: invalid JSON (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Cannot wire ${label} attribution in ${existing}: root is not an object.`);
    }
    if ("gate" in parsed && (typeof parsed.gate !== "object" || parsed.gate === null)) {
      throw new Error(`Cannot wire ${label} attribution in ${existing}: gate is not a mapping.`);
    }
    return;
  }
  const doc = parseDocument(await fs.readFile(existing, "utf8"));
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error(`Cannot wire ${label} attribution in ${existing}: root is not a mapping.`);
  }
  const gateValue = doc.contents !== null ? doc.get("gate", true) : undefined;
  if (gateValue !== undefined && !isMap(gateValue)) {
    throw new Error(`Cannot wire ${label} attribution in ${existing}: gate is not a mapping.`);
  }
  assertNativeShape(doc, existing, label);
}
