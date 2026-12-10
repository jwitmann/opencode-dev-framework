# Gate overhead benchmarks (plans 37–38)

Pinned synthetic scenarios that fail CI when the gate gets more
expensive: verdict sequences must match exactly, evaluation and
command-spawn counts must stay under threshold, wall time alerts
(never fails) at 3× the recorded median.

## What each scenario proves

| ID | Proves |
|---|---|
| S1 | A green tree settles in one live evaluation. |
| S2 | A red tree blocks on first sight with one live run. |
| S3 | A pass clears the no-progress streak (no phantom stand-down later). |
| S4 | No-progress standdown stays silent for exactly two reuses, then a forced live re-run re-confirms. |
| S5 | The failure memo replays without spawning, then a live re-run recovers from the flake (inspection layer — the only place the replay budget is observable). |
| S6 | Tracker-only (git-silent) trees stay silent after standdown instead of false-passing. |
| S7 | New files and same-tree edits both invalidate memory/memo into live re-evaluation. |
| S8 | A baselined red tree passes with a naming note in one live eval (test + lint). |
| S9 | A stale entry on a still-red tree blocks with a prune notice (notify mode). |

Witness mapping (if a sequence disagrees with its test, the test wins):

- S3 → `a pass clears the snapshot (no phantom stand-down later)`
- S4 → `stays silent on the identical tree after standdown`, `forces a full re-run after two suppressions`
- S5 → `forces a full re-run after two replays, recovering from flakes`
- S6 → `stays silent on an identical tracker-only tree after standdown`
- S7 → `re-evaluates after an edit`, `re-evaluates after the ignored file changes`
- S8 → `passes with a naming note on a baselined pair, running live`
- S9 → `blocks with a prune notice on a stale entry in notify mode`

All in `tests/harness.test.ts`.

## Running

```bash
npm run bench                # build, then run once and compare
npm run bench -- --rebase    # 5 runs per scenario, rewrite baseline.json
npm run bench -- --no-build  # CI path (validate already built dist/)
```

`bench/run.mjs` measures the **built** `dist/` core with stub hosts —
never live tools. `bench/baseline.json` holds per-scenario fixtures,
pinned verdict sequences, observed counts, enforceable thresholds
(observed + 1), and wall-time medians. Rebase is local only; CI reads.

## Production sibling

```bash
node bench/analyze-log.mjs /path/to/plugin.log
```

JSON document to stdout (sessions, per-session blocks, block
distribution, outliers, totals including a `baselined` count of
acceptance-note passes) for trending and diffing; human summary
to stderr. Run after each release and monthly; compare against CI
scenario numbers. A production shape with no matching scenario is a
gap — add the scenario. Logs never enter CI or the repo.
