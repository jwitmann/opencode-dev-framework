# Plan 36 — Loop quality program (ours to own)

Kind: thinking/direction plan (`PROPOSAL`). Explores options, open
questions, and parked candidates; evolves freely. Nothing here binds
implementation — a detailed implementation plan, once requested and
approved, becomes gospel instead.

Status 2026-12-16: SUPERSEDED — fulfilled, both halves. Phase 1
("ours to own") dissolved into the shipped gate: the 10-row
budget with overflow line (`types.ts` findings cap, `harness.ts`
overflow suppression) and the single-failure `Rerun:` rule
(`renderRerun`, suppressed on overflow) are live in the tree.
Phase 2 (semguard bridge) was already superseded in-text
2026-12-11 by the plan-42 code split with Semgrep as the reference
producer — and that contingency has now fully landed in the
attribution companion (semgrep translator + init flows + baseline
recipe + sanitized formats, released through 0.7.1). Semguard stays
a watch-item, same as ever. No open questions remain against this
plan.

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

**Resolved design (sign-off-ready, 2026-12-10).** The sketch's
`{check, file, line, col}` schema is narrowed on purpose: line/col
are NOT in any held data structure (steps carry names, argv, results;
uncovered lists carry files) — extracting them would be per-tool
output parsing, the exact treadmill the sketch itself excludes. Rows
render held fields only, in a stable line grammar (not JSON: a second
wire plus a TUI parser is new machinery the exclusions forbid):

```text
Findings (2 blocking):
- [gate] lint:src/a.ts failed (exit 1)
- [review] artifact stale — uncovered: src/b.ts
```

(no `Rerun` — the review reason makes it non-gate-only; corrected
2026-12-10, see plan 40 §6: the original illustration predated the narrowing
and violated the decided grammar). Tags are the four blocking layers (`gate`, `review`, `preflight`,
`weakened`). Gate outcome phrases mirror `summarizeGate` exactly —
`failed (exit N)`, `timed out`, `no result` (the stability step carries
no result) — via a shared `describeStepOutcome(step)` helper used by
both `summarizeGate` and the findings renderer, so the two wordings
cannot diverge. Skipped steps never render. Review rows name the
artifact state plus uncovered files when present (truncated at 5 with
`(+n more)` — fixed, not tuned). Preflight renders one row per
configured task (`<task> not recorded`; all are open whenever the
record is absent). Weakened renders one row per weakening string.
Header count is total findings; the overflow line (`- +M more (see
full text above)`) points upward because the full text is always above
the block.

*Single renderer.* One `renderFindings` at the inspection summary
builder (next to `summarizeGate`), appended as the trailer of every
non-pass inspection summary (after the weakening lead when present).
Policy, `/df-verify`, and the TUI inherit it with zero changes:
policy appends prefill/appendix after it, `verifyGate` returns
`inspection.summary` verbatim, the TUI toasts the summary text as-is.
This answers the sketch's open questions: the cap lives in the one
renderer (not config — a budget knob is user-facing complexity for no
behavioral need), and there is no TUI rendering work.

*Budget: 10 rows + overflow `[DECIDED 2026-12-10 — approved on the stated rationale (realistic blocks are 1–5 rows; overflow covers the rest)]. 10 is a starting value, not an anchored constant: tuning from observed overflow frequency is a future manual exercise (revisit the number if the overflow line fires routinely or never), never plugin telemetry.* Changed from the sketch's
20: realistic blocks are 1–5 rows and 20 grep-able lines is already a
wall; the overflow line covers the rest. Notices (standdown,
baselined, stale, foreign-dirty) never render rows — findings cover
blocking reasons only. The standdown verdict inherits rows
automatically through its embedded summary.

*Rerun rule `[DECIDED 2026-12-10 — approved; verified industry standard: pytest --lf/--ff (rerun exactly the failures from cache), GitHub Actions "Re-run failed jobs" (partial re-runs first-class, e.g. via gh run rerun --failed), Surefire rerunFailingTestsCount, make-with-target — addressable units rerun by name at every layer; single-failure-only mirrors the "you pick when several fail" humility, concrete-command-only mirrors rerunning recorded invocations].* A trailing rerun line (`Rerun:` plus the command argv) renders iff
the reason is gate-only, exactly one step failed, and that step
carries its (already-substituted, concrete) `command` argv. No
inference: file lists are never parsed out of argv. Multi-failure
blocks get no rerun line (ambiguous). Position is rows-then-rerun:
narrative → extraction → action.

