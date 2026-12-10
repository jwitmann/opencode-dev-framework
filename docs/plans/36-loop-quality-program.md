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

**Resolved design (sign-off-ready, 2026-12-10).** Decisions below;
judgment calls were marked `[SIGN-OFF]`; all three are now decided (see below).

*Granularity: (signature, files) pairs.* The no-progress machinery
already compares exactly this pair (`src/core/harness.ts`: `signature`
plus sorted `files`). A baseline entry accepts one pair:
`{ signature, files, acceptedAt, by, reason }`. Match rule: the idle's
failure pair must EQUAL a baseline entry's pair (same check names, same
file set). Consequence, stated plainly: "new" is detected at
check × file granularity — a new failing *file* or *check* blocks; a
new error inside an already-failing file+check does not. The
pass-with-note names the accepted pair every run
(`gate:lint` on `src/a.ts`, exit 1 — accepted 2026-12-10 by X: reason),
so the acceptance is always visible, never mute.

*File location `[DECIDED 2026-12-10: (a)]`.* Two viable options. (a)
`.dev-framework/baseline.json`: co-locates all framework state in one
dir, next to the review artifact, no new root dotfile — the committed
subset is carved out by a dir-local `.dev-framework/.gitignore`
(`*` + `!baseline.json`), scaffolded by `df init`. (b) Repo-root
`.dev-framework.baseline.json`: sibling of the committed
`.dev-framework.yml`, committable with zero ignore surgery — at the
price of one more root dotfile. Recommended and `[DECIDED 2026-12-10]`: (a); the dir-local ignore
defaults everything new to ignored with committed files as explicit
exceptions (safer than root, where new local files default to visible
noise), and as a side effect it silences `review.md` /
`runtime-status.json` untracked noise in team repos — no separate
ignore-hygiene item needed. Either way the file is committed and
reviewed like code. Config points at it:
`gate: { baseline: { file, checks: ["lint"] } }`; absent section
= feature off (inert by default, per the ground rule).

