/**
 * Shared attribution-init machinery: the producer-agnostic half of the
 * `/df-init-*` flows (block read/write/refresh, trial-run, command
 * executor). Extracted from `semgrep-init.ts` (plan 46 decision):
 * per-producer front ends (`semgrep-init.ts`, `tsc-init.ts`,
 * `eslint-init.ts`) own
 * detection, plan-building, orchestration copy, and report wording;
 * everything here is parameterized by producer `label` (report/error
 * wording) and `format` (translator registry key). Companion-owned
 * (plan 48 slice 2) — imports core only, never the reverse.
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import type {
  ManualAttributionArgs,
  ProducerInitCommandDeps,
} from "opencode-dev-framework/dist/core/attribution.js";
import {
  EmptyFindingsError,
  translateProducerOutput,
} from "opencode-dev-framework/dist/core/attribution.js";
import { normalizeAttributionScope } from "opencode-dev-framework/dist/core/attribution-selection.js";
import { splitCommand } from "opencode-dev-framework/dist/core/command-utils.js";
import { docHasNativeKeys, existingConfigPath } from "opencode-dev-framework/dist/core/config.js";
import {
  type CommandResult,
  isAbortedSignal,
  type RunCommand,
} from "opencode-dev-framework/dist/core/host.js";
import { TRIAL_RUN_TIMEOUT_SECONDS } from "opencode-dev-framework/dist/core/installer.js";
import { isMap, isScalar, isSeq, Pair, parseDocument, Scalar, YAMLMap, YAMLSeq } from "yaml";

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

/**
 * Check/producer/format triple every init flow writes, plus the
 * multi-block identity (plan 49): `name` namespaces the entry's keys
 * and `scope` bounds its files. Written only when a flow wires more
 * than one entry — a single plan carries neither, so single-block
 * configs stay byte-identical to the pre-list shape.
 */