*Semguard bridge (Phase 2, unblocked 2026-12-10 — no longer waits on semguard; Semgrep is the reference producer).* Positioning (user, 2026-12-11): communicate two editions — **pure ODF** (loop integrity, no scanner: gate, baseline, review, foreign-dirty) vs **ODF with Semgrep** (adds finding enforcement + attribution). SUPERSEDED 2026-12-11: the split is now a code split (plan 42, user-ordered) — the framework extension seams were designed for it (ports in core, scanners in companion) rather than awaited. The communication fork stands: two editions, two packages, two READMEs. The sketch asks the schema to
leave room for structured spans. Three layers here, only the third
bites. (1) Timing and partner: the sketch names semguard, but that
integration is contingent on upstream fixing structural bugs (OOM by
design, count-based baseline) — and the better partner is Semgrep,
usable now: versioned published JSON schema (`semgrep_output_v1`)
with exactly the sketch's fields (`check_id`, `path`,
`start: {line, col}`, `extra: {message, severity}`), plus
`--baseline-commit` (new-findings-only, the grandfathering philosophy
built in) and team-owned rules (user's `.semgrep.yml` — no plugin
domain opinions). Semguard drops to watch-item for this role. Bridge
target is the SARIF interchange, not semgrep-JSON (interchange over
implementation; `semgrep --sarif` is the reference producer) — full
options survey in `.vcc-brain/guides/findings-landscape.md`.
Worked proof: `docs/user/sessions/semgrep-baseline-gate.md`
(2026-12-11) drives `--baseline-commit` against a scratch repo — new
violations block (exit 1), legacy findings stay silent, pure moves
stay silent (finding-content matching, not file+line, so the
move-lights-up-the-gate fear does not occur). Load-bearing caveat
from the same session: the baseline scope flows through the index —
stage (`git add`) before scanning or unstaged edits to untouched
files scan zero files and exit 0.
Sequencing is unchanged: B ships tool-agnostic first; the bridge is
a recipe (documented, never bundled — the plugin stays lightweight),
not a B dependency. Recipe shape when written: semgrep as a gate
check with `--baseline-commit` + severity gating from day one (a raw
ruleset on a legacy repo drowns in findings); rows stay per-STEP
(count + top rule), spans live in the full text above per the wire
order — per-finding rows would blow the 10-row budget instantly.
(2) Producer vs consumer: the sketch's "slots in without reshaping"
can only ever hold at the consumer level (rows stay rows; a span
would arrive as detail payload in the existing trailing segment). It
never holds at the producer level — any new data source needs a
boundary translator, irreducibly. For a *structured* source that
translator is bounded adapter work, not the treadmill. (3) The real
point, now stated as an explicit exception: the "no full parser"
exclusion bans scraping *unstructured prose*. Consuming a cooperating
tool's structured output (`--format json`) is a different category
and is permitted — Phase 2 would define a span detail-suffix
convention and a translator, adding to the grammar without reshaping
it. No design is spent on either now.

