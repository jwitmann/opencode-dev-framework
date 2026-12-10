# Plan 37 — Gate overhead benchmark suite (detailed implementation)

Kind: detailed implementation plan (`APPROVED` 2026-12-10 — gospel).
Follow exactly; justify any deviation in the review artifact, confirm
material deviations first.

## Goal

Automate the week-49 production-log dig into a deterministic suite that
pins the gate's turn-cost and compute-cost per scenario, so efficiency
regressions fail CI instead of waiting for the next archaeology.

## Non-goals

- No production log shipping, no agent-behavior measurement (stubs
  only), no wall-time failure. Human-attention cost is explicitly out of
  scope (admitted boundary — stubs cannot see it; session receipts do).
- No product-code behavior change. Additive only: `bench/` dir, one
  `package.json` script, one CI line. Zero gate-behavior risk, so the
  ground rules are satisfied by construction.

## Corpus (synthetic, deterministic, pinned)

Every scenario runs against a stub `RunCommand`, in-memory stores, a temp
dir with fixed file contents. Scenarios carry a **witness**: an existing
test whose observed behavior defines the sequence (the sequences below
were corrected against the implementation, not guessed). Each scenario
binds its complete fixture in `baseline.json` (see Harness shape): entry
layer, config, git responses, tracker contents, wiring, and the exact
inter-evaluation mutations. Verdict sequences are pinned exactly —
a count that improves via a loosened verdict fails the sequence
assertion first (counts without verdicts lie).

Two entry layers exist in the implementation and both are measured;
the bench harness drives both (`evaluateCompletion` for policy
scenarios, `inspectCompletion` directly for S5):

- **Policy layer** — `evaluateCompletion`: decisions (pass/blocked/
  standdown), continuations, block counts. Witnesses live in
  `tests/harness.test.ts`.
- **Inspection layer** — `inspectCompletion`: per-evaluation reports,
  `replayed` markers. The memo budget is observable here; at the policy
  layer a third identical failure stands down, so memo replay appears
  as `replayed: true` counter metadata, not a silent verdict.

Common fixture unless stated: `profile: standard`, `commands:
{typecheck: false, test: true}`, `gate.require_review: false`,
`gate.max_blocks: 10`, review artifact written, tracker `src/a.ts`,
git reports the same files (silent memory checks included — git
discovery runs even on silent cycles and is excluded from spawn
counts). `failDeps`/`standDown` in `tests/harness.test.ts` are the
builder witnesses.

| ID | Layer | Scenario + witness | Exact decision/report sequence | Budgets (observed) |
|---|---|---|---|---|
| S1 | policy | Green tree (fixture `true`,`true`, review artifact) | pass | evals 1; spawns = command count |
| S2 | policy | Red tree first sight (`failDeps` fixture) | blocked | evals 1; spawns = command count |
| S3 | policy | Pass clears the streak (witness: `a pass clears the snapshot (no phantom stand-down later)`) — blocked, blocked, green tree, red again | blocked, blocked, pass, blocked (fresh streak, blockCount 1) | evals 4 (observed); live spawns each (no memo wired) |
| S4 | policy | No-progress standdown then memory silence (witness: `stays silent on the identical tree after standdown` + `forces a full re-run after two suppressions`) | blocked, blocked, standdown, standdown×2 silent (no counters), then forced live re-run | evals 6 (observed); silent evals spawn 0 gate commands, git only |
| S5 | **inspection** | Memo replay + cap (witness: `forces a full re-run after two replays, recovering from flakes`) — record-on-first-failure: eval 1 records live, evals 2–3 replay (`replayed:true`, 0 spawns), eval 4 re-runs live (budget trips) and clears on green | live fail, replay fail, replay fail, live pass, live pass | evals 5 (observed); spawns on evals 1, 4, 5 only |
| S6 | policy | Tracker-only (git-silent) standdown silence (witness: `stays silent on an identical tracker-only tree after standdown`) | blocked, blocked, standdown, standdown silent | evals 4 (observed); silent eval spawns 0 gate commands |
| S7 | policy | Edit invalidation, split by file: new file (witness `re-evaluates after an edit`) vs same-file ignored edit (witness `re-evaluates after the ignored file changes`) | new-file: blocked; same-file: standdown | evals 4 (3 base + 1); exact spawn counts recorded |

