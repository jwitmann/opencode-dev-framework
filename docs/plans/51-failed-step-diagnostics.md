# 51 — Honest failed-step reporting and bounded output capture

**Kind:** detailed implementation plan. **Status:** IMPLEMENTED (2026-12-14).
Behaviour change: gate blocks only, never a config key, never a verdict change.

## Why

A failing gate step reached the agent as `test: failed (exit 1)` and nothing else.
Two problems fell out of that during the plan-50 follow-up:

1. **The message could be false.** `host.ts` resolves a signal death as
   `exitCode: code ?? 1`, so a child killed by SIGTERM was reported as a failing
   run. Observed 2026-12-14: the same tree and command returned FAIL twice
   (`test: failed (exit 1)`) and PASS once, with three plugin (re)loads in the
   runtime log between the failing calls. The agent then hunts a test failure that
   never happened.
2. **The block carried no diagnosis.** The exit code is the only signal, so
   diagnosing meant re-running the suite by hand — and a non-reproducing failure
   (a killed child, a flaky test) could not be diagnosed at all.

## What

- `CommandResult.signal` records the killing signal (`host.ts`), so a signal death
  is distinguishable from an exit. Core `runCommand` and DSH both populate it (DSH
  already received `signal` in its `done` outcome); Pi cannot — its host reports
  `128 + signum` in the exit code and no name, so it says `failed (exit 143)`
  rather than guessing a signal.
- `describeStepOutcome` phrases it honestly: `failed (killed by SIGTERM — no
  completed run)`, leaving `timed out`/`passed`/`failed (exit N)` as they were.
  `GateStep.outputPath` appends `— output: <path>`.
- New `gate-output.ts`: failed steps (`commands.*`, `acceptance.*`, per-file
  lint — the exclusion is attribution only) write a bounded tail (last 8000 chars, with a bounded command header) to
  `.dev-framework/gate-output/<run>/<step>-<hash>.log`, with a header naming the
  step, command, and verdict. The harness stamps `outputPath` on the returned
  report; the block names the file.
- **One run directory per failing evaluation**, pruned by age (an hour) on the next
  failing evaluation. A fixed path would let two concurrent evaluations (two
  sessions, or a manual verify beside an idle gate) delete each other's
  just-stamped file, and would let an old block's pointer show a newer run's text. A
  run-scoped path is immutable evidence for the evaluation that named it, so no
  evaluation needs to clear another's files; pruning never removes the caller's own
  run, so a clock jump cannot expire the files it just wrote.
- The step-name hash disambiguates lossy sanitization (`src/my file.ts` and
  `src/my-file.ts` collapse to one stem) and bounds the file name under
  `ENAMETOOLONG`.

## Invariants (the anti-escape rules)

- **A verdict never reads the phrase.** `exitCode !== 0` fails the step whether it
  exited, timed out, or was killed. `describeStepOutcome` is presentation only, and
  the suite pins that a SIGTERM result still blocks. Making a killed check
  non-blocking would let SIGTERM become a way to pass the gate.
- **No attribution output capture.** A scanner's stdout is finding evidence; the
  sanitized formats govern its carriage, so copying it to a framework file would
  route around that contract. The exclusion lives inside `gate-output.ts`
  (`isAttributionStepName`), not in caller discipline, and a harness-level test
  drives a failing attribution step through `evaluateCompletion` to prove no file
  is written.
- **The captured report is a copy.** The failure memo stores step objects; a path
  stamped onto them after storage would name a file a later run prunes. Capture
  returns a new report and never mutates its input.
- **Diagnostics never decide.** A failed write (read-only tree, full disk) is
  swallowed: the step still fails on its own result, and no path is stamped.
- **Attribution refuses a killed producer.** The same synthesized `1` reaches
  the companion's evaluator, where `1` is the producers' "findings present"
  code — so a signal-killed producer would be attributed from partial output and
  could clear a session finding. `signal` is the discriminator; the evaluator
  throws `AttributionError` rather than attributing (pinned in
  `packages/odf-attribution/tests/evaluator.test.ts`).

## Deliberate non-goals

- **No `evidence:` config axis.** Where a producer's evidence policy lives stays a
  `format` key (`sarif-sanitized`). A separate axis silently ignores a flag when a
  translator forgets to honour it; a sibling key fails closed at load ("unknown
  findings format"). If a third mode ever lands, the answer is per-translator
  declared modes with load-time validation, not a free-form knob.
- No retention/history of tails, no tail in the block text itself (keeps transcripts
  small; the file is named instead). Runs older than an hour are pruned; nothing
  keeps a build of them.
