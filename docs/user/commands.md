# Commands

The [nine commands](../README.md#commands) expose the same behavioral
contracts on OpenCode, DSH, and Pi. This page gives each family's full
contract; host-specific invocation and rendering live in the
[OpenCode](opencode.md), [DSH](dsh.md), and [Pi](pi.md) manuals.
Those details, along with registration and host-only setup behavior, live in the
[OpenCode](opencode.md), [DSH](dsh.md), and [Pi](pi.md) manuals.

## Status and control

- `df-status` — current profile, guardrails, completion gate, configured
  commands, and adapter runtime state.
- `df-runtime` — plugin version, live hook/gate runtime state, dispatch history,
  and template drift. It reads the reported runtime snapshot rather than
  guessing before the first session. Latest-requested continuation state wins
  even when an older scan finishes after a newer one.
- `df-help` — available dev-framework commands.
- `df-profile <off|advisory|standard|strict>` — switch the active profile
  immediately and write it to the project config. Invalid names are rejected.
- `df-verify` — run the full completion gate on demand and report PASS/FAIL.
  Always executes the checks live (never replays a cached pass); when run
  inside a live session state, its clean pass can be reused by the immediately
  following automatic idle gate while file contents, gate config, and review
  state stay unchanged (plan 55).
  This is side-effect-free with respect to retry state: it never admits a
  continuation or changes the block count. A stopped run reports FAIL
  (cancelled) instead of running detached; where the host exposes no
  cancellation signal, the run stays detached.

The corresponding `dev_framework_verify` agent tool is the explicit final-tree
check used by agents and verified goals. Invoke it without parallel file-writing
tool calls in the same batch: concurrent edits during its run fail its
tree-stability check (see
[Gate reports "working tree changed" during checks](troubleshooting.md#gate-reports-working-tree-changed-during-checks)).

`df baseline` manages the accepted-failures baseline for legacy-red
adoption (see [Accepted failures](enforcement.md#accepted-failures-failure-baseline)).
Bare `df baseline` prints the recorded (check × file) pairs; only
`df baseline --write` writes them — re-record after fixing entries to
narrow the acceptance — and `df baseline --prune` removes entries that no
longer fail. v1 accepts `lint` pairs only; any other check name fails
closed at config load. The file (`.dev-framework/baseline.json`) is
reviewed like code, including the `reason` on each entry. Same operation
from the harness: `/df-baseline` prints, `/df-baseline --write` and
`/df-baseline --prune` act.

`df doctor [dir]` answers "is the installed build actually loadable?" from
outside the session: it imports the built entry the way the host does,
compares `dist/` against `src/` (a checkout-only check), reports the target
project's runtime snapshot, and scans the host log for plugin-load failures
naming this package. It exits 1 when the build cannot import or the last
load failed, and 0 otherwise. `--log <file>` overrides the scanned log.
See [Troubleshooting](troubleshooting.md) for the failure it diagnoses.

## Project setup and drift

`df-init` performs per-project setup: scaffold the bundled agents, skills, and
default config; detect and trial-run project commands; then hand the wizard
brief to the agent. The agent resolves what it can, asks at most three genuinely
user-only questions, drafts config plus `hardening.md`, and ends at a review
diff. Safe to rerun: an already-configured project receives status rather than
an unrequested rewrite.

`df init` from a shell is the scripted equivalent for CI, dotfiles, and
non-interactive runs. It uses the same scaffold, detection, and trial-run, with
`--overwrite-existing` / `--skip-existing` for conflicts. Adapter-specific
scaffolding is documented in the relevant adapter manual.

`df-update` applies installed-template drift in one call: the invocation
is the consent, so there is no per-file approval. It also ensures the
framework `.dev-framework/.gitignore` on every run, drift or not, so
session state stays ignored on long-lived checkouts (committed baseline
and hardening stay visible). Overwritten files are
backed up first to `.dev-framework/backup/` (a single backup, replaced on
each run — history would be clutter for an explicitly triggered
operation). Deployment-relative globs in `update.exclude` are left alone
entirely — never reported as drift, never written — for trees you
maintain yourself. User config is not part of the template set and cannot
be touched by the update. On a tree with nothing installed, run `df-init`
instead. Startup mentions available drift once; current and empty trees
stay silent.

The `dev_framework_init` agent tool accepts `wizard: true` to append the setup
brief when scaffolding changed anything. `dev_framework_update` is the same
operation as `df-update` as a tool result: back up, apply everything the
config allows, and report. For the complete package-upgrade and runtime
restart sequence, see [Upgrade, disable, and remove](lifecycle.md).

## Wiring a findings producer

The four `df-init-*` commands below are companion-provided: they
register unconditionally on every adapter and resolve their flow at
invoke time (since plan 53, load order is no longer load-bearing),
so on core-alone trees invoking one yields the miss refusal ("no
init flow is registered … Nothing written") and help omits them.
With the companion present:

`df-init-semgrep` wires a Semgrep findings producer so the gate attributes
findings to the session instead of failing the agent for the team's old
ones. It checks both preconditions first (a translator registered for
`sarif`, a runnable `semgrep`) and writes nothing unless they pass; then
it detects local rules (`.semgrep/`, `.semgrep.yaml`, `.semgrep.yml`,
`semgrep.yaml`, `semgrep.yml` — first hit wins, else registry-only),
trial-runs the exact producer string through the real translator, and
merges the attribution block into the project config — active on pass
(including a clean tree: zero findings pass the trial),
inert (`findings: false` with the reason as a comment) on failure. A
starter example rule is scaffolded only when the project has no local
rules and the trial passed. Safe to rerun: an already-wired project
receives status rather than an unrequested rewrite. `/df-init-semgrep
--refresh` (any host, or `df init-semgrep --refresh` from a shell)
re-detects local rules and rewrites the check/producer lines of a
wired block in place — findings and comments untouched; a failed
trial leaves the existing block intact. A previously wired (or
hand-added) `--baseline-commit` scope is dropped by the rewrite and
named in the report; blame already turns pre-session findings into
notices, so nothing is lost but the hiding. `df init-semgrep`
from a shell is the scripted equivalent.

`df-init-tsc` is the same shape for TypeScript projects: it checks a
translator registered for `tsc`, a present `tsconfig.json`, and a
runnable `tsc` (global, else project-local via `npx --no-install`),
trial-runs `tsc --noEmit --pretty false -p tsconfig.json` through the
real translator, and merges the attribution block — active on pass,
inert on failure. The `-p` pinning is load-bearing: trial and gate run
the same tsconfig project, the way `eslint .` and `semgrep scan` carry
their scope. With more than one tsconfig project (per-package
typechecks in a monorepo) each project gets its own attribution
entry scoped to its directory — `gate.attribution` becomes a list
(see [multiple attribution blocks](#multiple-attribution-blocks)).
`/df-init-tsc --refresh` re-detects (tsconfig, tsc resolution) and
rewrites the check/producer lines of a wired block in place. When the
project already runs tsc as a plain `commands.typecheck` step, the
command asks an open question: move it under `gate.attribution` and
drop it from `commands` so blame — not the plain step — owns the
verdict.

`df-init-eslint` is the same shape for ESLint projects: it checks a
translator registered for `eslint-json`, a present ESLint config
(flat `eslint.config.*` preferred, legacy eslintrc or a `package.json`
`eslintConfig` key accepted), and a runnable `eslint` (global, else
project-local via `npx --no-install`), trial-runs
`eslint --format json .` through the real translator, and merges the
attribution block — active on pass, inert on failure. When the project
already runs eslint as a plain `commands.lint` step, the command asks
an open question: move it under `gate.attribution` and drop it from
`commands` so blame owns the verdict.

`df-init-manual` wires an attribution entry you declare yourself —
nothing is detected or guessed:
`/df-init-manual --check "<command>" --producer "<command>" --format <key> [--scope <dir>]`
(or `df init-manual` from a shell). It refuses an unregistered
format, a malformed scope, or `{files}` in check/producer before the
trial; trial-runs the exact producer string through the real
translator for that format, and writes the block active on pass,
inert on failure. This is the wiring path for producer shapes
without a discovery rule — projects whose build system (a Makefile
above all) already carries the duties declare their check there
and point the producer at whatever emits findings in a registered
format. `--refresh` re-declares: re-supply the quadruple and the
wired entry re-syncs from it; a failed trial leaves the existing
block intact. A declared refresh touches only the declared entry —
every other wired entry is preserved untouched.

## Multiple attribution blocks

`gate.attribution` is a list when a project needs several producers
(one entry per tsconfig project, per directory, per producer shape).
Each entry may carry a `name` (its label in gate output) and a
`scope` (the directory it owns; absent means the whole tree).
`/df-init-tsc` writes the list for multi-project trees;
`/df-init-manual --scope <dir>` declares one entry at a time, and
its `--refresh` adds or re-syncs exactly that entry.

At the gate, each armed block's check runs as its own step
(`attribution:<name>` when several blocks are armed). Scope
selection is innermost-wins per translator format: a file under
nested scopes belongs to the most specific block, so a member
project's findings are judged by the member's producer, not the
root's. A scoped block that owns no changed file is skipped — its
check does not run (pre-existing errors in an untouched project
neither block this session nor need waiving), and the skip is
marked `out-of-scope` on its step line, never a silent pass. When
the attribution fold runs (a failed attribution step evaluated for
foreign/session findings), gate output lists per-block rows
(entry, scope, verdict or skipped, counts) whenever several blocks
are armed or any block skipped; on a clean gate the step-line note
is the mark. `/df-status` shows the last evaluation's rows under
"Attribution blocks" either way.

A producer must exit 0 or 1 (findings-bearing codes); a fatal exit
(killed, misconfigured) fails closed instead of attributing the
partial output it managed to print.

Changed files that match no armed block's scope block the gate
fail-closed and are named (`Unattributed changed files`), even when
every block's own findings are foreign — coverage everyone can see
beats a green that quietly skipped part of the tree. See
[troubleshooting](troubleshooting.md#gate-blocks-on-unattributed-changed-files)
for the fixes. Scopes within one format must nest or be disjoint:
a partial overlap (and an exact duplicate) refuses at config load
— see
[troubleshooting](troubleshooting.md#config-refused-partially-overlapping-attribution-scopes).

## Ignore scratch files

`df-ignore` manages the completion-gate ignore hotlist. Bare patterns such as
`df-ignore scratch/** *.local` skip matching files for this session only — the
gate treats them as unchanged, with no steps, review duty, or pass-cache
fingerprint.

- `-s` stores patterns in `gate.ignore` for permanent exclusion. The writer is
  shape-aware: flat config grows the `gate_ignore:` line; native config grows
  the `gate: ignore:` sequence.
- `-l` lists session and stored patterns.
- `-r` removes session patterns. Stored config is never modified by removals;
  un-storing requires an explicit config edit.

Session scope is the default; permanence is always explicit. The same operation
is available through `dev_framework_ignore`.

## Verified goals

`df-goal <objective>` starts a verified native goal. The plugin appends a short
verification contract to the objective verbatim and delegates exactly once to
the host's native goal system, which continues to own state, review,
pause/resume/clear, and continuations.

The wrapper requires all three:

1. A host-native goal capability. Otherwise it reports a capability error
   rather than silently starting an unverified substitute.
2. A blocking profile (`standard`/`strict`, i.e.
   `gate.block_on_failure: true`). Advisory never gains a blocking side channel
   through the wrapper.
3. At least one real completion check: typecheck/test command, changed-file
   lint, a non-empty `gate.acceptance` list, or `gate.require_review`.

The agent must run `dev_framework_verify` after its final changes. The native
reviewer weighs that tool result as evidence and the completion gate remains an
independent backstop. This is layered verification, not a hard lock: native goal
completion and gate completion remain distinct, and framework enforcement stays
bounded by `gate.max_blocks` (earlier on zero progress).

When a task starts from a written plan, make the objective the plan inline for a
short plan or `Implement the plan in <path>` for a long one. Native completion
then has the gate's PASS on the final tree as evidence rather than relying only
on the agent's summary. See [Verified goals](verified-goals.md) for the detailed
contract and a worked example. Host invocation and rendering are documented in
the adapter manuals.

## Agent tools

The agent-facing `dev_framework_*` tools expose the operations needed mid-turn:

- `dev_framework_status` and `dev_framework_runtime` — live state and runtime
  inspection.
- `dev_framework_set_profile` — immediate profile changes.
- `dev_framework_verify` — report-only final-tree verification.
- `dev_framework_init` and `dev_framework_update` — project scaffolding and
  template-drift apply (tool results carry the report directly, no handoff).
- `dev_framework_ignore` — session or stored gate-ignore management.

These are agent tools, not TUI or host commands. Child sessions cannot invoke
gate tools; they report evidence to the parent, which owns the completion duty.