export interface AttributionPlan {
  check: string;
  producer: string;
  format: string;
  name?: string;
  scope?: string;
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
  const gateMap = writableGateMap(doc, configPath, label);
  const current = gateMap.get("attribution", true);
  if (current !== undefined && current !== null && !(isScalar(current) && current.value == null)) {
    return { action: "skipped-present" };
  }
  const block = attributionEntryNode(plan, opts.active);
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
 * The writable `gate:` map of a parsed document, created when absent.
 * NB: `doc.set("gate", {})` stores a raw object, not a node — build
 * real YAMLMaps so inert reason comments have a node to hang on.
 */
function writableGateMap(
  doc: ReturnType<typeof parseDocument>,
  configPath: string,
  label: string,
): YAMLMap {
  const gateValue = doc.contents === null ? undefined : doc.get("gate", true);
  if (
    gateValue === undefined ||
    gateValue === null ||
    (isScalar(gateValue) && gateValue.value == null)
  ) {
    const gateMap = new YAMLMap();
    doc.set("gate", gateMap);
    return gateMap;
  }
  if (!isMap(gateValue)) {
    throw new Error(`Cannot wire ${label} attribution in ${configPath}: gate: is not a mapping.`);
  }
  return gateValue;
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

/**
 * Write a multi-entry attribution list in one go (plan 49 slice 4):
 * one sequence item per plan, each entry's `active` flag from its own
 * trial — a failed project's block lands inert with its reason as a
 * comment (YAML only), never holding the passed projects hostage.
 * Same present-refusal and shape rules as the single writer.
 */
export async function writeAttributionBlocks(
  directory: string,
  entries: Array<{ plan: AttributionPlan; active: boolean; reason?: string }>,
  label: string,
): Promise<AttributionWriteResult> {
  const existing = existingConfigPath(directory);
  const configPath = existing ?? join(directory, ".dev-framework.yml");
  if (configPath.endsWith(".json")) {
    return writeAttributionBlocksJson(configPath, entries, existing === undefined, label);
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
  const gateMap = writableGateMap(doc, configPath, label);
  const current = gateMap.get("attribution", true);
  if (current !== undefined && current !== null && !(isScalar(current) && current.value == null)) {
    return { action: "skipped-present" };
  }
  const seq = new YAMLSeq();
  for (const entry of entries) {
    const block = attributionEntryNode(entry.plan, entry.active);
    if (!entry.active) {
      // The reason hangs on the item node (a seq Pair would render a
      // spurious empty key) — mirrors the single writer's comment.
      block.commentBefore = ` ${entry.reason ?? "trial-run failed — set findings: true after fixing"} `;
    }
    seq.add(block);
  }
  gateMap.set("attribution", seq);
  await fs.writeFile(configPath, String(doc), "utf8");
  return {
    action: existing === undefined ? "created" : "merged",
    active: entries.some((e) => e.active),
  };
}

/** One attribution entry as a YAMLMap node (shared by writers). */
function attributionEntryNode(plan: AttributionPlan, active: boolean): YAMLMap {
  const block = new YAMLMap();
  if (plan.name !== undefined) block.set("name", plan.name);
  if (plan.scope !== undefined) block.set("scope", plan.scope);
  block.set("findings", active);
  block.set("check", plan.check);
  block.set("producer", plan.producer);
  block.set("format", plan.format);
  return block;
}

/** One attribution entry as a plain JSON object (shared by writers).
 * Key order matches the YAML node so both containers read alike. */
function attributionEntryObject(plan: AttributionPlan, active: boolean): Record<string, unknown> {
  return {
    ...(plan.name !== undefined ? { name: plan.name } : {}),
    ...(plan.scope !== undefined ? { scope: plan.scope } : {}),
    findings: active,
    check: plan.check,
    producer: plan.producer,
    format: plan.format,
  };
}

async function writeAttributionBlocksJson(
  configPath: string,
  entries: Array<{ plan: AttributionPlan; active: boolean; reason?: string }>,
  isNew: boolean,
  label: string,
): Promise<AttributionWriteResult> {
  const { obj, gate } = await loadJsonGateForWrite(configPath, label);
  if (gate.attribution !== undefined && gate.attribution !== null) {
    return { action: "skipped-present" };
  }
  gate.attribution = entries.map((entry) => attributionEntryObject(entry.plan, entry.active));
  await fs.writeFile(configPath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  return {
    action: isNew ? "created" : "merged",
    active: entries.some((e) => e.active),
  };
}

export interface AttributionBlockState {
  configPath: string;
  json: boolean;
  findings: boolean;
  check: string;
  producer: string;
  format: string;
  name?: string;
  scope?: string;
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
  const raw = await readRawAttribution(directory, label);
  if (raw === undefined) return undefined;
  return {
    configPath: raw.configPath,
    json: raw.json,
    ...attributionFields(raw.configPath, raw.value, label),
  };
}

/**
 * The raw `gate.attribution` value (YAML node or JSON value, map or
 * list) plus its config home, or undefined when unwired. Throws the
 * same readable shape errors as the writers so a broken file fails
 * before the trial in both flows.
 */
async function readRawAttribution(
  directory: string,
  label: string,
): Promise<{ configPath: string; json: boolean; value: unknown } | undefined> {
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
    return { configPath: existing, json: true, value: attribution };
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
  return { configPath: existing, json: false, value: attribution };
}

/**
 * Normalize a wired attribution value (YAMLMap or plain JSON object)
 * to its fields (findings/check/producer/format, plus optional
 * name/scope). Anything else — or wrong field types — is a malformed
 * block the loader would reject, so refresh refuses loudly instead
 * of writing around it.
 */
function attributionFields(
  configPath: string,
  attribution: unknown,
  label: string,
): {
  findings: boolean;
  check: string;
  producer: string;
  format: string;
  name?: string;
  scope?: string;
} {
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
        name: attribution.get("name"),
        scope: attribution.get("scope"),
      }
    : typeof attribution === "object" && attribution !== null && !Array.isArray(attribution)
      ? (attribution as Record<string, unknown>)
      : undefined;
  if (record === undefined) {
    throw new Error(
      `Cannot refresh ${label} attribution in ${configPath}: gate.attribution is not a mapping.`,
    );
  }
  const { findings, check, producer, format, name, scope } = record;
  if (
    typeof findings !== "boolean" ||
    typeof check !== "string" ||
    typeof producer !== "string" ||
    typeof format !== "string" ||
    (name !== undefined && typeof name !== "string") ||
    (scope !== undefined && typeof scope !== "string")
  ) {
    throw new Error(
      `Cannot refresh ${label} attribution in ${configPath}: gate.attribution is malformed (want findings/check/producer/format, plus optional name/scope).`,
    );
  }
  return {
    findings,
    check,
    producer,
    format,
    ...(typeof name === "string" ? { name } : {}),
    ...(typeof scope === "string" ? { scope } : {}),
  };
}

/**
 * Read every wired attribution entry plus the container shape (single
 * map vs list) the refresh writer must preserve. Undefined when
 * unwired. Malformed entries throw the same readable errors as the
 * single reader.
 */
export async function readAttributionBlocks(
  directory: string,
  label: string,
): Promise<
  { entries: AttributionBlockState[]; list: boolean; configPath: string; json: boolean } | undefined
> {
  const raw = await readRawAttribution(directory, label);
  if (raw === undefined) return undefined;
  const toState = (item: unknown): AttributionBlockState => ({
    configPath: raw.configPath,
    json: raw.json,
    ...attributionFields(raw.configPath, item, label),
  });
  const shape = { configPath: raw.configPath, json: raw.json };
  if (Array.isArray(raw.value)) {
    return { ...shape, list: true, entries: raw.value.map(toState) };
  }
  if (isSeq(raw.value)) {
    return { ...shape, list: true, entries: raw.value.items.map(toState) };
  }
  return { ...shape, list: false, entries: [toState(raw.value)] };
}

export type AttributionRefreshResult =
  | { action: "current" }
  | { action: "updated"; changes: string[] };

/**
 * True when refresh removes a legacy- or hand-wired `--baseline-commit`
 * scope: the wired commands carry the flag and the fresh plan does not.
 * The refresh still rewrites (detection is source of truth) but the
 * report must name the removal — burying it in "(check, producer)"
 * would surprise an operator who deliberately scoped to a release tag.
 */
export function droppedBaselineScope(
  state: Pick<AttributionBlockState, "check" | "producer">,
  plan: Pick<AttributionPlan, "check" | "producer">,
): boolean {
  const had =
    state.check.includes("--baseline-commit") || state.producer.includes("--baseline-commit");
  const keeps =
    plan.check.includes("--baseline-commit") || plan.producer.includes("--baseline-commit");
  return had && !keeps;
}

/**
 * Rewrite a wired block's check/producer/format (and name/scope
 * identity, set or deleted to match the plan) in place when fresh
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
  if (state.name !== plan.name) changes.push("name");
  if (state.scope !== plan.scope) changes.push("scope");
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
    if (changes.includes("name")) {
      if (plan.name !== undefined) attribution.name = plan.name;
      else delete attribution.name;
    }
    if (changes.includes("scope")) {
      if (plan.scope !== undefined) attribution.scope = plan.scope;
      else delete attribution.scope;
    }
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
    if (changes.includes("name")) {
      if (plan.name !== undefined) attribution.set("name", plan.name);
      else attribution.delete("name");
    }
    if (changes.includes("scope")) {
      if (plan.scope !== undefined) attribution.set("scope", plan.scope);
      else attribution.delete("scope");
    }
    await fs.writeFile(state.configPath, String(doc), "utf8");
  }
  return { action: "updated", changes };
}

/**
 * Canonical scope for identity compares: the loader's normalized
 * form, so a wired entry spelled `packages/a/` matches a plan
 * scoped `packages/a` (and vice versa) instead of appending a
 * second entry that normalizes to a duplicate name at load.
 * Un-normalizable wired scopes (legacy hand-edits) compare raw.
 */
export function canonicalAttributionScope(scope: string | undefined): string {
  if (scope === undefined) return "";
  try {
    return normalizeAttributionScope(scope) ?? "";
  } catch {
    return scope;
  }
}

/** Identity of one attribution entry across refreshes: its name when
 * named, else its canonical scope, else the legacy unkeyed slot. */
function attributionEntryKey(entry: { name?: string; scope?: string }): string {
  return entry.name ?? canonicalAttributionScope(entry.scope);
}

export function attributionEntryLabel(entry: { name?: string; scope?: string }): string {
  return entry.name ?? entry.scope ?? "(unscoped)";
}

/**
 * Find the wired entry a plan refreshes: identity-key match first,
 * then the scope fallback (either side unnamed, scopes equal) — the
 * same matching `refreshAttributionBlocks` reconciles with.
 */
function findWiredEntryForPlan(
  entries: AttributionBlockState[],
  plan: AttributionPlan,
): AttributionBlockState | undefined {
  const byKey = entries.find((entry) => attributionEntryKey(entry) === attributionEntryKey(plan));
  if (byKey !== undefined) return byKey;
  const scopeKey = canonicalAttributionScope(plan.scope);
  return entries.find(
    (entry) =>
      (entry.name === undefined || plan.name === undefined) &&
      canonicalAttributionScope(entry.scope) === scopeKey,
  );
}

export type AttributionBlocksRefreshResult =
  | { action: "current"; baselineDropped: false }
  | { action: "updated"; changes: string[]; baselineDropped: boolean };

/**
 * Full re-sync of a wired attribution container against freshly
 * detected plans (plan 49 slice 4), matched by entry identity:
 *
 * - Matched entries get check/producer/format re-synced in place;
 *   `findings` and comments stay operator-owned. A matched entry
 *   whose trial failed is pinned to its wired values here — refresh
 *   never disarms or converts on a failed trial.
 * - Newly discovered entries are appended active when their trial
 *   passed; failed-trial newcomers are not added.
 * - Matching is by entry key (name, else scope), with a scope
 *   fallback for legacy unkeyed entries (pre-list single maps)
 *   against named plans of the same scope.
 * - Wired entries this producer owns (same format) that detection no
 *   longer sees: dropped loudly when their directory is gone
 *   (removal is real, config converges), and the whole write refuses
 *   when the directory persists but the project is undiscoverable
 *   (discovery is broken — fail closed, nothing written).
 * - Entries owned by another format are preserved untouched unless a
 *   desired plan matches one by identity — that is a producer switch,
 *   refused like the single-block refresh.
 *
 * Container shape is preserved: a wired list stays a list; a wired
 * single map grows into a list only when the final entry count
 * exceeds one.
 *
 * With `exhaustive: false` (declared-entry flows) the attempts
 * enumerate only the declared entries: unmatched wired entries are
 * preserved untouched regardless of format — the drop/refuse
 * rediscovery above is reserved for detection flows that truly
 * enumerate every project of the format.
 */
export async function refreshAttributionBlocks(
  directory: string,
  wired: {
    entries: AttributionBlockState[];
    list: boolean;
    configPath?: string;
    json?: boolean;
  },
  attempts: Array<{ plan: AttributionPlan; trialOk: boolean }>,
  label: string,
  opts: { exhaustive?: boolean } = {},
): Promise<AttributionBlocksRefreshResult> {
  const changes: string[] = [];
  let baselineDropped = false;
  const configPath =
    wired.configPath ?? wired.entries[0]?.configPath ?? join(directory, ".dev-framework.yml");
  const isJson = wired.json ?? wired.entries[0]?.json ?? false;
  const planFormat = attempts[0]?.plan.format ?? "";

  // Match one attempt to one wired entry: a format mismatch is a
  // producer switch (refused), and a failed trial pins the entry to
  // its wired values — refresh never disarms or converts on failure.
  const effectivePlan = (
    hit: AttributionBlockState,
    attempt: { plan: AttributionPlan; trialOk: boolean },
  ): AttributionPlan => {
    if (hit.format !== attempt.plan.format) {
      throw new Error(
        `Cannot refresh ${label} attribution in ${configPath}: block \`${attributionEntryLabel(hit)}\` is wired for format \`${hit.format}\` — ` +
          "owned by another producer. Remove it (or re-wire without --refresh) to switch producers. Nothing written.",
      );
    }
    return attempt.trialOk
      ? attempt.plan
      : {
          check: hit.check,
          producer: hit.producer,
          format: hit.format,
          ...(hit.name !== undefined ? { name: hit.name } : {}),
          ...(hit.scope !== undefined ? { scope: hit.scope } : {}),
        };
  };

  const byKey = new Map<string, AttributionBlockState>();
  for (const entry of wired.entries) {
    const key = attributionEntryKey(entry);
    if (!byKey.has(key)) byKey.set(key, entry);
  }
  const matched = new Map<AttributionBlockState, AttributionPlan>();
  const additions: AttributionPlan[] = [];
  const unmatchedAttempts: Array<{ plan: AttributionPlan; trialOk: boolean }> = [];
  for (const attempt of attempts) {
    const hit = byKey.get(attributionEntryKey(attempt.plan));
    if (hit === undefined) {
      unmatchedAttempts.push(attempt);
      continue;
    }
    matched.set(hit, effectivePlan(hit, attempt));
  }
  // Scope fallback: identity matched by scope when either side is
  // unnamed — a legacy unkeyed entry (pre-list single map) matches a
  // named plan of the same scope (single→list conversion when a
  // second project appears), and a lone unnamed plan matches a named
  // root entry (list→single shrink when the last member vanishes).
  for (const attempt of unmatchedAttempts) {
    const scopeKey = attempt.plan.scope ?? "";
    const hit = wired.entries.find(
      (entry) =>
        !matched.has(entry) &&
        (entry.name === undefined || attempt.plan.name === undefined) &&
        (entry.scope ?? "") === scopeKey,
    );
    if (hit === undefined) {
      if (attempt.trialOk) additions.push(attempt.plan);
      continue;
    }
    matched.set(hit, effectivePlan(hit, attempt));
  }
  // Owned-but-undiscovered entries: drop (directory gone) or refuse
  // (directory persists). Foreign entries are not ours to re-sync.
  const keptForeign: AttributionBlockState[] = [];
  for (const entry of wired.entries) {
    if (matched.has(entry) || entry.format !== planFormat || opts.exhaustive === false) {
      if (!matched.has(entry)) keptForeign.push(entry);
      continue;
    }
    const dir = entry.scope ?? ".";
    let exists = true;
    try {
      await fs.stat(join(directory, ...dir.split("/")));
    } catch {
      exists = false;
    }
    if (exists) {
      throw new Error(
        `Cannot refresh ${label} attribution in ${configPath}: entry \`${attributionEntryLabel(entry)}\` ` +
          `was not rediscovered but its directory ${dir} persists — discovery may be broken, so the write is refused. ` +
          "Fix discovery (or remove the entry) and re-run. Nothing written.",
      );
    }
    changes.push(`dropped ${attributionEntryLabel(entry)} (directory gone)`);
  }
  for (const [entry, plan] of matched) {
    const fields: string[] = [];
    if (entry.check !== plan.check) fields.push("check");
    if (entry.producer !== plan.producer) fields.push("producer");
    if (entry.format !== plan.format) fields.push("format");
    if (entry.name !== plan.name) fields.push("name");
    if (entry.scope !== plan.scope) fields.push("scope");
    if (fields.length > 0) {
      changes.push(`refreshed ${attributionEntryLabel(entry)} (${fields.join(", ")})`);
    }
    // Matched plans are effective plans: a failed trial pins the
    // entry to its wired values, so a pinned entry can never read
    // as a strip here — only a rewritten entry reports.
    if (droppedBaselineScope(entry, plan)) baselineDropped = true;
  }
  for (const plan of additions) {
    changes.push(`added ${attributionEntryLabel(plan)}`);
  }
  if (changes.length === 0) {
    return { action: "current", baselineDropped: false };
  }
  if (isJson) {
    await rewriteAttributionBlocksJson(configPath, wired, matched, additions, keptForeign, label);
  } else {
    await rewriteAttributionBlocksYaml(configPath, wired, matched, additions, keptForeign, label);
  }
  return { action: "updated", changes, baselineDropped };
}

async function rewriteAttributionBlocksJson(
  configPath: string,
  wired: { entries: AttributionBlockState[]; list: boolean },
  matched: Map<AttributionBlockState, AttributionPlan>,
  additions: AttributionPlan[],
  keptForeign: AttributionBlockState[],
  label: string,
): Promise<void> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
  } catch (error) {
    throw new Error(
      `Cannot refresh ${label} attribution in ${configPath}: invalid JSON (${error instanceof Error ? error.message : String(error)}).`,
    );
  }
  const gate = parsed.gate as Record<string, unknown>;
  const current = gate.attribution;
  const items: Record<string, unknown>[] = Array.isArray(current)
    ? (current as Record<string, unknown>[])
    : [current as Record<string, unknown>];
  const byState = new Map(wired.entries.map((e, i) => [e, items[i]]));
  const finalItems: Record<string, unknown>[] = [];
  for (const entry of wired.entries) {
    const item = byState.get(entry);
    if (item === undefined) continue;
    const plan = matched.get(entry);
    if (plan !== undefined) {
      item.check = plan.check;
      item.producer = plan.producer;
      item.format = plan.format;
      // Identity removals apply too — a counted change must converge.
      if (plan.name !== undefined) item.name = plan.name;
      else delete item.name;
      if (plan.scope !== undefined) item.scope = plan.scope;
      else delete item.scope;
      finalItems.push(item);
    } else if (keptForeign.includes(entry)) {
      finalItems.push(item);
    }
  }
  for (const plan of additions) {
    finalItems.push(attributionEntryObject(plan, true));
  }
  if (finalItems.length === 0) {
    delete gate.attribution;
  } else {
    gate.attribution = wired.list || finalItems.length > 1 ? finalItems : finalItems[0];
  }
  await fs.writeFile(configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
}

async function rewriteAttributionBlocksYaml(
  configPath: string,
  wired: { entries: AttributionBlockState[]; list: boolean },
  matched: Map<AttributionBlockState, AttributionPlan>,
  additions: AttributionPlan[],
  keptForeign: AttributionBlockState[],
  label: string,
): Promise<void> {
  const doc = parseDocument(await fs.readFile(configPath, "utf8"));
  const gateValue = doc.get("gate", true);
  if (!isMap(gateValue)) {
    throw new Error(
      `Cannot refresh ${label} attribution in ${configPath}: gate.attribution is not a mapping.`,
    );
  }
  const current = gateValue.get("attribution", true);
  const nodes: unknown[] = isSeq(current) ? [...current.items] : [current];
  const byState = new Map(wired.entries.map((e, i) => [e, nodes[i]]));
  const finalNodes: unknown[] = [];
  for (const entry of wired.entries) {
    const node = byState.get(entry);
    if (!isMap(node)) continue;
    const plan = matched.get(entry);
    if (plan !== undefined) {
      node.set("check", plan.check);
      node.set("producer", plan.producer);
      node.set("format", plan.format);
      // Identity removals apply too — a counted change must converge.
      if (plan.name !== undefined) node.set("name", plan.name);
      else node.delete("name");
      if (plan.scope !== undefined) node.set("scope", plan.scope);
      else node.delete("scope");
      finalNodes.push(node);
    } else if (keptForeign.includes(entry)) {
      finalNodes.push(node);
    }
  }
  for (const plan of additions) {
    finalNodes.push(attributionEntryNode(plan, true));
  }
  if (finalNodes.length === 0) {
    gateValue.delete("attribution");
  } else if (wired.list || finalNodes.length > 1) {
    const seq = new YAMLSeq();
    for (const node of finalNodes) seq.add(node as never);
    gateValue.set("attribution", seq);
  } else {
    gateValue.set("attribution", finalNodes[0] as never);
  }
  await fs.writeFile(configPath, String(doc), "utf8");
}

/**
 * Load (or start) a JSON config and resolve its writable `gate`
 * record for the attribution writers. A present-but-malformed `gate`
 * is refused, never silently replaced; explicit null absorbs as
 * absent (parity with the YAML branch). A missing file starts empty.
 */
async function loadJsonGateForWrite(
  configPath: string,
  label: string,
): Promise<{ obj: Record<string, unknown>; gate: Record<string, unknown> }> {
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
  if (obj.gate === null || obj.gate === undefined) {
    const gate: Record<string, unknown> = {};
    obj.gate = gate;
    return { obj, gate };
  }
  if (typeof obj.gate === "object" && !Array.isArray(obj.gate)) {
    return { obj, gate: obj.gate as Record<string, unknown> };
  }
  throw new Error(`Cannot wire ${label} attribution in ${configPath}: gate: is not a mapping.`);
}

async function writeAttributionBlockJson(
  configPath: string,
  plan: AttributionPlan,
  opts: { active: boolean; reason?: string },
  isNew: boolean,
  label: string,
): Promise<AttributionWriteResult> {
  const { obj, gate } = await loadJsonGateForWrite(configPath, label);
  if (gate.attribution !== undefined && gate.attribution !== null) {
    return { action: "skipped-present" };
  }
  gate.attribution = attributionEntryObject(plan, opts.active);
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
    opts: { signal?: AbortSignal; refresh?: boolean; manual?: ManualAttributionArgs },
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
    manual: deps.manual,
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
    | { ok: true; lines: string[]; questions: string[]; plans: AttributionPlan[] }
  >;
  /** Extra report lines after a write (semgrep starter scaffold). */
  postWrite?: (directory: string, run: RunCommand, trialOk: boolean) => Promise<string[]>;
  /**
   * Declared-entry flow (manual): the spec enumerates exactly the
   * operator-declared entries, NOT a rediscovery of every entry of
   * the format. Refresh therefore matches by entry identity and
   * preserves every other wired entry untouched (never drop/refuse
   * siblings), and a format mismatch against the matched entry
   * refuses BEFORE the trial producer runs.
   */
  declared?: boolean;
  /**
   * Report lines when no translator is registered for `format`,
   * overriding the shared install-the-companion wording (manual
   * declarations name a possibly typo'd key and list known formats).
   */
  translatorMissingLines?: (format: string) => string[];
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
  opts: { signal?: AbortSignal; refresh?: boolean; manual?: ManualAttributionArgs },
  spec: ProducerInitSpec,
): Promise<AttributionInitOutcome> {
  const { commandName, label, format } = spec;
  const lines: string[] = [];
  const questions: string[] = [];
  if (!translatorRegistered(format)) {
    return {
      clean: true,
      handoff: true,
      lines: spec.translatorMissingLines?.(format) ?? [
        `${commandName}: no translator is registered for format \`${format}\` — ` +
          "install the opencode-dev-framework-attribution companion (listed before core) and re-run. Nothing written.",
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
  const wired = opts.refresh ? await readAttributionBlocks(directory, label) : undefined;
  const plans = pre.plans;
  // Declared refresh: a format mismatch against the matched entry
  // refuses BEFORE the trial producer executes — the operator
  // declared a producer switch, not a trial.
  if (spec.declared === true && wired !== undefined) {
    const configPath =
      wired.configPath ?? wired.entries[0]?.configPath ?? join(directory, ".dev-framework.yml");
    for (const plan of plans) {
      const hit = findWiredEntryForPlan(wired.entries, plan);
      if (hit !== undefined && hit.format !== plan.format) {
        throw new Error(
          `Cannot refresh ${label} attribution in ${configPath}: block \`${attributionEntryLabel(hit)}\` is wired for format \`${hit.format}\` — ` +
            "owned by another producer. Remove it (or re-wire without --refresh) to switch producers. Nothing written.",
        );
      }
    }
  }
  const trials: AttributionTrialResult[] = [];
  for (const plan of plans) {
    trials.push(
      await trialRunProducer(directory, run, plan.producer, format, { signal: opts.signal }),
    );
  }
  // Transport-independent abort check: runners may surface an abort as
  // 127, a timeout, or a throw — re-reading the caller's signal after
  // the await catches every representation. Cancelled never writes.
  if (trials.some((t) => t.cancelled === true) || isAbortedSignal(opts.signal)) {
    return {
      clean: true,
      handoff: false,
      lines: ["Trial cancelled — nothing written."],
      questions,
    };
  }
  const multi = plans.length > 1;
  const trialLine = (plan: AttributionPlan, trial: AttributionTrialResult): string => {
    const id = attributionEntryLabel(plan);
    const subject = multi ? `Trial-run (${id})` : "Trial-run";
    return trial.ok
      ? `${subject}: PASS (${trial.findings ?? 0} finding(s) through the ${format} translator).`
      : `${subject}: FAIL (${trial.error ?? `exit ${trial.exitCode}`})`;
  };
  if (wired !== undefined) {
    // Legacy shape: a wired single map against a single fresh plan
    // keeps the pre-list refresh byte-identically.
    const legacyState = !wired.list && plans.length === 1 ? wired.entries[0] : undefined;
    if (legacyState !== undefined) {
      const trial = trials[0] as AttributionTrialResult;
      if (!trial.ok) {
        lines.push(
          `${trialLine(plans[0] as AttributionPlan, trial)} — existing block left untouched.`,
        );
        return { clean: true, handoff: true, lines, questions };
      }
      lines.push(trialLine(plans[0] as AttributionPlan, trial));
      const refreshed = await refreshAttributionBlock(
        legacyState,
        plans[0] as AttributionPlan,
        label,
      );
      if (refreshed.action === "current") {
        lines.push(
          `Config: gate.attribution already current (matches ${spec.declared === true ? "the declared entry" : "fresh detection"}) — nothing written.`,
        );
        return { clean: true, handoff: false, lines, questions };
      }
      lines.push(
        `Config: gate.attribution refreshed (${refreshed.changes.join(", ")}) — findings preserved (${legacyState.findings ? "stays active" : "stays inert"})` +
          (legacyState.findings ? "." : " (trial passes now — flip findings: true when ready)."),
      );
      if (droppedBaselineScope(legacyState, plans[0] as AttributionPlan)) {
        lines.push(
          "Note: refresh dropped a --baseline-commit scope from the wired block " +
            "(it rewrites the worktree on clean repos and skips unstaged edits). " +
            "Pre-existing findings now report as notices instead of being hidden.",
        );
      }
      if (spec.postWrite !== undefined) lines.push(...(await spec.postWrite(directory, run, true)));
      return { clean: false, handoff: true, lines, questions };
    }
    // List re-sync: per-block trials already ran; pinning failed
    // trials and skipping failed newcomers is the writer's job.
    // Refusals (directory persists, foreign format) throw readably
    // out of the re-sync.
    plans.forEach((plan, i) => {
      const trial = trials[i] as AttributionTrialResult;
      lines.push(trialLine(plan, trial) + (trial.ok ? "" : " — existing entry left untouched."));
    });
    const refreshed = await refreshAttributionBlocks(
      directory,
      wired,
      plans.map((plan, i) => ({ plan, trialOk: (trials[i] as AttributionTrialResult).ok })),
      label,
      { exhaustive: spec.declared !== true },
    );
    if (refreshed.action === "current") {
      lines.push(
        `Config: gate.attribution already current (matches ${spec.declared === true ? "the declared entry" : "fresh detection"}) — nothing written.`,
      );
      // A failed trial pinned/skipped an entry: the operator must see
      // it (mirrors the legacy branch) — silence would read as a clean
      // no-op refresh.
      return { clean: true, handoff: trials.some((t) => !t.ok), lines, questions };
    }
    lines.push(
      `Config: gate.attribution refreshed (${refreshed.changes.join(", ")}) — findings preserved.`,
    );
    if (refreshed.baselineDropped) {
      lines.push(
        "Note: refresh dropped a --baseline-commit scope from a wired entry " +
          "(it rewrites the worktree on clean repos and skips unstaged edits). " +
          "Pre-existing findings now report as notices instead of being hidden.",
      );
    }
    if (spec.postWrite !== undefined) {
      lines.push(
        ...(await spec.postWrite(
          directory,
          run,
          trials.every((t) => t.ok),
        )),
      );
    }
    return { clean: false, handoff: true, lines, questions };
  }
  if (!multi) {
    const plan = plans[0] as AttributionPlan;
    const trial = trials[0] as AttributionTrialResult;
    const active = trial.ok;
    lines.push(
      trial.ok ? trialLine(plan, trial) : `${trialLine(plan, trial)} — writing the block inert.`,
    );
    const write = await writeAttributionBlock(
      directory,
      plan,
      {
        active,
        reason: trial.error ?? `producer exit ${trial.exitCode}`,
      },
      label,
    );
    if (write.action === "skipped-present") {
      lines.push(
        "Config: gate.attribution already present — left untouched (remove it to re-wire).",
      );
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
  // Multi-entry fresh write: per-block trials, then one list write —
  // passed blocks active, failed blocks inert (plan 47 §6 partial
  // failure is per-block).
  const writeEntries = plans.map((plan, i) => {
    const trial = trials[i] as AttributionTrialResult;
    lines.push(trialLine(plan, trial) + (trial.ok ? "" : " — writing that block inert."));
    return {
      plan,
      active: trial.ok,
      reason: trial.error ?? `producer exit ${trial.exitCode}`,
    };
  });
  const write = await writeAttributionBlocks(directory, writeEntries, label);
  if (write.action === "skipped-present") {
    lines.push("Config: gate.attribution already present — left untouched (remove it to re-wire).");
    return { clean: true, handoff: false, lines, questions };
  }
  const activeCount = writeEntries.filter((e) => e.active).length;
  const inertCount = writeEntries.length - activeCount;
  lines.push(
    `Config: gate.attribution ${write.action} as a ${plans.length}-entry list ` +
      `(${activeCount} active, ${inertCount} inert` +
      (inertCount > 0 ? " — flip findings: true after fixing the trial" : "") +
      ").",
  );
  if (spec.postWrite !== undefined) {
    lines.push(
      ...(await spec.postWrite(
        directory,
        run,
        trials.every((t) => t.ok),
      )),
    );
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