*Baseline-window attribution (gap 1 — solved by Feature F below,
spec 2026-12-11).* `--baseline-commit` attributes to the window since
`<base>`, not to this turn — findings another author commits inside
the window would otherwise show up as the session's own. Turn-precise
*scanner* attribution is something we choose not to build (semguard's
`introduced()` showed that precision costs structural noise — their
count-vs-site tradeoff, issue #3); the attribution layer is ours
instead (blame line vs session start; foreign = notice, never block).
Until Feature F is implemented, the mitigations in order: scope paths
per team so other authors' code rarely shares the scan; rebase the
`<base>` tag often so the window stays small; the plan-34
foreign-dirty notice covers uncommitted foreign dirt (half the
problem — committed foreign findings in the window are the other
half, and Feature F is its answer).

**Exclusions.** No scraping of unstructured prose (rows render held
fields only — step names, argv, results, uncovered lists, task names,
weakening strings; a cooperating tool's structured output is explicitly
not prose and may be translated at the boundary); no per-line lint
findings (steps are per-file, not per-line); review rows stay
one-per-state; TUI does not reflow.

**Verification sketch.** Same verdict printed with and without rows
(only the block appended — the wire order stays full-text-first);
overflow asserted with a stubbed >10-failure report; no-rerun on
multi-failure; rerun absent when the command is unsubstituted.
Feature C's fixtures pin the exact row text (golden the block, per
the entailment rule where fragments become redundant).

**Philosophy check.** Pure revealing (better audit) — no new duties, no
judgment about code. First-class gate output under `/df-verify`:
verify prints the same summary, rows included. Passes by default.

**Open questions.** None — budget and rerun rule both decided 2026-12-10.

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

**Decided 2026-12-10.** Manual checklist now (automation stays deferred);
pinned model `kimi-code-plan-global/kimi-for-coding` (explicit `--model`,
never backend default); sandbox is both: `scripts/live-check-setup.sh`
generates the red condition (standard profile, test `false`, no artifact)
in a scratch detached worktree of this repo — dogfood realism with no
committed fixture to rot. No receipts file: a pushed tag means the
loop passed — per-release receipt commits are process theater.
Run by the maintainer pre-tag; a loop that does not complete fails the
release, a broken setup fails the tooling (never the release).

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

## Feature F — Session-scoped finding attribution (IMPLEMENTED — plan 41, this commit)

**Problem.** Baseline-capable scanners (`--baseline-commit`)
attribute to the window since `<base>`, not to this turn: findings
another author commits inside the window show up as the session's own
and block a loop that never touched them (plan-36 gap 1, recorded
2026-12-11). Turn-precise scanner attribution is deliberately not
built (semguard's `introduced()` showed that precision costs
structural noise — issue #3); the attribution layer is ours instead,
same pattern as the plan-34 foreign-dirty notice.

**Proposal.** Split baseline findings into session-attributed
(block) vs foreign (notice, never block) at gate time, using git
history the scanner already assumes: for each finding, `git blame`
the finding line; a blame commit with author-time older than
session start (timestamp field — see rule below) is
pre-existing on that line regardless of who else committed inside the
window. Uncommitted lines (`Not Committed Yet`) belong to the working
tree and stay session-attributed.

**Concrete shape.**

- Input: the baseline scan's finding list (`path`, `start.line` —
  present in both `semgrep_output_v1` JSON and SARIF `region`).
  Sequencing: this consumes the Phase-2 boundary translator output
  (Feature B §(3)) — F implements after or together with the
  translator, never before it. The scan recipe stages before
  scanning (`git add`, per the worked session's caveat 2 — unstaged
  edits to untouched files scan zero files and exit 0, a silent pass
  blame can never see); blame targets the same revision that was
  scanned so scan/blame skew cannot shift the blamed line.
- Rule per finding: blame `path:line` with default flags — no `-C`,
  `-M`, or `-w`, pinned. Default blame is the safe choice: a
  session-committed cut-paste of a legacy finding into another file
  blames the session's commit (lines are new to that file) →
  session-attributed → block. Follow flags are forbidden: they would
  trace the same move to the old commit → foreign → notice, a
  laundering hole (downgrade any finding by moving it). Pure `git
  mv` needs no decision — the worked session proves the scanner
  stays silent on content-identical moves, so blame never sees them.
