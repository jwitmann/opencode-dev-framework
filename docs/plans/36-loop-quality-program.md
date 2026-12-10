# Plan 36 — Loop quality program (ours to own)

Kind: thinking/direction plan (`PROPOSAL`). Explores options, open
questions, and parked candidates; evolves freely. Nothing here binds
implementation — a detailed implementation plan, once requested and
approved, becomes gospel instead.

Mined from the semguard adjacent review (`.vcc-brain/guides/semguard.md`),
2026-12-10. Program rule, stated by user: **Phase 1 is ours to own;
composition with semguard is Phase 2, parked until their #8 (monorepo
OOM) is resolved; never bundle semguard** (it stays a user-installed
gate command, same status as `tsc` — our lightweight constraint forbids
a 633 MB dependency).

Ground rule, stated by user 2026-12-10: everything in this program is
opt-in and inert by default — standalone use with default config behaves
exactly as today, and each feature adopts via a single setting, never new
required setup. A design that changes gate behavior for existing users
without them opting in fails this check.

No slicing yet — this document details each feature first. Nothing here
is approved for implementation until its design section gets explicit sign-off.

## Feature A — `df baseline` (scoped grandfathering)

**Problem.** Adopting the plugin on a legacy-red repo means the gate
blocks every idle until *everything* is fixed. Teams switch it `off` on
day one and never return. There is no way to accept current failures
and fail only on new ones.

**Proposal.** `df baseline` snapshots current failure signatures into a
committed file (e.g. `.dev-framework/baseline.json`). The gate passes
with a note when the inspection's failure signature is fully accepted,
and blocks as today on anything new.

**Concrete shape.**

- Key: reuse the existing `signature` in `evaluateCompletion`
  (`src/core/harness.ts`, `gate:<sorted steps>` / `review:…` /
  `preflight:…` + file list) — the same string no-progress already
  compares. Baseline file maps signature → `{ acceptedAt, by, reason }`.
- Verdict rule: failure signature ⊆ baseline → `pass` with note
  ("N known failures, accepted in baseline, 0 new") + `gate-counters`
  marker (e.g. `baselined: true`); anything outside → block unchanged.
- Staleness: when a baselined signature stops failing, report it
  (`Gone`-style: "baseline entry X no longer fails — prune it?") and
  auto-prune with a log line, mirroring snapshot clearing on pass.
- The baseline file is committed and reviewed like code; `df baseline`
  never edits it silently — it prints the proposed entries for the user
  to accept by writing the file (same consent posture as `df init`).

**Philosophy check (binding).** Standing rule (AGENTS.md, 2026-12-10):
opinions only about loop integrity, never about user code; reveal, don't
hide. So: the baseline must *name* accepted failures every run, never
mute them; scope to named checks (candidate: `lint` first — `test` /
`typecheck` baselining needs separate explicit approval); entries carry
reason + timestamp; stale entries surface, never linger silently. A
design that lets a team mute the gate without a trace fails this check
and does not ship.

**Open questions.** Exact file location/name; whether `df baseline`
writes the file directly (with confirmation) or prints it; per-check
scoping syntax in config; interaction with profiles (advisory + baseline?).

**Verification sketch.** Fail-before: red tree with baselined signature
→ pass-with-note, zero blocks, counters marked; same tree + one new
failing check → block; fix a baselined failure → prune notice. Full gate
green; review battery (product code).

## Feature B — Structured, agent-actionable findings

**Problem.** A block today is prose over opaque command output; the agent
burns turns parsing `src/a.ts(3,5): error TS2322` out of a blob before
it can act.

**Proposal.** Attach a machine-readable finding list to the verdict —
`{ check, file, line, col?, message, why }` — and render the correction
message as capped, scannable rows (their `SHOWN` + "see full output"
pattern) instead of a wall of text.

**Concrete shape.**

- Structure what we *know* (which check failed, which changed files,
  review/preflight state) in `CompletionInspection` / failed steps;
  pass tool output through annotated, not parsed. Full diagnostic
  parsing per tool is explicitly out of scope (treadmill risk — the
  same fact-gap treadmill semguard lives on).
- rows capped (e.g. 20) with a pointer to the full report; the review
  artifact carries the full list.
- Bridge (Phase 2): if the gate command is `semguard check --format
  json`, findings arrive structured with spans for free — design the
  schema so that path slots in without reshaping.

**Philosophy check.** Pure revealing (better audit) — no new duties, no
judgment about code. Passes by default.

**Open questions.** Exact schema + row budget; where the cap lives
(config?); TUI rendering of rows.