All numeric budgets above are **observed** values; enforceable
thresholds are separate (next section). If a sequence above ever
disagrees with the witness test, the witness wins and the plan is wrong.

## Baseline generation and rebaselining

- `npm run bench -- --rebase` runs each scenario 5 times locally and
  writes `bench/baseline.json`. Never run in CI; CI reads only.
- Observed counts = max across the 5 runs. Enforceable threshold =
  observed + 1 (headroom for measurement jitter). Verdict sequences
  and fixtures are stored **verbatim**, not headroom-adjusted: any
  sequence change is a review event, not a rebase.
- Wall-time baseline = median of the 5 runs per scenario. Alerts fire
  at 3× median. Thresholds, sequences, fixtures, and wall-time medians
  all live in `baseline.json`, reviewed like code on change.

## Metrics per scenario

- **Turns proxy:** evaluations-to-settle ≤ budget (CI fail on breach).
- **Compute proxy:** gate command spawns ≤ budget (CI fail on breach).
- **Wall time:** recorded per scenario; alert (stderr warning + CI
  annotation, never fail) at 3× the recorded baseline. Environment noise
  cannot explain 3×; per-evaluation slowdown with flat verdicts is
  otherwise invisible.

## Production sibling (routine, not CI)

`bench/analyze-log.mjs` parses `gate-counters` lines from a plugin log
path and reports blocks-per-session distribution, continuations, and
top outliers. Output contract (following Semgrep's JSON-first results
and semguard's JSON-envelope transport): a JSON document to stdout
(sessions, per-session blocks, distribution, continuations, outliers,
totals) for trending and diffing, plus a human-readable summary to
stderr. SARIF is noted as the future interchange shape if Feature B
findings ever post as PR annotations — not built here. Runbook: run
after each release and monthly; compare against CI scenario numbers; a
production shape with no matching scenario is a gap — add the scenario.
Logs never enter CI or the repo.

## Harness shape

- `bench/run.mjs` (plain node, no new dependencies), run via
  `npm run bench`. `npm run bench` runs `npm run build` first (dist is
  gitignored; a fresh clone has no artifact). CI skips the inner build
  via `npm run bench -- --no-build` (dist already built in validate).
- Imports the **built** `dist/` core (measures the shipped artifact)
  with local minimal stubs — per-file local builders are the
  established test norm; no shared-helper refactor.
- Stub `RunCommand` contract: `async (command, opts) => ({stdout,
  stderr, exitCode, timedOut, cancelled?})`, honoring `opts.cwd` and
  `opts.signal`. `git` responses are canned per scenario (stdout lines
  shaped `␣M <file>`, or empty for git-silent scenarios); configured
  commands return per-scenario exit codes (possibly time-varying for
  flake scenarios). Git discovery calls are counted separately from
  gate-command spawns; only configured commands count toward spawn
  budgets.
- `bench/baseline.json`: per-scenario {fixture, verdict sequence,
  observed evals/spawns, enforceable thresholds, wall-time median}.
- `bench/analyze-log.mjs`: the production sibling above.
- `bench/README.md`: what each scenario proves, re-baselining (local
  only), wall-time alert policy, and the witness mapping (plan ↔
  harness.test.ts names).

## CI wiring

Extend the existing `validate` job: `npm run bench -- --no-build` after
`npm run build` (same runner, dist present). No new job, no artifact
passing. Bench breach fails the job like any check.

## Acceptance

- `npm run bench` green locally (builds dist first); budgets recorded
  and reviewed.
- Full gate green (`check`, `lint:md`, `lint:dup`, `typecheck`, `test`,
  `build`).
- Deliberate redundant-spawn reintroduction on a branch trips the
  budget (proves the gate gates).
- Review battery (product code untouched — docs/config-only cadence
  unless the harness needs product changes, which it must not).
- Gospel compliance: deviations justified in the review artifact.