- Timestamp field: author-time, not committer-time. Rebases are
  routine (committer-time would false-block rebased foreign lines);
  amend-introduced findings are rare and stay visible as notices
  even when misclassified. Boundary ties (blame time == session
  start) → session-attributed (fail-safe; normalize precision at
  implementation by truncating session start to seconds).
- Span rule: blame every line in the finding region (start through
  end), not just `start.line` — a session appending lines to a
  legacy block must not hide behind the legacy start line. Any
  session-attributed line → session-attributed finding.
- Blame failure or non-git repo → uncertain, and uncertain keeps
  today's gate (blocks) — same fail-closed resolution as plan 34,
  different uncertainty source (plan 34: missing live coverage; F:
  missing git evidence). Absence of attribution evidence is never a
  pass. Missing/untrustworthy session start → all findings
  session-attributed (block), mirroring plan 34's
  uncertain-keeps-old-gate.
- Authorship is keyed on *author-time vs session start*, never
  author identity: agents commit as the user, so email matching
  cannot distinguish agent work from the user's own.
- Accepted over-blocking, named: a session reformat touching a
  finding line blames the session commit → blocks on pre-existing
  debt (direct consequence of no `-w`; toil, not a safety hole).
  Merged/cherry-picked foreign lines blame to old foreign commits →
  foreign notice — blocking on all merged-in legacy findings would
  make merging unblockable, so reveal-without-block is the coherent
  posture; a future implementer must not "fix" this into blocking
  merges.
- Relation to plan 34: different evidence, same resolution family.
  Plan 34 classifies by live tool-effect observation (uncommitted
  dirt + clean attribution → foreign notice); F classifies by
  blame-commit time (uncommitted lines → session-attributed). Both
  can be correct because the evidence differs. Evaluation order:
  the plan-34 notice precedes F attribution, so mixed dirt
  (session mutations + foreign uncommitted findings) over-blocks in
  the fail-safe direction — accepted.
- Blame cost is bounded by construction: only findings in the
  baseline-new set are blamed (a handful per run), never whole files.
- State: no per-file session tracking — `session-activity`
  deliberately retains no paths, and this design preserves that. But
  "only a timestamp is needed" understated the change: no
  session-start clock exists anywhere today (registry's
  `sessionStartSeen` is a seen-id set, not a timestamp;
  `runtime-status` `updatedAt` is snapshot write time). The
  implementation plan must name where the timestamp lives (extend
  `session-activity` vs new store) — it is new state, just not new
  retained paths.
- Adoption: `gate.attribution: { findings: false }` (default off —
  absent section = feature off, same explicitness as
  `gate.baseline`). Delivery reuses the foreign-dirty notice
  contract (warn log with outcome marker, `gate-counters` entry,
  once-per-session-per-pathset dedupe, no continuation) rather than
  inventing a second notify path; the blame-window fields (rule,
  file, line, blaming commit/time) render inside that notice.

**Philosophy check.** Pure revealing: foreign findings stay visible
every run, they just don't block. No new duties, no judgment about
user code. Opt-in and inert by default like the rest of the program.

**Open questions.** Session-start timestamp store (extend
`session-activity` vs new — decision, not discovery); whether the
foreign notice needs its own row class under Feature B or rides the
existing notice renderer. Clock skew stays out of scope because the
failure direction is fail-safe: session-authored lines share the
local clock with session start so skew cancels; only ahead-running
foreign clocks misclassify, and they over-block, never silent-pass.