**Verification sketch.** Golden tests on rendered correction messages
(Feature C's fixtures apply here); a red-tree live check that the rows
name the failing check + file.

## Feature C — Fixture-blessed golden tests

**Problem.** Hand-asserted output strings across many tests: intentional
shape changes break a dozen literals, and reviewers can't tell intended
drift from accidental in a wall of updated strings.

**Proposal.** `expected.txt` fixtures for rendering-shaped output
(status rendering, review skeletons, counter lines, correction rows);
a `BLESS=1` run regenerates them and the *diff* is the review.

**Concrete shape.** One test helper (`tests/` — bless-write vs
compare-read by env flag) + fixture files beside the tests that use
them. Applies where *shape* matters, not logic; no change to
assertion style for behavioral tests.

**Philosophy check.** Process only. Passes by default.

**Open questions.** Fixture directory layout; whether bless mode runs in
CI (no — compare-only in CI, bless is local).

**Verification sketch.** Existing suite green with fixtures replacing
literals for the covered outputs; a deliberate rendering change
demonstrates the bless-then-review-diff flow.

## Feature D — Live-agent release gate

**Problem.** Releases prove units, not the loop. Our product *is* an
agent loop; nothing in the release process runs one (their AGENTS.md:
"a hook unit test alone cannot prove an agent finishes").

**Proposal.** A scripted pre-tag live check: sandbox repo, red tree,
live agent session asserting block → fix → pass, counters + artifact
verified.

**Concrete shape.** Start as a documented manual checklist in
`docs/dev/releasing.md` (exact session script, pinned model, expected
observations). Automation later — explicitly deferred: slow,
model-dependent, flaky.

**Philosophy check.** Process only. Passes by default.

**Open questions.** Pinned model for reproducibility; sandbox repo
fixture (extend `examples/`?); who runs it (maintainer pre-tag).

**Verification sketch.** The checklist itself, executed once against the
next release; record observations.

## Feature E — Gate overhead benchmark suite

**Problem.** Our efficiency insight came from a one-off hand-rolled
production-log dig. Regressions re-accumulate silently until someone
repeats the archaeology.

**Proposal.** Automate the dig: scripted N-idle replays reporting
commands spawned, wall time, continuation rates — trended per version,
ideally a CI job with a budget.

**Concrete shape.** Telemetry already exists (`gate-counters`:
`commandsExecuted`, cache markers). Build the harness around it:
stubbed-host replays of representative idle sequences (clean tree,
dirty tree, standdown cycle, flake recovery) + wall-time measurement;
store results per version; fail CI on budget breach (budget TBD after
first baseline run).

**Philosophy check.** Process only. Passes by default.

**Open questions.** Replay corpus (synthetic vs anonymized production
shapes); CI budget numbers; where results live (`bench/`-style dir?).

**Verification sketch.** Suite runs green; deliberately reintroduce a
redundant-spawn path on a branch and confirm the budget catches it.

## Parked candidates (not approved, not sliced)

### Effort sub-profile — PARKED 2026-12-10

Profiles answer "what happens on failure" (intensity). A sub-profile
would answer "how hard does each intensity try": an effort knob in the
spirit of LLM reasoning-effort settings (`low | normal | high`),
bundling the scattered budgets (`gate.max_blocks`, `gate.timeout`,
memo/standdown reuse caps, output verbosity). Default `normal` = today's
numbers: opt-in, inert, single setting.

Why it composes (unlike feature bundles): intensity × effort is
coherent — `advisory` + high effort = loud detailed warnings that never
block; `strict` + low effort = hard blocks, minimal retries, terse
output. Features ("what counts as failure") would need an arbitrary
profile × feature matrix instead.

Binding bright line if ever designed: effort tunes bounded resources —
retries, budgets, caps, verbosity. It never touches verdict semantics: a
finding is a finding at any effort. An effort level that changes
pass/fail is a second intensity axis in costume and must not ship.

Config preference (not decision): separate top-level `effort:` key, not
nested under `profile:` — the profile enum and every adapter's switch
stay untouched, axes visibly orthogonal.

Retro-note: plan-35 budgets were effort policy all along, set in three
places with three mechanisms. Consolidation alone does not justify the
feature — revive only if a design proves it needs the knob, and that
design carries the bright line above.

## Phase 2 (parked)

semguard composition: rules as gate commands (config recipe, zero code),
native JSON-span consumption. Gated on their #8 resolution; #3 is
irrelevant to the direct-`check` path (our settlement replaces their
delta). Never bundle — recipe docs only. User-facing recipe lives at
`docs/user/custom-checks.md` (covers semguard alongside ast-grep and
Semgrep, plus the monorepo cold-check caveat).
