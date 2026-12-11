# opencode-dev-framework

[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/jwitmann/opencode-dev-framework) [![OpenCode V2](https://img.shields.io/badge/OpenCode-V2-111827)](https://opencode.ai/docs/plugins/) [![npm version](https://img.shields.io/npm/v/opencode-dev-framework.svg)](https://www.npmjs.com/package/opencode-dev-framework) [![CI](https://github.com/jwitmann/opencode-dev-framework/actions/workflows/ci.yml/badge.svg)](https://github.com/jwitmann/opencode-dev-framework/actions) [![License: MIT](https://img.shields.io/npm/l/opencode-dev-framework.svg)](https://github.com/jwitmann/opencode-dev-framework/blob/main/LICENSE)

AI agents can say they're done without proving it. This plugin replaces
assertion with evidence: guardrails, per-edit lint feedback (and formatting
on DSH, where the host provides none),
a completion gate that runs your real checks, and verified goals that require
a tool-result PASS on the final tree. Exit codes don't negotiate.

One shared enforcement core powers adapters for
[OpenCode](https://opencode.ai),
[DSH](https://www.deepseek.com/en/harness/)
(DeepSeek Harness, via Cordis), and [Pi](https://pi.dev)
(Pi coding agent, via the extension API), with
the same config, profiles, rules, and gates on all three.

Inspired by
[anticomputer/dev-framework](https://github.com/anticomputer/dev-framework),
which supports Copilot CLI, Claude Code, and Codex CLI; this is an independent
implementation.

## Core and the scanner companion

**Core** — everything above, no scanner involved: committed
config, `df baseline`, the foreign-dirty notice, the review artifact,
and your own gate commands (typecheck, tests, lint, plus any checker
you chain in — exit code is the contract). Install:
[`opencode-dev-framework` on npm](https://www.npmjs.com/package/opencode-dev-framework),
per host below.

**Core with the [scanner companion](https://github.com/jwitmann/opencode-dev-framework/blob/main/packages/odf-semgrep/README.md)** — stop failing your agent for findings it didn't introduce. Core plus scanner-finding attribution: the
gate blames each Semgrep finding, session-attributed findings block
(named in the block), foreign ones become a notice and never block.

| | Core | Core with companion |
|---|---|---|
| Install | [`opencode-dev-framework`](https://www.npmjs.com/package/opencode-dev-framework) | core **plus** [`opencode-dev-framework-semgrep`](https://github.com/jwitmann/opencode-dev-framework/blob/main/packages/odf-semgrep/README.md) (listed after core; not yet on npm) |
| Scanner | none required | Semgrep CLI, pinned like any dev dependency |
| Attribution (`gate.attribution`) | fails closed (registry ships empty) | `sarif` / `semgrep-json` / `eslint-json` resolve through the companion |

## Principles

These principles guide every mechanism in this plugin:

- **Verbatim evidence.** Work is judged as performed — original output or explicitly marked pointers, never silently rewritten. No output redaction, no revised reports, no laundered context.
- **Read-only reviewers.** The judging party cannot touch the work. Findings are reported visibly; rework happens in the open, and the gate re-verifies from scratch.
- **Reveal, don't sanitize.** Audit trails over hidden rewrites — what happened stays inspectable.
- **No bypass-required measures.** Nothing that fights legitimate use; if a control needs a workaround, it's the control that's wrong.
- **Bounded and loud.** Enforcement budgets are explicit and stand-down is announced, never a quiet pass.
- **Evidence over heuristics.** The gate reads tool exit codes and reviewer judgment — it never scans agent prose for forbidden phrases. A duty stated positively ("run the suite, write the review") has no wording to false-positive on.
- **One job.** This plugin enforces dev discipline: verification, review, guardrails. It runs your tools instead of replacing them, and leaves unrelated concerns (like secret handling) to dedicated plugins. Every control family bundled into one engine is a new family of false positives.

## What you can use it for

- **Stop agents declaring victory early.** The completion gate runs your
  real typecheck/tests/lint when the session goes idle and blocks
  finishing until they pass — no more "done" with a red tree.
  See [Enforcement](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/enforcement.md).
- **Make review actually happen.** A review duty with read-only reviewers,
  plus verified goals that need a tool-result PASS on the final tree.
  See [Verified goals](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/verified-goals.md).
- **Fence off the dangerous parts.** Protected paths and
  dangerous-command guardrails stop bad edits before they land.
  See [Enforcement](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/enforcement.md).
- **Adopt a legacy-red repo.** Accepted-failure baselines let today's
  failures pass by name while anything new blocks; narrow the list as
  you fix things.
  See [Accepted failures](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/enforcement.md#accepted-failures-failure-baseline).
- **Roll out to a team.** Profiles (`advisory` → `strict`), shared
  config, per-project state, one setup flow.
  See [Team setup](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/team-setup.md).

## Install

**On OpenCode:**

Requires OpenCode `v2.x` (live-verified on `v2.0.26` and `v2.2.0`). V1 agent frontmatter and the V1 plugin API are deprecated upstream and unsupported — agent names come from filenames.

```bash
opencode plugin add opencode-dev-framework
```

Or declare it in `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-dev-framework"]
}
```

Full OpenCode reference: [`docs/user/opencode.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/opencode.md).

**On DSH:**

Requires DSH `0.2.2-rc.3` or newer (live-verified on `0.2.2-rc.5`).

```bash
dsh plugin --profile <name> add opencode-dev-framework
df install-dsh --profile <name>  # preset seam + verification
```

Full DSH reference: [`docs/user/dsh.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/dsh.md).

**On Pi:**

Requires Pi `1.7.0` or newer (live-verified on `1.7.0`).

```bash
pi install opencode-dev-framework
```

Then run `pi` from the project directory. `/df-goal` registers when a
compatible third-party goal provider is loaded (verified with
`@timmyjl12/pi-goal`); see [verified goals](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/verified-goals.md#pi-status).

Full Pi reference: [`docs/user/pi.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/pi.md).

**With Semgrep findings:** add the
[`opencode-dev-framework-semgrep`](https://github.com/jwitmann/opencode-dev-framework/blob/main/packages/odf-semgrep/README.md)
companion plugin (listed after core; not yet on npm) and the gate blames each scanner
finding — session-attributed findings block, foreign ones notify.
[Recipe](https://github.com/jwitmann/opencode-dev-framework/blob/main/packages/odf-semgrep/docs/semgrep-recipe.md).

## Quickstart

Five minutes from zero to your first gated session.

In any project, run:

```text
/df-init
```

It scaffolds the templates, writes a detected config, trial-runs it, and
hands your session agent a brief — what was detected, what passed, Makefile
targets worth mapping to wrappers, at most 3 open questions. The agent
resolves what it can, asks only genuinely user-only questions, and ends with
a config + `hardening.md` draft for your review. Budget ~5 minutes,
review-only at the end; imperfections assumed, manual always possible.

Prefer a shell? Same thing non-interactively — for CI, dotfiles, and
scripted runs (add `--dsh` on DSH so the host-visible skill mirror is
scaffolded too):

```bash
npx opencode-dev-framework init [--dsh]
```

Conflicts need `--overwrite-existing` or `--skip-existing` — everything
else is under `npx opencode-dev-framework --help`.

On DSH, run `dsh` from the project root (or export `ODF_WORKDIR`), and
accept template drift via `/df-update` if the session reports any.

Then ask the agent for a small edit. You will see the plugin working: the
edit is checked against guardrails before it lands, your linter runs on the
edited file, and when the session goes idle the completion gate runs your
typecheck/tests. `/df-status` shows the live state at any time. Start with
`profile: advisory` if you want to observe before enforcing.

Sharing the setup with a team? See [`docs/user/team-setup.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/team-setup.md).

## Local development

From a checkout — the contributor loop. Build once, then wire the profile
directly at the built file (no registry needed):

```bash
npm run build
df install-dsh --profile <name> --dist /path/to/opencode-dev-framework/packages/odf-core/dist/adapters/dsh/index.js
```

Rebuild after every source change; rerun `df install-dsh` any time
(it is idempotent outside its managed block). Human validation and development
workflow: [`docs/dev/contributing.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/dev/contributing.md). AI coding
agents also follow [`AGENTS.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/AGENTS.md).

## Harness differences

Same core, same config, same profiles — different wiring where the hosts
differ. No harness is the "real" one; each is stronger somewhere:

| Area | OpenCode | DSH | Pi |
| ---- | -------- | --- | --- |
| Completion gate | Synthetic continuation at the idle boundary (re-prompt round-trip) | **Blocks termination pre-terminal; failure work continues in the same turn** | **Bounded settlement continuation** (`agent_before_settle` + one `custom_message` entry, exactly one more provider request) |
| Per-edit lint | Logged against the landed edit | **Fails the tool call (`block`) — agent retries same turn** | Appended to the result as model-facing feedback (`isError` in standard/strict) |
| Guard `warn` | Logged (advisory never blocks) | Logged, or **prompts the human as `ask`** when the `approval` seam is injected | Logged (advisory never blocks) |
| Redirect targets (`a > file`) | Not guard-checked | **Guard-checked** (wider than OpenCode) | **Guard-checked** (same core seam as DSH) |
| denial identity | Reason text | Reason text + structured `{name, code}` | Reason text |
| Skills | `.opencode/skills` (native) | `.dsh/skills` (installed by `df-init`, kept current by `df-update`) | `.opencode/skills` via the package manifest (declare + enable in `pi config`) |
| Reviewer agents | `.opencode/agents` specialists run as subagents (least-privilege `permissions` frontmatter: no edits, no shell except test-grounder) | **Adapter-dispatched DSH children on review-blocks** (one per kind; read-only preset where the registry exists; findings fold into the steer; customize via `.dev-framework/agents/`); inline steer when the seam is absent | **Adapter-dispatched `pi` subprocesses on review-blocks** (one per kind; read-only `--tools` allowlist; findings fold into the continuation; customize via `.dev-framework/agents/`); inline review when unavailable |
| Goals | `/df-goal` wraps native `/goal` | `df-goal` creates the host goal with the same verification contract | `/df-goal` registers when a compatible provider is loaded (verified `@timmyjl12/pi-goal`, checks-only); see [verified goals](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/verified-goals.md#pi-status) |
| Install | One command (`opencode plugin add`) | `dsh plugin add` + `df install-dsh` (bundle auto-wires the base entry) | One command (`pi install`, manifest-declared entry) |
| Review UI | Instant TUI modals, never feed the LLM | Host commands returning text | Host commands returning text |

Bold marks where DSH currently enforces harder — the host exposes
pre-terminal hooks, tool-call blocking, and human approval, so the
same verdict bites earlier and louder there. OpenCode keeps the edge
in install simplicity and instant review UI; Pi matches DSH's install
simplicity (one manifest-declared command) with OpenCode-style
post-edit feedback and its own settlement-continuation gate. All three
run the identical gate contract (typecheck, tests, acceptance, review artifact,
`max_blocks` budgeting).

Identical on all three: pre-execute deny hardness, pre-flight ordering and
semantics, block budgeting, `protect_off` scope, and the same command and
agent-tool contracts. Details:
[`docs/user/opencode.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/opencode.md) (OpenCode),
[`docs/user/dsh.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/dsh.md) (DSH),
[`docs/user/pi.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/pi.md) (Pi).

## What it does

- **Constitution injection.** Adds a project quality bar to the system prompt
  at session start (bundled default, overridable per project).
- **Guardrails.** Blocks or warns on protected paths (`.env`, vendored
  code, your own globs) and dangerous shell commands (`git push`, `rm -rf`).
  Secrets are blocked at the write, never scrubbed from sight —
  [secret handling](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/enforcement.md#secrets) recommends gitleaks
  at the commit boundary.
- **Per-edit lint.** Runs your linter on each edited file. On OpenCode
  the result is logged against the landed edit; on DSH a finding fails
  the tool call so the agent retries clean in the same turn.
- **Completion gate.** At the would-go-idle boundary, runs typecheck, tests,
  acceptance checks, and (in `strict`, lint on changed files) — plus a required
  substantive peer-review artifact in `standard`/`strict` (length floors, no
  template checkboxes, written after the latest session edit). On OpenCode, failures steer the session back via a
  synthetic continuation, bounded by `gate.max_blocks` (fewer when
  the failure repeats with no new edits — the gate stands down early on
  zero progress). On DSH the same verdict runs pre-terminal in the same
  turn — no re-prompt round-trip. Scratch and generated files can skip
  evaluation via `gate.ignore` or `/df-ignore`.
- **Blocked-output findings.** Every non-pass summary ends with a
  `Findings` trailer — one row per blocking reason, capped with an
  overflow pointer, plus a `Rerun:` line for the single-failure case.
- **Accepted failures (optional).** Legacy-red repos adopt via
  `df baseline --write`: accepted (check × file) pairs pass with a
  naming note while anything new still blocks.
- **Verified goals (`/df-goal`).** Wraps a task in native `/goal` with a
  verification contract the reviewer weighs as evidence.
- **Pre-flight gate (optional).** Denies edits until the agent records
  required upfront research.
- **Custom tools + CLI.** `dev_framework_*` tools for in-agent use;
  `df init [--dsh] / profile / status / version / install-dsh --profile <name> / baseline [--write|--prune]`
  from the shell (children may not invoke gate tools — deny + redirect).

## Minimal configuration

Create `.dev-framework.yml` in your project root (the legacy
`.opencode-dev-framework.yml` name is still read when no neutral-named
file exists):

```yaml
profile: standard

commands:
  typecheck: "npm run typecheck"
  test: "npm test"
```

Full reference (all keys, acceptance checks, pre-flight, rule overrides):
[`docs/user/configuration.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/configuration.md). Copy-paste
starters: [`examples/go-service/`](https://github.com/jwitmann/opencode-dev-framework/blob/main/examples/go-service/).

## How it fits together

Every session runs the same loop — constitution, guardrails, lint, gate —
whether or not it starts under `/df-goal`. A goal just wraps that loop in
native verification. The diagram below shows the blocking OpenCode path
(`standard`/`strict`, idle synthetic continuation); on DSH the same verdict
bites earlier — the pre-terminal completion block, same-turn lint `block`s, and
dispatched reviewers above all run inside the turn instead of round-tripping
through it:

![Enforcement flow: implement, guardrails, lint, gate, wrapped by verified goals](https://raw.githubusercontent.com/jwitmann/opencode-dev-framework/HEAD/docs/assets/flow.svg)

Flow source lives in [`docs/user/opencode.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/opencode.md#flow)
as mermaid; `docs/assets/flow.svg` is rendered from it
(`npx @mermaid-js/mermaid-cli -i <mermaid> -o docs/assets/flow.svg`) and
embedded above by absolute URL so it renders on npm too — update both together.

Watch the loop on real runs: [worked sessions](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/sessions/) —
fixtures and dogfood, trimmed to the plugin-relevant lines.

## Profiles

| Profile    | Guardrails | Gate failures | Lint on edit | Pre-flight | Review required | Notes |
| ---------- | ---------- | ------------- | ------------ | ---------- | --------------- | ----- |
| `off`      | disabled   | not reported  | no           | no         | no              | Plugin registers no hooks at all. |
| `advisory` | warn       | warn          | yes          | warn only  | warned, not blocked | Nothing blocks; everything is logged. |
| `standard` | deny       | error         | yes          | deny edits | blocks completion | The default when a config file exists. |
| `strict`   | deny       | error         | yes          | deny edits | blocks completion | Also lints changed files in the gate. |

Shared enforcement semantics: [`docs/user/enforcement.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/enforcement.md).
Host mechanics: [`OpenCode`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/opencode.md#contracts) ·
[`DSH`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/dsh.md#contracts) · [`Pi`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/pi.md#contracts).

## Commands

| Command | What it does |
| ------- | -------------- |
| `/df-status` | Instant modal: profile, guardrails, gate, configured commands. |
| `/df-runtime` | Instant modal: plugin version + live hook/gate runtime state. |
| `/df-help` | Instant modal: lists the dev-framework commands. |
| `/df-profile` | Instant modal picker (or `/df-profile <name>`): switches profile now, written to config. |
| `/df-verify` | Runs the verification suite manually; pass/fail summary in a modal. |
| `/df-ignore` | Server-side command: marks scratch files so the gate skips them — globs ignored for this session (`-s` stores to `gate.ignore`, `-l` lists, `-r` removes). See the [scratch pitfall](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/troubleshooting.md). |
| `/df-init` | Server-side command: scaffolds templates, writes the detected config, trial-runs it, hands the brief to the agent. |
| `/df-update` | Server-side command: backs up overwritten files to `.dev-framework/backup/`, applies all template drift at once (respects `update.exclude`), and reports. Drift is also mentioned once at session startup. |
| `/df-goal <objective>` | Server-side command: starts a **verified** native goal (requires native `/goal`, a blocking profile, and at least one real check). |

The TUI commands open instantly and never feed the LLM; `/df-init`,
`/df-update`, and `/df-goal` are server-side and drive the session. Same
nine names on DSH, where they run as host commands returning text instead
of modals. Full reference:
[`docs/user/commands.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/commands.md).

## Limitations (short version)

### All harnesses

- Completion enforcement is bounded by `gate.max_blocks` (and stands down
  earlier after repeated failures with no new edits). Stand-down is loud,
  and you can always close the session; this is not an unlimited trap.
- **Pre-flight and guardrail denials are pre-edit hard blocks**, distinct
  from the bounded completion mechanisms below.
- Aborted automatic gate evaluations are **cancelled, not PASS or FAIL**: they
  do not advance block/no-progress accounting, clear validated tracker state,
  populate the pass cache, or emit a continuation. A later live evaluation
  revalidates the tree.
- A cached pass never survives a restart — after a restart the gate
  always re-verifies the final tree from scratch.
- Session ignore patterns (`/df-ignore` without `-s`) also live in server
  memory — a restart clears them. Store what must survive with `-s`.
- Formatting and linting use your project tooling — the framework never
  reimplements them. On OpenCode the host runs the formatter; on DSH the
  adapter runs your configured formatter command before linting. Want
  formatting on OpenCode? Configure the host `formatter` in
  `opencode.json` ([docs](https://opencode.ai/docs/formatters/)) — the
  plugin defers to it and never runs its own.

### OpenCode

- A failed completion gate admits a synthetic continuation at the idle
  boundary. A genuine pre-stop veto was proposed upstream
  ([`anomalyco/opencode#54487`](https://github.com/anomalyco/opencode/pull/54487),
  closed unmerged) — restoration is tracked in `docs/plans/08-notes.md`
  if the hook ever lands.
- Guardrails add to OpenCode permissions; they never replace them.
  Formatting is OpenCode core's job, not the plugin's.

### DSH

- In `standard`/`strict`, a failed completion gate blocks termination
  pre-terminal and enqueues required same-turn work until pass or stand-down.
- After a restart, all prior gate state is unknown (block budget
  included) — the gate re-verifies from scratch. `df-status` reports
  continuity per session (`clean`, `resumed after interruption`, or
  `unknown`).
- Human approval prompts, reviewer dispatch, and the read-only reviewer
  preset depend on services provided by the DSH profile. Missing optional
  services disable only their enhancement; `df-status` reports the seams.
  `df install-dsh` handles the profile-dependent preset wiring.

### Pi

- In `standard`/`strict`, a failed completion gate appends one entry and
  requests exactly one more provider request at `agent_before_settle`,
  until pass or stand-down.
- After a restart, all prior gate state is unknown (block budget
  included) — the gate re-verifies from scratch. State is memory-only
  by design; `df-status` reports the live settlement state.
- Reviewer dispatch spawns isolated `pi` subprocesses with a read-only
  tool allowlist; when unavailable (no model, spawn failure, timeout),
  review stays inline. `/df-goal` registers when a compatible
  third-party goal provider is loaded (verified with
  `@timmyjl12/pi-goal`); see [verified goals](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/verified-goals.md#pi-status).

Full story: [`docs/user/opencode.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/opencode.md)
(OpenCode), [`docs/user/dsh.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/dsh.md) (DSH),
[`docs/user/pi.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/pi.md) (Pi).

## Troubleshooting

Upgrade, disable, or remove: [`docs/user/lifecycle.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/lifecycle.md).
Shared gate and review diagnostics: [`docs/user/troubleshooting.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/troubleshooting.md).
Host-specific failures: [`OpenCode`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/opencode.md#troubleshooting) ·
[`DSH`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/dsh.md#troubleshooting) · [`Pi`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/pi.md#troubleshooting).

## Contributing

Human development workflow: [`docs/dev/contributing.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/dev/contributing.md).
AI coding agents also follow [`AGENTS.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/AGENTS.md).

## Disclaimer

This plugin changes how an AI agent behaves in your repository. Review the
constitution, protected paths, and gate commands before enabling the
`standard` or `strict` profiles, and start with `advisory` if you want to
observe behavior without enforcement.

## License

MIT