**Verification sketch.** Scratch repo: baseline commit, foreign
commit inside the window touching another file, session commit
adding a violation; gate blocks only on the session's finding while
naming the foreign one. Adversarial cases: session edits adjacent to
a legacy finding → notice; session reformats the finding line
itself → blocks (accepted over-blocking, recorded above); session
cut-pastes a legacy finding into a new file → blocks (no follow
flags); session merges a foreign branch carrying findings → notice,
merging stays unblockable. Uncertain case (blame failure injected,
session start missing) → blocks, per precedent.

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
design carries the bright line above. Confirmed future member (2026-12-10):
`gate.findings_budget` (Feature B manual knob, plan 40 §2.4) — display
budget, bright-line-clean; folds into verbosity if effort ever ships
rather than living beside it.

### Mutation testing (Stryker) — ADOPTED MANUAL 2026-12-10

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

**Calibration result (2026-12-10, local-only, no commit).** Stryker
10.1.1 + vitest-runner against `src/core/baseline.ts` (172 lines):
153 mutants, score **71.24%** (109 killed, 42 survived, 2 no-coverage),
**94 s** wall on 36 cores (~12 tests/mutant — default impact analysis
worked without a coverage provider). Survivor mix: ~15
conditional/branch gaps (defensive guards and tie-breaks the tests never
exercise — real signal), ~10 message-text mutants (noise — message text
rightly unasserted), ~10 likely-equivalent (spreads/slices), a few
block removals. Environment notes: v10 takes the config file
positionally (`stryker run <file>`, not `--configFile`); the npx prefix
drops extra `-p` packages — use a `/tmp` sandbox install instead
(core + runner + `typescript@5` for Stryker's own preprocessor; the
repo's TS 7 and `node_modules` stay untouched).

**Decision (2026-12-10): manual pre-release, report-only.** Per-push CI
is out (extrapolates to 30–90 min full-repo); nightly adds machinery for
a human judgment. Instead: `scripts/mutation-check.sh` (default base:
latest tag) mutates changed `src` files from a `/tmp` sandbox — zero repo
footprint, nothing in `package.json` — and the maintainer triages
survivors by hand before tagging. No gate threshold: per-file baselines,
not a global bar, and the survivor mix (~half noise) needs a human, not
a verdict. Documented in "Scoped mutation check (pre-tag)" in
`docs/dev/releasing.md`. Not a replacement for the human entailment rule
at review time.

## Phase 2 (unblocked 2026-12-10 — no longer waits on semguard)

User decision: the semguard #8 parking condition is dropped, not
resolved — Semgrep as the reference producer needs nothing from
upstream, so there is nothing to wait for. Semguard stays a
watch-item only. Remaining work: the SARIF span bridge (detail-suffix
convention + boundary translator) and the worked recipe; design to be
detailed tomorrow.

semguard composition: rules as gate commands (config recipe, zero code),
native JSON-span consumption. Gated on their #8 resolution; #3 is
irrelevant to the direct-`check` path (our settlement replaces their
delta). Never bundle — recipe docs only. User-facing recipe lives at
`docs/user/custom-checks.md` (covers semguard alongside ast-grep and
Semgrep, plus the monorepo cold-check caveat).

Loop↔scanner proof (2026-12-10, local-only, no commit): the gate was
driven headlessly against semgrep 1.189.0 as a `test` command (local
rule, `eval(...)` fixture). Findings + `--error` → exit 1 → block with
`- [gate] test failed (exit 1)` and a `Rerun:` naming the exact scan
argv; fixture fixed → pass. Same run without `--error` → exit 0 despite
reported findings → gate passes silently (the documented `--error`
requirement, now observed rather than asserted). Scratch fixture and
driver live in `/tmp` only; nothing committed.

Packaging direction — two packages, sequenced (user, 2026-12-11):
`odf-core` (pure ODF, scanner-agnostic, the default install) plus a
future `odf-semgrep` companion depending on a compatible core range.
Sequencing (binding, overridden 2026-12-11): user ordered the
split now — ports first was the design order, but the decision is
to land the two-package layout immediately with the already-built
translator moved into the companion. New semgrep work (recipes
polish, companion README, span bridge) stays parked.
