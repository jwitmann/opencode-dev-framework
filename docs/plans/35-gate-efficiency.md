# Plan 35 — Gate trigger/verification efficiency (week-49 log review)

## 1. Evidence (2026-12-03 → 2026-12-10, real `ses_*` sessions only)

Source: `~/.local/share/opencode-dev-framework/opencode-dev-framework.log{,.1}`
(37k lines, Dec 2–10). Test fixtures (`net-s1`, `blocked-s1`, …) dominate raw
counts (~80% of `gate-counters`); all numbers below exclude them.

- 68 real-session continuations (model turns). Top: `ses_dbbc66` 28, `ses_daba62` 9.
- `ses_dbbc66` (animeRSS, Dec 5): 28 stale-review blocks in 2h, then max-blocks
  standdown, then 15+ re-blocks on the same dirt. Only 1 command failure in the
  whole timeline — the other 27 blocks were review-staleness, each with zero
  commands (review-first deferral works; the cost is turns, not compute).
- `ses_da1ca96a`: 3 max-blocks standdowns + repeated identical command failures
  on an unchanged tree. The stuck check runs *after* commands, so every repeat
  burns a full typecheck/test cycle before standing down.
- 203 clean-tree skips, 20 pass-cache hits, 26 live foreign-dirt notices
  (plan 34 working: read-only sessions no longer blocked).
- Review-stale churn with ongoing edits is inherent, not gate waste: every
  `ses_dbbc66` continuation followed genuine new edits. No safe gate-side
  reduction exists there — suppressing would weaken review. Not in scope.

## 2. Hygiene first (log-only, zero behavior change)

1. **Add `sessionID` to `gate-counters` extras** (`harness.ts` `emitCounters`;
   `deps.sessionID` is already in scope). The notice path shares the emitter,
   so both are covered. Existing tests use `toMatchObject` — additive is safe.
2. **Stop test runs polluting the production log.** Per-test setups log
   thousands of lines (`registered experimental.idle hook`, `constitution
   injected`, …) into the live user log because `OPENCODE_DEV_FRAMEWORK_LOG_FILE`
   is unset under vitest. Set it to empty (documented file-logging-off) in the
   `test` script.
3. **Drop the permission-allow no-op log** (the null-verdict early-return in
   the `permission.evaluate` hook, `opencode/index.ts`: the
   `(no guardrail verdict; engine default wins)` debug line). Hundreds of
   lines per session, zero information (the host already logs
   the call; the line only says "engine default wins"). Deny/warn paths keep
   their logs untouched.

## 3. Finding 1 — standdown memory (save turns + compute)

Today a standdown clears block counts and tracker files, so the next idle
rediscovers the same dirt and re-blocks from 1 (`ses_dbbc66`: 15+ refires;
`ses_da1ca96a`: 3 standdowns on one tree).

- On standdown (both stuck and max-blocks paths), record the content
  fingerprint (`passCacheKey`: file contents + config + review artifact) in the
  session's stuck snapshot (new optional `stoodDownKey`/`reuses` fields;
  `asSnapshot` accepts old entries as not-stood-down).
- At the next evaluation start (blocking path only — memories are only ever
  recorded there), recompute the fingerprint from tracker + one git read. On
  match with suppressions remaining, return the recorded standdown silently:
  no inspection, no commands, no continuation, no counter line (precedent:
  skipped inspections emit nothing, `harness.ts:1471`).
- Any fingerprint mismatch (edits, config change, review rewrite) invalidates
  and proceeds normally; the normal path overwrites the snapshot without the
  key, so a confirmed failure starts a new suppression cycle.
- Cap: at most 2 consecutive reuses, then a forced full re-run (flaky
  commands could otherwise delay a pass indefinitely). The verdict while
  suppressed is unchanged ("still unmet, already reported"), so correctness is
  untouched — only redundant work disappears.

## 4. Finding 2 — fail-cache (save compute, keep every verdict)

Today consecutive identical command failures re-execute the full suite every
idle (`ses_da1ca96a`). The verdict never changes; only the cost repeats.

As built: a single failure-memo slot on the session state (pass-cache
precedent — the key is a content fingerprint, so replays are tree-identical
by construction and safe to share). No per-session map, no adapter changes
beyond state init, no cleanup: the slot is memory-only and a restart fails
safe to a live re-run.

