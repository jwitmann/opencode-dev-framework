# opencode-dev-framework

[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/jwitmann/opencode-dev-framework) [![OpenCode V2](https://img.shields.io/badge/OpenCode-V2-111827)](https://opencode.ai/docs/plugins/) [![npm version](https://img.shields.io/npm/v/opencode-dev-framework.svg)](https://www.npmjs.com/package/opencode-dev-framework) [![CI](https://github.com/jwitmann/opencode-dev-framework/actions/workflows/ci.yml/badge.svg)](https://github.com/jwitmann/opencode-dev-framework/actions) [![License: MIT](https://img.shields.io/npm/l/opencode-dev-framework.svg)](https://github.com/jwitmann/opencode-dev-framework/blob/main/LICENSE)

Your agent says it's done. **Is it?**

This plugin replaces assertion with evidence: guardrails, per-edit lint
feedback, a completion gate that runs your real checks, and verified
goals that require a tool-result PASS on the final tree. Exit codes
don't negotiate.

One shared enforcement core powers adapters for
[OpenCode](https://opencode.ai),
[DSH](https://www.deepseek.com/en/harness/)
(DeepSeek Harness, via Cordis), and [Pi](https://pi.dev)
(Pi coding agent, via the extension API), with
the same config, profiles, rules, and gates on all three.

Inspired by
[anticomputer/dev-framework](https://github.com/anticomputer/dev-framework),
which supports Copilot CLI, Claude Code, and Codex CLI; this is an
independent implementation.

## Core — and, if you scan, the companion

| Version | What | Install |
|---|---|---|
| **Core** | no scanner involved: guardrails, per-edit lint, the completion gate over your real checks, committed config, `df baseline`, the foreign-dirty notice, the review artifact, and your own gate commands (typecheck, tests, lint, plus any checker you chain in — exit code is the contract) | [`opencode-dev-framework` on npm](https://www.npmjs.com/package/opencode-dev-framework), per host below |
| **[Attribution companion](https://github.com/jwitmann/opencode-dev-framework/blob/main/packages/odf-attribution/README.md)** | only fail your agent for its own mess: `sarif` / `semgrep-json` / `eslint-json` / `tsc` resolve through the [companion](https://github.com/jwitmann/opencode-dev-framework/blob/main/packages/odf-attribution/README.md) (listed before core) — session-attributed findings block (named in the block), foreign ones become a notice and never block. Without it, `gate.attribution` formats fail closed; it needs the scanner CLI pinned like any dev dependency. | core **plus** [`opencode-dev-framework-attribution`](https://github.com/jwitmann/opencode-dev-framework/blob/main/packages/odf-attribution/README.md) (listed before core) |

## Principles

These principles guide every mechanism in this plugin:

- **Verbatim evidence.** Work is judged as performed — original output or explicitly marked pointers, never silently rewritten. No output redaction, no revised reports, no laundered context.
- **Read-only reviewers.** The judging party cannot touch the work. Findings are reported visibly; rework happens in the open, and the gate re-verifies from scratch.
- **Reveal, don't sanitize.** Audit trails over hidden rewrites — what happened stays inspectable.
- **No bypass-required measures.** Nothing that fights legitimate use; if a control needs a workaround, it's the control that's wrong.
- **Bounded and loud.** Enforcement budgets are explicit and stand-down is announced, never a quiet pass.
- **Evidence over heuristics.** The gate reads tool exit codes and reviewer judgment — it never scans agent prose for forbidden phrases. A duty stated positively ("run the suite, write the review") has no wording to false-positive on.
- **One job.** This plugin enforces dev discipline: verification, review, guardrails. It runs your tools instead of replacing them, and leaves unrelated concerns (like secret handling) to dedicated plugins. Every control family bundled into one engine is a new family of false positives.

## How it runs

Every session runs the same loop — constitution, guardrails, lint, gate —
whether or not it starts under `/df-goal`. A goal just wraps that loop in
native verification. The diagram below shows the blocking OpenCode path
(`standard`/`strict`, idle synthetic continuation); on DSH the same verdict
bites earlier — the pre-terminal completion block, same-turn lint `block`s, and
dispatched reviewers above all run inside the turn instead of round-tripping
through it:

![Enforcement flow: implement, guardrails, lint, gate, wrapped by verified goals](https://raw.githubusercontent.com/jwitmann/opencode-dev-framework/HEAD/docs/assets/flow.svg)

Flow source lives in [`docs/user/opencode.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/opencode.md#flow)
as mermaid. Watch the loop on real runs: [worked sessions](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/sessions/README.md) —
fixtures and dogfooding, trimmed to the plugin-relevant lines.

## Install

**On OpenCode:**

Requires OpenCode `v2.x` (live-verified on `v2.0.26`, `v2.2.0`, `v2.5.1`, and `v2.7.0`). V1 agent frontmatter and the V1 plugin API are deprecated upstream and unsupported — agent names come from filenames.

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

Requires DSH `0.2.2-rc.3` or newer (live-verified on `0.2.2-rc.5` and `0.3.0-rc.2`).

```bash
dsh plugin --profile <name> add opencode-dev-framework
df install-dsh --profile <name>  # preset seam + verification
```

Full DSH reference: [`docs/user/dsh.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/dsh.md).

**On Pi:**

Requires Pi `1.7.0` or newer (live-verified on `1.7.0` and `1.9.0`).

```bash
pi install opencode-dev-framework
```

Then run `pi` from the project directory. `/df-goal` registers when a
compatible third-party goal provider is loaded (verified with
`@timmyjl12/pi-goal`); see [verified goals](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/verified-goals.md#pi-status).

Full Pi reference: [`docs/user/pi.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/pi.md).

**With Semgrep findings:** add the
[`opencode-dev-framework-attribution`](https://github.com/jwitmann/opencode-dev-framework/blob/main/packages/odf-attribution/README.md)
companion plugin **before** core in the plugin list and the gate blames each scanner
finding — session-attributed findings block, foreign ones notify.
[Recipe](https://github.com/jwitmann/opencode-dev-framework/blob/main/packages/odf-attribution/docs/producer-recipe.md).

## Five minutes to a gated session

In any project, run [`/df-init`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/commands.md): it scaffolds the templates, writes a
detected config (examples: [Go](https://github.com/jwitmann/opencode-dev-framework/blob/main/examples/go-service/README.md), [Node](https://github.com/jwitmann/opencode-dev-framework/blob/main/examples/node-service/README.md), [Python](https://github.com/jwitmann/opencode-dev-framework/blob/main/examples/python-service/README.md)), trial-runs it, and hands your agent a brief — at most
3 open questions, review-only at the end, including a [`hardening.md` draft](https://github.com/jwitmann/opencode-dev-framework/blob/main/examples/hardening/README.md) for your review. Prefer a shell?
`npx opencode-dev-framework init` does the same non-interactively.

Then ask for a small edit and [watch it work](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/sessions/first-gated-session.md): guardrails check the edit,
your linter runs on the file, the gate runs your checks at idle.
`/df-status` shows the live state at any time.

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
| `/df-init-semgrep` | Server-side command (companion): wires a Semgrep findings producer (preconditions, trial-run, attribution block). |
| `/df-init-tsc` | Server-side command (companion): wires a tsc findings producer (preconditions, trial-run, attribution block). |
| `/df-init-eslint` | Server-side command (companion): wires an ESLint findings producer (preconditions, trial-run, attribution block). |
| `/df-init-manual` | Server-side command (companion): wires a manually declared attribution entry (`--check`/`--producer`/`--format`/`--scope`, trial-run, attribution block); nothing is detected. |
| `/df-update` | Server-side command: backs up overwritten files to `.dev-framework/backup/`, applies all template drift at once (respects `update.exclude`), and reports. Drift is also mentioned once at session startup. |
| `/df-goal <objective>` | Server-side command: starts a **verified** native goal (requires native `/goal`, a blocking profile, and at least one real check). |

The TUI commands open instantly and never feed the LLM; `/df-init`,
`/df-init-semgrep`, `/df-init-tsc`, `/df-init-eslint`, `/df-init-manual`, `/df-update`, and `/df-goal` are server-side and drive
the session. Same thirteen names on DSH, where they run as host commands
returning text instead of modals. Full reference:
[`docs/user/commands.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/commands.md).

## Limitations (short version)

Completion enforcement is bounded by `gate.max_blocks` — and stands down
earlier after repeated failures with no new edits. Stand-down is loud,
and you can always close the session; this is not an unlimited trap.
**Pre-flight and guardrail denials are pre-edit hard blocks**, distinct
from the bounded completion mechanisms below. The per-harness details
(synthetic continuation, pre-terminal blocks, settlement requests) live
with the host mechanics.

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
