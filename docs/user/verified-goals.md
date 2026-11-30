# Verified goals (`df-goal`)

A bare agent turn ends when the agent *says* it is done. A verified goal ends
when the agent *proves* it: the host's native goal system owns the objective,
review, and pause/resume/clear, while a verification contract appended to your
objective requires a `dev_framework_verify` PASS on the final tree — and the
native reviewer weighs that tool result as completion evidence. The framework
completion gate stays an independent backstop either way.

## When to use it

- The task starts from a **written plan**: make the objective the plan inline
  (short plans) or `Implement the plan in <path>` (long plans). Native completion
  then has the gate's PASS, not just your summary.
- The task has deterministic checks worth enforcing (tests, typecheck,
  acceptance scripts, review).

Use the native goal system directly for purely semantic objectives ("explore X
and summarize") — `df-goal` refuses those rather than implying evidence where
none exists.

## What it does

`df-goal <objective>` appends a short verification contract to your objective
**verbatim** (never rewritten, never truncated, never double-wrapped on retry)
and delegates **exactly once** to the host's native goal system. Host-specific
objective size limits are documented in the adapter manual.

The contract requires, before the goal is declared complete:

1. Run `dev_framework_verify` after the final changes.
2. A FAIL means the goal is incomplete: fix the cause, re-verify. Never disable,
   skip, or weaken checks to obtain PASS.
3. Any later edit invalidates an earlier PASS.

This is layered verification, not a hard lock: the native goal system can still
mark complete while the gate fails (or keep going after it passes), and the
framework stands down after `gate.max_blocks` at the latest (earlier on zero
progress).

The contract insists on a tool-result PASS rather than the agent's assertion
because prose is interpretation surface: a capable agent satisfies the letter of
a condition while missing its intent. Exit codes don't negotiate — that is why
the evidence is a verdict the agent produces, never a summary it writes.

## Requirements (all three, or it refuses)

1. **Native goal capability on the host.** Otherwise a clear capability error —
   no unverified substitute is ever started silently.
2. **A blocking profile** (`standard`/`strict`, i.e.
   `gate.block_on_failure: true`). Advisory never gains a blocking side channel
   through `df-goal`; the error names the key and points at the alternatives.
3. **At least one real check**: typecheck/test command, changed-file lint, a
   non-empty `gate.acceptance` list, or `gate.require_review`. A config with none
   of these is vacuous, and `df-goal` says so instead of implying evidence.

Rejections are actionable errors naming the exact cause — fix the cause, don't
route around the wrapper.

## Pi status

On Pi, `df-goal` registers only when a compatible goal provider is loaded
(verified with `@timmyjl12/pi-goal`): the first session or turn whose
command listing carries the provider's `/goal` registers the command
(registration is event-driven — a slow-loading provider can miss session
start and is caught on the next turn); without a provider there is no
command, no help entry, and no stub. Delegation is one user-message
dispatch of the provider's text-driven `/goal` with the contract-wrapped
objective. Checks-only is the intended mode on every harness
(OpenCode/DSH have no supervisor either), so the provider's supervisor
is intentionally unused — a provider config with it enabled earns a
setup notice (status + command output), because that opts into an extra
provider-side review gate ODF does not drive. Known candidate-side
limitation: its `/goal` command can hit its own stale-context failure when
the dispatch originates inside a command handler (goal is still created
correctly with checks attached; the run instruction may not be
delivered). A provider that vanishes mid-session fails the invocation
outright, never a silent substitute. Full contract in
[Plan 30](../plans/30-pi-goal-integration.md).

### Installing the Pi provider (optional)

`df-goal` on Pi is strictly optional — without a provider the command
simply does not exist and everything else works unchanged. To enable it:

1. Install the provider into your Pi home (never the ODF repo):
   `pi install @timmyjl12/pi-goal@0.3.1` (exact-pin; this is the
   compatibility-proven version).
2. In each project that should run verified goals, add the provider's
   project config at `.pi/pi-goal/config.json` with
   `"completionMode": "checks-only"` and at least one check (e.g. a
   `bash` check that asserts your acceptance condition). ODF's
   enforceability rules still apply on top: blocking profile plus at
   least one configured ODF check.
3. Leave the provider's supervisor disabled (`"enabled": true` opts
   into its independent review, an extra provider-side gate ODF does
   not drive — ODF notices when it sees this and keeps operating
   checks-only).

Keep test/disposable installs isolated with `PI_CODING_AGENT_DIR=<fresh
dir>` on every `pi` invocation — never install providers into a live
home for trials.

## Worked run

[Plan under `df-goal`](sessions/verified-goal-run.md): a two-step `PLAN.md`
executed as a verified goal — contract appended, agent cites the verify PASS as
its completion evidence, and the independent completion gate agrees.