*Consent: print first, write only on flag.* `df baseline` runs the gate
checks and prints the proposed entries as JSON. It writes the file only
with explicit `--write` (merge current failing pairs in, never remove —
Psalm's `--set-baseline` semantics). Prune path: when a baselined pair
stops failing, the gate reports loudly every run ("entry X no longer
fails — run `df baseline --prune`") and never edits the file itself;
`--prune` removes stale entries and never adds (Psalm's
`--update-baseline`, PHPStan's `--fix`). This matches the industry
pattern: PHPStan and Psalm never mutate the baseline on a normal run,
surface staleness loudly (`was not matched`, `UnusedBaselineEntry` —
both on by default), and require an explicit command to change the file.
One principled deviation: they *fail the build* on stale entries, we
only notify by default — blocking an agent loop because the repo got
healthier would burn fix-cycles on good news. The strict variant is
available as an opt-in, not a second default:
`gate.baseline.stale: "notify" | "fail"` (default `"notify"`). In
`"fail"` mode a stale entry blocks with a message naming
`df baseline --prune`; the agent may run it (mechanical, pre-authorized
by the team's own committed config — that opt-in IS the consent), and
the command logs what it removed. Two guardrails: `"fail"` never
overrides the profile contract — under `advisory` it downgrades to a
notice (advisory never blocks); and the default stays `"notify"`, so
standalone behavior is unchanged (ground rule). Auto-prune is likewise
available as an opt-in: `gate.baseline.prune: "manual" | "auto"`
(default `"manual"`). In `"auto"` mode a fully-stale entry (all its
checks green in the current run) is removed by the gate with a log line
naming it — never added to, same removal-only bound as Psalm
`--update-baseline` / PHPStan `--fix`. It fails closed under flakiness:
a flaky green that wrongly prunes an entry converts the next red run
into a block (pair no longer baselined) plus one re-baseline, never a
silent acceptance — the worst case is churn, not a waved-through
failure. Partial staleness (entry `gate:lint,test`, current run
`gate:lint`) is not pruned: the entry no longer matches, the current
pair is unbaselined, so the run blocks on its merits with an info notice
suggesting `df baseline --write` to narrow the entry. Like `"fail"`,
`"auto"` acts only where the baseline is consulted (standard/strict);
under advisory/off it observes and reports only. This deviates from the
sketch's "auto-prune with a log line" — silent edits to a committed
acceptance file violate the consent posture, so silent-by-default
auto-prune is cut `[DECIDED 2026-12-10]`; the pre-authorized opt-ins
above (`stale: "fail"`, `prune: "auto"`) are the only automatic paths.

*Check scoping `[DECIDED 2026-12-10]`.* The machinery is check-agnostic, but v1
honors only `lint`: if `checks` lists anything else, the gate errors
loudly (fail-closed, never silent ignore) — `test`/`typecheck`
baselining needs the separate approval the philosophy check already
demands. Precedent converges here from three sides. (1) No mainstream
runner offers blanket "accept failing tests": the test world
grandfathers per-test, in code (`pytest.mark.xfail`, `skip`,
`@ts-expect-error`) — and its strict variants (`xfail_strict`,
`@ts-expect-error` erroring on unused suppression) make staleness fail,
the same norm our `stale: "fail"` option follows. (2) Cross-kind policy
does scope by kind: SonarQube's default "Clean as You Code" gate demands
0 new bugs/vulnerabilities while grandfathering legacy, with
maintainability (code smells) as the lenient axis — our
`test`/`typecheck` ≈ their bugs (behavioral, zero tolerance), our `lint`
≈ their smells (grandfatherable). (3) Single-kind baseliners (PHPStan,
Psalm, RuboCop-todo) accept everything their tool reports — but their
tool reports only one kind (≈ lint), so the question can't arise for
them; our gate runs heterogeneous commands, which puts the scoping
question in Sonar territory. Granularity note: Sonar grandfathers
new-vs-old code (line-level); we grandfather new-vs-old failure pairs
(check × file) — coarser than Sonar, finer than blanket — because
line-level findings would need per-tool output parsing, the treadmill
Feature B defers. No `lint` special-casing in product code beyond the
entry validation: the check names come from the user's own `commands:`
map, so the plugin holds no opinion about what a check means.

*Profiles.* Baseline is consulted only on the block path
(standard/strict). Advisory/off never consult it — nothing blocks there,
so there is nothing to accept. Documented, no warning (absence of a
block is not a finding).

*State semantics.* A baselined pass clears stuck snapshots + block
counts like a real pass (the failure is accepted, not stuck — it must
not feed no-progress standdown), but does NOT populate the pass cache:
the tree is still red, so every idle re-runs the gate live. Cost,
stated: a baselined repo pays full gate spawns each idle in exchange
for continuous verification that nothing *new* failed. Counters carry
`baselined: true` (analyze-log follows up with a `baselined` total).

*Toil accepted.* Renaming a failing file changes the pair → block →
re-run `df baseline --write`. Correct (reveal) at the price of one
command; the block message says exactly this.

**Verification sketch.** Fail-before: red tree with baselined pair →
pass-with-note, zero blocks, counters marked; same tree + one new
failing file → block; fix a baselined failure → prune notice, no
silent edit. Bench S8 (baselined red tree → pass-with-note, 2 spawns).
Full gate green; review battery (product code).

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

**Problem (refined 2026-12-10).** The sketch said hand-asserted
literals break on intentional changes; the suite as it stands is the
inverse problem — rendering assertions are `toContain` fragments
(skeleton names, continuation lines, brief rows), so accidental
reshaping passes silently and nothing pins the full user-facing shape.
What reviewers need is not fewer breaking literals but a visible diff
when shape changes, intended or not.

**Proposal.** Golden fixtures for rendering-shaped output: the test
renders the full text, the runner compares against a committed `.txt`
fixture, and a bless run regenerates it — the *diff* is the review.

**Resolved design (sign-off-ready, 2026-12-10).**

*Mechanism `[SIGN-OFF]`: runner-native, not a custom helper.* Vitest's
`toMatchFileSnapshot(path)` plus the stock `-u` flag, behind one thin
local wrapper (`tests/snapshot.ts`, `expectGolden(actual, fixture)`).
The wrapper owns two conventions and nothing else: fixture paths
relative to `tests/__snapshots__/`, and normalization (tmpdir →
`<tmp>`, exactly one trailing newline) so fixtures stay deterministic.
Rationale over the sketch's `BLESS=1` env helper: zero new mechanism,
CI is compare-only by default (CI never passes `-u`), `-u` is
contributor-known, and the repo has zero inline snapshots so a stray
`-u` blesses nothing unintended. The env-flag contract would be a
second way to do what the runner already does.

*Layout `[SIGN-OFF]`:* central `tests/__snapshots__/<suite>/<case>.txt`
(`suite` mirrors the test-file base name: `review/`, `harness/`,
`installer/`). Not beside-test dirs (that churns the flat `tests/`
layout); review ergonomics are identical either way since the review
unit is the git diff, and one root keeps ownership obvious per suite.

*Initial coverage `[SIGN-OFF]`:* full text of `reviewSkeletonPrefill`
(its shape IS the copied contract), `continuationMessage` per reason
(the exact user-facing block text), `formatTrialRun` +
`formatWizardBrief` outputs (CLI/agent-facing rows). Behavioral guards
stay as-is (tripwire words, lint-clean-markdown test, semantic
`toContain`s, counters as objects, all logic tests). Explicitly out:
`reviewerGateBrief` transform (input embeds the skeleton — golden
would duplicate it), `statusTemplates`/`formatList` (no behavioral
gap), TUI rendering (Solid, different test story), bench (already
golden via `--rebase` — C unifies unit tests with that precedent, it
does not touch it). B's future correction rows are the first consumer,
not in scope.

*Bless flow.* Local: `npx vitest run -u <file>` regenerates; author
reviews the fixture diff; review artifact names every fixture diff;
full suite green after. CI: `npm test` unchanged (compare-only —
never add `-u` to CI). New-output rule: no fixture is committed
without its first green compare run and a reviewed diff.

**Philosophy check.** Process only. Passes by default.

**Verification sketch.** Existing suite green with fixtures in place of
the covered fragments (fragments with semantic meaning may stay as
doubled guards); a deliberate wording change demonstrates the
bless-then-review-diff flow; intentional vs accidental drift reads in
the diff, not in a wall of updated inline strings.

**Open questions.** None remaining — layout, mechanism, coverage, and
CI posture are decided above pending sign-off.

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

### Mutation testing (Stryker) — CANDIDATE 2026-12-10

**Idea.** Mutation testing is the automated version of the entailment
judgment: it proves which assertions add detection power instead of
arguing it. Stryker supports Vitest. Natural home: validating the
golden-fixture suite (Feature C) and, later, the gate core.

**Why not now.** Three costs need bounding first: (1) runtime —
mutants × suite runs is 10–100× test time, a CI-budget and dev-loop
question; (2) noise — heavy stubbing breeds survived-but-harmless
mutants (equivalent mutants, defensive code), and drowning in false
alarms kills the practice; (3) our fail-before discipline already
covers the coarse end (every red→green run proves the test kills the
deleted-implementation mutant) — full mutation adds the subtle mutants
(boundary flips, operator swaps) plus automation, a narrower margin
than it first appears.

**Design questions when scheduled.** Scope (which files — start with
a tiny pure module like `baseline.ts` as a calibration spike,
local-only, before any CI commitment); threshold (what mutation score
gates, and whether it fails or reports); CI placement (separate slow
job or scheduled run — never the per-PR validate path); budget cap
(tie to the effort-knob discussion: measurement budgets stay alarms).
Not a replacement for the human entailment rule at review time.

## Phase 2 (parked)

semguard composition: rules as gate commands (config recipe, zero code),
native JSON-span consumption. Gated on their #8 resolution; #3 is
irrelevant to the direct-`check` path (our settlement replaces their
delta). Never bundle — recipe docs only. User-facing recipe lives at
`docs/user/custom-checks.md` (covers semguard alongside ast-grep and
Semgrep, plus the monorepo cold-check caveat).
