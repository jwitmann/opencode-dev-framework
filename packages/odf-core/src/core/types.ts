/**
 * Shared types for opencode-dev-framework.
 *
 * The config vocabulary follows docs/plans/03-config-spec.md.
 */

export type Profile = "off" | "advisory" | "standard" | "strict";

export type ProtectMode = "warn" | "deny";

export type GateScope = "all" | "changed";

/**
 * Host seam availability, probed once at mount with guarded reads and
 * rendered by status so a degraded mount reads as degraded. Shared named
 * type so the forked `HookState` definitions (`registry.ts`,
 * `run-hooks.ts`) cannot skew: one shape, two references.
 */
export interface HostSeams {
  tools: boolean;
  goals: boolean;
  approval: boolean;
  /** DSH-only: the host subagent service (specialist dispatch). */
  subagents: boolean;
  /** DSH-only: the agent-preset registry (read-only reviewer preset). */
  agentPresets: boolean;
  /** DSH-only: the session-history query service (continuity probe). */
  sessionQuery: boolean;
}

/**
 * A command specification: either a single default command string, or a map
 * of per-extension overrides keyed by extension (e.g. `.go`).
 */
export type CommandMap = string | Record<string, string>;

export interface CommandsConfig {
  test?: string;
  typecheck?: string;
  format?: CommandMap;
  lint?: CommandMap;
  test_changed?: string;
}

/**
 * A named project-specific acceptance check, run by the gate after the
 * built-in steps. Sequential in declaration order; every step runs even
 * when an earlier one fails (same aggregation as the rest of `runGate`).
 */
export interface AcceptanceCheck {
  /** Unique, non-empty step name. Reported as `acceptance:<name>`. */
  name: string;
  /** Command template. Supports the same `{files}` substitution as tests. */
  command: string;
  /** Per-check timeout in seconds. Falls back to `gate.timeout`, then default. */
  timeout?: number;
}

/**
 * Failure baseline (plan 38): accepted (check × file) failure pairs.
 * Optional throughout; `resolveConfig` fills `stale`/`prune` defaults.
 * Unrelated to `deps.baseline: EnforceableSnapshot` (plan 31 contract
 * weakening) — same word, different concept.
 */
export interface BaselineConfig {
  /** Project-relative path of the committed baseline file. */
  file: string;
  /** Check identities eligible for acceptance (v1: `lint` only). */
  checks: string[];
  stale?: "notify" | "fail";
  prune?: "manual" | "auto";
}

/**
 * Session-scoped finding attribution (plan 41, multi-block plan 49):
 * blame-gated split of baseline-scanner findings into
 * session-attributed (block) vs foreign (notice). One entry per
 * block; `gate.attribution` in a resolved config is the normalized
 * entry list (a single map normalizes to a one-entry list).
 * Optional throughout; `resolveConfig` fills `format` default and
 * the entry `name`.
 */
export interface AttributionConfig {
  /**
   * Entry identity: namespaces finding/race/notice keys so blocks
   * never collide. Defaults to `scope` at resolution; an unscoped
   * legacy entry stays unnamed (bare step name, plan 49 slice 3).
   * Duplicate resolved names are a load-time error — the name is
   * the key namespace.
   */
  name?: string;
  /**
   * Directory scope: the entry's files are this directory plus its
   * descendants. Absent = unconditional (the legacy single-block
   * shape, preserved exactly by normalization). Scopes normalize at
   * load and are consumed by the slice-1 overlap validation; runtime
   * selection is plan 49 slice 2.
   */
  scope?: string;
  /**
   * Master switch. Absent section or false = feature off (inert by
   * default). When true, `check` runs as a gate step and `producer`
   * feeds the translator on that step's failure. `resolveConfig`
   * defaults it to false; `findings: true` without `check` and
   * `producer` is a load-time error.
   */
  findings?: boolean;
  /**
   * Verdict command (human output, exit code = verdict). Runs as the
   * `attribution` gate step when `findings` is true. `{files}` is
   * rejected — the scanner always runs full-tree and attribution
   * scopes the findings (blame plus the changed-files slice), so
   * per-file substitution would silently narrow the scan.
   * Required when `findings` is true (enforced at resolve time).
   */
  check?: string;
  /**
   * Failure-only structured feed for the translator (typically the
   * same scanner with `--sarif --quiet`). `{files}` is rejected.
   * Required when `findings` is true (enforced at resolve time).
   */
  producer?: string;
  /**
   * Producer output format. Open string by design (plan 42): the closed
   * enum lives companion-side as its registration contract; core never
   * names a scanner format. Unregistered values fail closed.
   */
  format?: string;
}