- inspectCompletion consults the memo just before `runGate` (reusing the
  already-computed pass fingerprint, so an identical tree is hashed once).
  On a fingerprint match with replays remaining, it replays a copy of the
  recorded report: identical verdict, summary, and reason — only the process
  spawns disappear. A replay never re-records (that would reset the budget).
- After a live run: failures record (fingerprint + report, budget reset);
  passes clear the memo (a memoized failure must never survive the live run
  that disproves it).
- Budget: at most 2 consecutive replays, then a forced live re-run, so flaky
  commands can still flip to pass. Any content/config/review change misses.
- Automatic blocking path only (`evaluateCompletion` forwards the memo iff
  `block_on_failure`). Advisory and manual `/df-verify` always run live —
  their contracts promise it.
- Observability: replayed evaluations carry `replayed: true` in
  `gate-counters` (additive; the `cache` field keeps its pass-cache meaning).

## 5. Side-effect analysis (what must NOT change)

- Verdicts: identical trees get byte-identical verdicts, summaries, reasons,
  and block counts. Both mechanisms only skip re-execution, never alter a
  decision. Fail-before tests assert verdict equality with/without suppression.
- Pass-cache semantics untouched (pass-only; the failure memo is a separate
  slot, never a replayed PASS).
- Tracker semantics untouched (standdown still clears tracker files as today;
  the memory key is computed from tracker + git, so post-clear rediscovery
  matches).
- Cancellation/abort paths: suppression checks happen before inspection and
  respect `isAbortedSignal` like every other early return.
- Storage: the stuck-snapshot shape gains optional fields only; old persisted
  entries validate and behave as today. The failure memo is a memory-only
  session-state slot (same lifecycle as the pass cache).
- Adapter surface: state init only (one field per state-construction site;
  two in Pi — hook template plus per-session factory, mirroring `passCache`);
  all behavior lives in core (`harness.ts` + shared `runCompletion`), so
  DSH/Pi inherit it through the same path with identical semantics.
- Known residuals (fail-closed, self-healing, documented, not fixed): manual
  `/df-verify` passes do not clear the session memo (the memo is unreachable
  from that path; the reuse budget bounds the stale window to two idles).
- Follow-up (fixed 2026-12-10): tracker-only (gitignored) trees never matched
  the standdown memory — the tracker was cleared at standdown and git cannot
  rediscover them, so the check key missed and the empty-tree skip passed a
  still-unmet requirement while clearing the memory. The check now reunites
  the snapshot's file list (which the key is always computed over) with the
  rediscovery before re-fingerprinting — no second persisted list. Any change
  (edit/delete/new file/config/review) still misses into a full evaluation;
  corrupt entries fail closed to missing as before.

## 6. Fail-before tests

1. Standdown then identical idle → silent (no gate commands run — one git
   discovery read plus local file stats still happen — no continuation,
   no new counter line); today it re-blocks.
2. Standdown then edited tree → full evaluation as today.
3. Identical command failure twice → second run executes zero commands but
   returns the identical verdict/reason (summary identical modulo the
   block-count line, which is policy state); today it re-spawns.
4. Memo budget at inspection level: two replays, then a forced live re-run
   that recovers from a cleared flake and clears the memo. (At gate level
   the 3rd identical failure stands down via no-progress as today, then
   standdown memory applies.)
5. Advisory and manual `verifyGate` on an identical tree → commands always
   run (memo bypass).
6. `gate-counters` extras include the evaluating session (and `replayed`
   on memo replays); notice path too.
7. Test run leaves the production log file untouched (verified by
   observation: prod log mtime/size unchanged across a run; not suite-pinned
   since it asserts on ambient environment state).
8. Standdown on a tracker-only (git-silent) tree, then an identical idle →
   silent standdown with zero gate commands (no false pass, memory survives).
9. Same setup, then edit the ignored file through the tracker → memory
   misses, live commands re-run.
10. Same setup, then delete the ignored file through the tracker → deletion
    markers differ from recorded content, memory misses, live re-evaluation.

## 7. Delivery

Hygiene (§2) → Finding 1 (§3) → Finding 2 (§4), each with focused tests then
the full gate (`check`, `lint:md`, `typecheck`, `test`, `build`). Update
`05-implementation-checklist.md` per slice. No adapter, config, or doc-contract
changes: user docs already describe verdicts, not execution counts.
