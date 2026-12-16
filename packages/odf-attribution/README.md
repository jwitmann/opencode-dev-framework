# opencode-dev-framework-attribution

[![npm version](https://img.shields.io/npm/v/opencode-dev-framework-attribution.svg)](https://www.npmjs.com/package/opencode-dev-framework-attribution) [![License: MIT](https://img.shields.io/npm/l/opencode-dev-framework-attribution.svg)](https://github.com/jwitmann/opencode-dev-framework/blob/main/LICENSE)

**Stop failing your agent for findings it didn't introduce.**

When the gate blocks on someone else's commit, this companion tells
the agent which findings are its own and which are foreign — down to
the line and column:

```text
- no-eval at app.py:5:12-19 — eval() is banned here — "return eval(x)" [blaming commit def456 (author-time 500)]
- no-eval at legacy.py:40-48 — eval() is banned here [blaming commit abc123 (author-time 100)]
```

Session-attributed findings block (named in the block);
foreign ones become a notice and never block. Install it when a
baseline scanner (Semgrep, ESLint, any SARIF producer) should stop
punishing the agent for the team's old findings.

Requires `opencode-dev-framework` (`^1.24.0`), installed automatically.
The core registry ships empty — without this companion (or another
translator), every `format` value fails closed.

## How attribution decides

![Attribution flow: producer runs on check failure, translator resolves format, blame vs session start decides block or notice](https://raw.githubusercontent.com/jwitmann/opencode-dev-framework/HEAD/packages/odf-attribution/docs/assets/attribution.svg)

The producer runs only on the check step's failure and its exit code
is ignored; unparseable output falls back to the gate's merits,
unregistered formats fail closed, and blame against session start is
the only thing that separates a block from a notice. Full rules:
[contract](#contract); flow source:
[recipe](https://github.com/jwitmann/opencode-dev-framework/blob/main/packages/odf-attribution/docs/producer-recipe.md#attribution-session-blocks-foreign-notifies-team-layer).

## Install

Requires **both** plugins, companion listed **before** core
(convention — since plan 53 load order is no longer load-bearing).
The companion registers its translators, flows, and evaluator into
core's registries as a side effect of loading; the gate reads the
translator registry at evaluation time and the `df-init-*` commands
resolve their flow at invoke time, so either load order works. A gate
attribution step running without the companion fails closed with
"unknown findings format". Core-alone trees register the same
`df-init-*` commands, but invoking one yields the miss refusal ("no
init flow is registered … Nothing written") and help omits them.

**On DSH:**

Requires DSH `0.2.2-rc.3` or newer (companion layer live-verified on `0.2.2-rc.5`, 2026-12-11, and `0.3.0-rc.2`, 2026-12-15).

```bash
dsh plugin --profile <name> add opencode-dev-framework-attribution
dsh plugin --profile <name> add opencode-dev-framework
```

The package declares a `dsh.bundle` layer, so no hand-written patch
is needed — the `odf-attribution` layer mounts after core's `odf-gates`
and injects no seams (registration-only: translators register at
import). A layer entry pointing at the OpenCode plugin object instead
fails at import (`failed to import`); the bundle entry is the
supported path. Companion-first is convention (load order is no
longer load-bearing since plan 53).

Full DSH reference: [core DSH](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/dsh.md).

**On Pi:**

Requires Pi `1.7.0` or newer (companion factory live-verified on `1.9.0`, 2026-12-11).

```bash
pi install opencode-dev-framework-attribution
pi install opencode-dev-framework
```

Then run `pi` from the project directory (the adapter resolves the
project from `ctx.cwd`). Companion-first is convention (load order
is no longer load-bearing since plan 53). The package
declares the `pi.extensions` entry (`dist/adapters/pi.js`, a factory
Pi loads with its API — registration itself needs nothing from it).
Loading the OpenCode plugin object as an extension instead fails
(`does not export a valid factory function`); the declared entry is
the supported path.

Full Pi reference: [core Pi](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/pi.md).

**On OpenCode:**

Requires OpenCode `v2.x` (companion co-loading live-verified on `v2.5.1`, 2026-12-11). Via the v2 plugin manager (companion first,
then core):

```bash
opencode plugin add opencode-dev-framework-attribution
opencode plugin add opencode-dev-framework
```

Or pin both explicitly — array order is the contract:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-dev-framework-attribution", "opencode-dev-framework"]
}
```

From a checkout, the `packages/odf-core` and
`packages/odf-attribution` directories work as entries (this is the
spike-proven form).

Coverage: all three hosts load-proofed in-tree (OpenCode
co-load, DSH bundle layer, Pi factory). An unloaded companion fails closed:
`gate.attribution` with a companion format blocks on the gate's
original merits ("unknown findings format") instead of silently
passing.

Verified against: OpenCode `v2.5.1` (both plugins co-load at real
boot plus end-to-end attribution through the real harness,
2026-12-11 spike), DSH `0.2.2-rc.5` (bundle layer mounts clean,
`inject: []` accepted, probe answered, 2026-12-11) and `0.3.0-rc.2`
(2026-12-15), Pi `1.9.0`
(factory loads clean, probe answered, 2026-12-11 — mounting the
OpenCode object instead fails with `does not export a valid factory
function`), and semgrep 1.189.0.

In CI the gate commands below run anywhere — no host plugin needed.

## Bootstrap

One shape, three producers: run `/df-init-<producer>` in the project
(or `df init-<producer> [dir]` from a shell). The commands register
unconditionally — on core-alone trees invoking one yields the miss
refusal ("no init flow is registered … Nothing written") and help
omits them. Each command checks
preconditions first (companion translator registered, producer
runnable — writing nothing unless they pass), trial-runs the exact
producer string through the real translator, and merges the
attribution block — active on pass (including a clean tree: zero
findings pass the trial), inert (`findings: false` with the reason as
a comment) on failure. Safe to re-run: an already-wired project
reports status instead of an unrequested rewrite.
`--refresh` (or `df init-<producer> --refresh [dir]` from a shell)
re-detects and rewrites the check/producer lines in place — findings
and comments untouched; a failed trial leaves the existing block
intact.

### `/df-init-semgrep`

Detects local rules (`.semgrep/`, `.semgrep.yaml`, `.semgrep.yml`,
`semgrep.yaml`, `semgrep.yml`, first hit wins, else registry-only
`--config auto`). A starter example rule is scaffolded only when the
project has no local rules and the trial passed. No `--baseline-commit`
is wired — blame reports pre-session findings as notices, and
Semgrep's baseline rewrites the worktree on a clean repo and skips
unstaged edits; refresh removes a stale baseline and re-detects local
rules.
Live-proven 2026-12-11 (semgrep 1.189.0): clean-tree trial passed
with 0 findings through the real `sarif` translator — worked end to
end in the [quiet-gate session](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/sessions/semgrep-quiet-gate.md),
and the same flow triaged 281 findings to zero before tagging in the
[loaded-triage session](https://github.com/jwitmann/opencode-dev-framework/blob/main/docs/user/sessions/semgrep-loaded-triage.md).

### `/df-init-tsc`

Checks a registered `tsc` translator, a present `tsconfig.json`, and
`tsc` runnable (global, else project-local via `npx --no-install`),
trial-runs `tsc --noEmit --pretty false -p tsconfig.json` through the
real translator, and writes the attribution block — active on pass,
inert on failure. The `-p` pinning is load-bearing: trial and gate
run the same tsconfig project. With more than one tsconfig project
(per-package typechecks in a monorepo), each project gets its own
entry scoped to its directory and `gate.attribution` becomes a list.
When the project already runs tsc as a plain `commands.typecheck`
step, the command asks an open question: move it under
`gate.attribution` and drop it from `commands` so blame — not the
plain step — owns the verdict.

### `/df-init-eslint`

Checks for an ESLint config (flat `eslint.config.*` preferred, legacy
eslintrc or a `package.json` `eslintConfig` key accepted) and `eslint`
runnable (global, else project-local via `npx --no-install`),
trial-runs `eslint --format json .` through the real translator. The
check fails on any finding (`--max-warnings 0`) while the producer
emits the JSON the translator parses. When the project already runs
eslint as a plain `commands.lint` step, the command asks an open
question: move it under `gate.attribution` so blame owns the
verdict.

### `/df-init-manual`

Wires an entry you declare — nothing is detected:
`/df-init-manual --check "<command>" --producer "<command>" --format <key> [--scope <dir>]`
(or `df init-manual` from a shell). It refuses an unregistered
format, a malformed scope, or `{files}` in check/producer before the
trial; trial-runs the exact producer string through the real
translator, and writes the block active on pass, inert on failure.
This is the wiring path for producer shapes without a discovery
rule — Makefile-carried duties above all: declare the check there
and point the producer at whatever emits findings in a registered
format. `--refresh` re-declares and re-syncs only the declared
entry; every other wired entry is preserved untouched.

## Configuration

Attribution runs only when you add the `gate.attribution` block to
`.dev-framework.yml`:

```yaml
gate:
  attribution:
    findings: true
    check: "semgrep scan --error --config auto"
    producer: "semgrep scan --sarif --quiet --config auto"
    format: sarif # companion-provided (see the table below)
```

Leave `--baseline-commit` off: blame already turns pre-session findings
into notices, and Semgrep's baseline rewrites the worktree on a clean
repo and skips unstaged edits (see the [producer
recipe](https://github.com/jwitmann/opencode-dev-framework/blob/main/packages/odf-attribution/docs/producer-recipe.md#legacy-findings-blame-not---baseline-commit)).

Multi-project trees use a list — one entry per producer scope,
each optionally `name`d and `scope`d (`/df-init-tsc` writes this
form for several tsconfig projects; `/df-init-manual --scope`
declares one entry at a time). Scopes nest innermost-wins per
format; a scoped block owning no changed file is skipped and
marked out-of-scope in gate output, never a silent pass, and
changed files matching no armed scope block fail-closed by name.

## Formats

**Nothing is redacted implicitly.** Every default key carries the
producer's message, snippet and rule URL verbatim into gate output.
The `*-sanitized` siblings are an explicit per-entry choice, never a
mode the plugin switches to on its own.

| Producer flag | `format` | Carries |
| --- | --- | --- |
| `semgrep scan --sarif` | `sarif` | `region` span, columns, `snippet` text (reference interchange); rule `helpUri` → `ruleUrl` |
| `semgrep scan --sarif` | `sarif-sanitized` *(opt-in)* | Same span/columns as `sarif`; no snippet, no rule URL, synthesized pointer message |
| `semgrep scan --json` | `semgrep-json` | `start`/`end` line and `col`, `extra.lines` snippet; first `extra.metadata.references` entry → `ruleUrl` |
| `semgrep scan --json` | `semgrep-json-sanitized` *(opt-in)* | Same span/columns as `semgrep-json`; no `extra.lines` snippet, no rule URL, pointer message |
| `eslint --format json` | `eslint-json` | `line`/`column`/`endLine`/`endColumn` |
| `tsc --pretty false --noEmit` | `tsc` | `path(line,col)`, `TS` code, message (no snippet) |

The producer flag must match the translator. `format` is this
package's registration contract — the closed set of values above.
Core accepts an open string; an unregistered value fails closed.
The `*-sanitized` variants (plan 50) are opt-in per entry: they map
identically but drop snippet/message evidence and rule URLs,
synthesizing a pointer message instead. That bounds rendered surfaces
(findings rows, notices, transcripts) only — raw producer stdout
still transits the host process in memory during evaluation.

What sanitization withholds is producer *evidence*, never producer
*identity*: `path`, lines, columns, and `ruleId` ride verbatim in both
variants, because the `[redacted: see …]` pointer is only useful if the
agent can open it. A producer that folds secrets into its identifiers
or paths is outside that promise — sanitized rows are built from the
fields the producer declares as identity.

## Row grammar

One finding per line, greppable by the `path:startLine` prefix:

```text
path:startLine[:startColumn][-endLine[:endColumn]] — message[ — "snippet"][ — url] [blame]
```

- Lines and columns start at 1; the end is **inclusive**. A
  line-only finding has no columns (`legacy.py:40-48`).
- The suffix appears only when span data is present — a span-less
  finding renders exactly as before. A `*-sanitized` entry never
  renders a snippet or URL: its message is the pointer only.
- Columns, snippets, and rule URLs are render-only: blame and
  notice-dedup are line-granular, and a multi-line region cites
  its start line's commit.
- Only `sarif` (`helpUri`) and `semgrep-json`
  (`extra.metadata.references`) carry rule links. `semgrep --sarif`
  embeds references in the rule's `help` markdown rather than
  `helpUri`, so its findings render without a link — `--json`
  carries them. `eslint-json` and `tsc` carry no linkable field
  (ESLint core-rule doc URLs are constructible but 404 for plugin
  rules, so the translators never construct links).

## Contract

- The producer runs only on the check step's failure. Its exit
  code is ignored — 0 and 1 both carry findings. Spawn failure,
  timeout, unparseable output, or zero findings all block on the
  gate's original merits (nothing attributable); the init trial is
  the exception — valid-but-empty output passes it and wires the
  block active. With no evaluator registered (companion absent or
  unloaded) there is no analysis to fold, so a wired block also
  falls through to the gate's original merits — the producer never
  runs.
- The producer must be ONE shell-less command (no chaining —
  use a wrapper script when chaining is unavoidable), and
  `{files}` is rejected in both halves (scanners scope
  themselves; per-file substitution would silently narrow the scan).
- A finding whose lines blame to before the session start is
  foreign (notice); at or after is session (block). Raced files,
  missing session start, non-git repos, and blame failures all
  block.

Full recipes — scan wire-up, `--error` load-bearing, baseline
gate, ESLint and tsc attribution: [`docs/producer-recipe.md`](https://github.com/jwitmann/opencode-dev-framework/blob/main/packages/odf-attribution/docs/producer-recipe.md).

## Develop

From the repo root: `npm run check`, `npm run test`, `npm run build`
(all workspace-scoped; the companion suite resolves the built core
`dist` through the workspace symlink).

## License

MIT