export interface GateConfig {
  run_typecheck: boolean;
  run_tests: boolean;
  /**
   * If true, gate failures are reported loudly. Note: OpenCode cannot
   * physically block session completion, so this is advisory by nature.
   */
  block_on_failure: boolean;
  skip_unchanged: boolean;
  scope: GateScope;
  lint_changed: boolean;
  /**
   * When true (standard/strict default), a session that changed files must
   * also produce a peer-review artifact before the completion gate passes.
   */
  require_review: boolean;
  /**
   * Named project-specific acceptance checks (`acceptance:<name>` steps).
   * Empty by default; run after the built-in gate steps, sequentially.
   */
  acceptance: AcceptanceCheck[];
  /** Per-command timeout in seconds. */
  timeout?: number;
  /** Maximum number of times a failing gate may re-block before standing down. */
  max_blocks: number;
  /** Findings rows before the overflow line. */
  findings_budget: number;
  /**
   * Ignore hotlist: project-relative globs the completion gate treats as
   * not-the-work (scratch, generated output). Applies to gate steps and
   * review coverage uniformly; the review artifact itself is always
   * retained regardless. Session-scoped `/df-ignore` entries union with
   * this list and die with the session.
   */
  ignore: string[];
  /** Failure baseline (plan 38); absent = feature off (inert by default). */
  baseline?: BaselineConfig;
  /**
   * Session-scoped finding attribution (plan 41; normalized entry
   * list, plan 49 slice 1); absent = feature off.
   */
  attribution?: AttributionConfig[];
}

export interface OnEditConfig {
  format: boolean;
  lint: boolean;
}

/**
 * Template-update policy. `exclude` holds deployment-relative globs
 * (matched with picomatch, `dot: true`) for shipped files the update
 * leaves alone — neither reported as drift nor written. Convenient for
 * trees you maintain yourself: e.g. `.opencode/skills/my-skill/**`.
 * Empty (default) updates everything.
 */
export interface UpdateConfig {
  exclude: string[];
}

export interface RulesConfig {
  /** Default is `replace` for the bundled constitution. */
  mode: "replace" | "append";
  /** Paths to Markdown rule files (absolute or relative to project root). */
  files: string[];
}

/**
 * Raw config as parsed from a config file. Every field is optional; defaults
 * are applied during resolution (see resolveConfig in config.ts).
 */
export interface Config {
  profile?: Profile;
  commands?: CommandsConfig;
  protect?: string[];
  protect_mode?: ProtectMode;
  protect_off?: boolean;
  gate?: Omit<Partial<GateConfig>, "attribution"> & {
    /** Raw attribution input: a single map or the entry list (plan 49). */
    attribution?: AttributionConfig | AttributionConfig[];
  };
  update?: Partial<UpdateConfig>;
  on_edit?: Partial<OnEditConfig>;
  exclude?: string[];
  rules?: string[] | RulesConfig;
  /** Path to a project style guide (absolute or relative to project root). */
  style_guide?: string;
  /** Use pre-commit for per-file linting when available (`auto`) or never (`off`). */
  precommit?: "auto" | "off";
  /**
   * Pre-flight task list: knowledge/state-building tasks that must be
   * completed (and written to the pre-flight artifact) before edit tools
   * are allowed. Empty (default) disables pre-flight enforcement.
   */
  preflight?: string[];
}

/**
 * Fully resolved config with profile defaults applied. All consumers of the
 * config should use this type, never the raw Config.
 */
export interface ResolvedConfig {
  profile: Profile;
  /** Absolute path of the config file that was loaded, if any. */
  configPath?: string;
  commands: CommandsConfig;
  protect: string[];
  protect_mode: ProtectMode;
  protect_off: boolean;
  gate: GateConfig;
  update: UpdateConfig;
  on_edit: OnEditConfig;
  exclude: string[];
  rules?: RulesConfig;
  style_guide?: string;
  precommit: "auto" | "off";
  preflight: string[];
}
