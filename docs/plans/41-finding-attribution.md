# Plan 41 — Session-scoped finding attribution (Feature F implementation)

Kind: detailed implementation plan (APPROVED 2026-12-11 — user
sign-off "let's do that"; open items 2–3 approved by default,
reopen on objection). Details plan-36 Feature F (PROPOSAL
spec, 2026-12-11, reviewer-reconciled). Plan reviewed 2026-12-11
(code-reviewer + pattern-guardian); all findings reconciled below.

## Status

APPROVED 2026-12-11. Implementation order: translator unit tests
first (fail-before), then ports + harness wiring. Package split
and companion README stay parked until a second consumer or
publishing reason (plan-36 sequencing).

## Goal

On gate failure with attribution enabled, split baseline-scanner
findings into session-attributed (block, naming them) vs foreign
(notice, never block) via `git blame` author-time vs session start.
All-foreign failure → pass-with-note. Mixed → block on session
findings, foreign listed as non-blocking context.

## Non-goals

- No change to verdict semantics when disabled (absent section =
  feature off; default `false`).
- No per-file session tracking; `session-activity` keeps its
  no-paths contract (only a start timestamp is added).
- No SARIF rendering in blocks yet (that is the Phase-2 span
  bridge); F consumes the translator, it does not display spans.
- No author-identity matching, no follow flags, no `-w` (spec-pinned).

## Contracts (must hold)

1. Fail-closed: blame failure, non-git repo, missing/untrustworthy
   session start, producer failure/timeout → today's behavior
   (block). Attribution can only downgrade block → notice when it
   affirmatively proves all blocking findings foreign.
2. Ordering: baseline (plan 38) evaluates first, then the plan-34
   notice precedes F attribution; attribution runs only when
   `gateFailed && !reviewMissing && !preflightOpen && !weakened`
   (mirroring the baseline guard — a foreign-findings pass must
   never waive review/preflight duties) and only on the blocking
   path (`block_on_failure` true; advisory/off never invoke the
   producer — same consultation rule as baseline, no new code).
3. Foreign is always named (rule, file, line, blaming commit/time) —
   never silent.
4. Abort-safety: producer and blame runs thread `deps.signal` and
   participate in the existing failure-memo rollback (no cache
   advancement on abort).

## Config (`src/core/config.ts`, `src/core/types.ts`)

```yaml
gate:
  attribution:
    findings: false        # default off; absent section = off
    # Positioning (user, 2026-12-11): an optional scanner layer,
    # not what makes ODF team-ready — the framework serves teams
    # with no scanner. Add attribution when the gate first blocks
    # on someone else's commit.
    check: "semgrep scan --error --baseline-commit v1.20.0 --config auto"
    producer: "git add -A && semgrep scan --sarif --quiet --baseline-commit v1.20.0 --config auto"
    format: sarif          # sarif | semgrep-json, default sarif
```

One area, one tool, both functions. `check` is the verdict —
it runs as a gate step when attribution is enabled (teams move
the scanner out of `commands.test` instead of declaring it
twice); `producer` is the failure-only structured feed for the
translator. No `step` indirection, no cross-config pointing:
the armed step is known because the check IS the step, and the
pairing sits side by side. A producer without its check is
still dead (attribution only downgrades failures, it never
creates them) — but now that is structurally obvious, since the
two lines live together or the block is absent entirely.

Verdict first (`check`: human output, `--error`, blocks on any
new finding — works standalone), then on failure the producer
re-scans (`--sarif --quiet`) for the translator. Two scans on the
failure path — accepted deliberately: the failure path is rare,
the alternative (one invocation with a SARIF sidecar file) trades
a cheap re-scan for file-path coordination, cleanup, and
scan/blame race surface. The two invocations are independently
understandable and testable, and the producer need not even be
the same tool as the verdict scanner.

- `src/core/types.ts`: `AttributionConfig` interface
  (`findings: boolean`, `check: string`, `producer: string`, `format:
  "sarif" | "semgrep-json"`) + optional
  `GateConfig.attribution`, placed after `baseline`.
- Schema fields stay `.optional()`; defaults live in
  `resolveConfig` as inline literals next to the baseline block
  (`findings: raw.gate?.attribution?.findings ?? false`,
  `format: … ?? "sarif"`; `check`/`producer` required when
  `findings: true`).
- Validation (fail-closed at `resolveConfig`-time throw, next to
  `assertBaselineChecks` — the single choke point):
  `findings: true` without `check` or without `producer` →
  config error naming the missing key.
- Nested-only config (plan-38 precedent): no flat
  `gate_attribution_*` keys; add a test asserting a flat key is
  ignored. No installer scaffold entry (deliberately omitted —
  unlike `findings_budget`, this needs a team-specific producer
  string no scaffold can guess); `configuration.md` entry yes.
- Timeout: reuse the exact `gate.ts` expression (falls back to
  `DEFAULT_GATE_TIMEOUT_SECONDS` when `gate.timeout` is unset —
  never bare `gate.timeout`, which is `undefined` = wait forever).

**Why a separate key (recorded decision).** `producer` is not a
second way to declare a command — raw shell strings through `run`
are how this codebase declares all commands
(`gate.acceptance[].command` precedent). It is a separate key
because `commands.*` cannot express its contract: (1) structured
stdout for machine parsing, not human prose (parsing SARIF out of
mixed test output would be scraping); (2) failure-only timing (a
scan costs seconds–minutes; verdict commands run every idle);
(3) distinct failure semantics (producer failure → block for
*unattributable*, vs verdict failure → block for *failed* —
merging them makes a broken scanner indistinguishable from
findings found).

## Algorithm (harness, `evaluateCompletion` failure path)

1. Gate fails; baseline did not accept the pair; conjunction
   `gateFailed && !reviewMissing && !preflightOpen && !weakened`
   holds; the failure includes the `check` step (the check IS the
   armed step — no other failure can fire the producer, so a
   typecheck failure never triggers a Semgrep scan).
2. Run `producer` via `run` in `directory` with the gate timeout
   expression and `deps.signal`; capture stdout. String→argv via
   `splitCommand` (shell-less, same as every config command —
   no shell, no pipes/redirects/globs); `{files}` and all
   substitution tokens are rejected in `producer` (blame needs
   full-tree scans; `<tag>`-style text is literal user config).
   Exit code is ignored (accept 0 and 1 at minimum) — stdout is
   parsed regardless; producer *failure* is defined as
   spawn-failure / timeout / empty stdout / unparseable stdout,
   any of which → block.
3. Ports first (two-package seam, plan-36 direction): the translator
   and runners live in `src/scanners/semgrep.ts`, implementing core
   ports — `FindingsProducer` (→ finding list) and `BlameRunner`
   (lines → author-times), both declared in `src/core/attribution.ts`
   alongside the pure split rule. The harness programs to the ports
   and never names Semgrep; `src/core/**` never imports from
   `src/scanners/` (enforced by `tests/seams.test.ts` — a unit test
   asserting the import direction, run in the normal suite rather
   than as shell so it holds on every host).
   Parse stdout per `format` → finding list `{ path, startLine,
   endLine, ruleId, message }`. Parse failure or empty list →
   block (the gate failed for a reason; unattributed output proves
   nothing — fail-closed).
4. For each finding, run the injected `BlameRunner`: `git blame
   --porcelain -L <start>,+<lines> -- <path>` against the **worktree** (no
   revision argument — pinned). Rationale: `blame HEAD` reads the
   commit, not the scanned tree — staged-but-uncommitted session
   lines would blame to old commits → foreign → fail-open. The
   worktree blame covers session-committed lines too, so it
   strictly dominates. Porcelain carries `author-time` directly
   (pins the spec's author-time rule at the command level).
   Same-tree guard: stat blamed files at scan time; re-stat before
   blame; changed mtime → that finding session-attributed
   (fail-closed over the scan/blame race — a session edit landing
   between scan and blame could otherwise shift `-L` windows onto
   old foreign lines, the fail-open direction).
5. Compare author-time < sessionStart with seconds precision:
   floor the session start (`Math.floor(startMs/1000)` — floor,
   never round/ceil, which would flip ties); ties → session.
   Older → foreign, else session-attributed. `Not Committed Yet`
   lines → session-attributed.
6. All foreign → pass-with-note through the SAME finalizer
   code path as the baselined pass (shared helper parameterized
   by note text + `extra` marker — not a copied parallel
   implementation; any future change to pass-state ops lands once
   and covers both): tracker file removal, `blockCounts.clear`,
   failure-memo reset, pass-cache invalidation (the tree is still
   red so the cache must not populate), per-await abort checks
   routing through `cancelled()`/`cancelPolicyMutation`,
   `emitCounters` with the extended `extra` param below.
   Summary names each foreign finding (rule, file:line, blaming
   commit/time). Marker: extend the existing `emitCounters`
   `extra` param (`attributed?: true`, set only on the all-foreign
   pass — mixed-case counters stay unchanged, mirroring how
   `baselined?: true` keeps non-baselined lines byte-identical).
   Any session-attributed → block naming exactly the session
   findings; foreign listed below as non-blocking context.
7. Session start: extend `SessionActivity` with `startedAt: number`
   (set at `markSessionCreated`, never overwritten —
   first-observation-wins, mirroring its existing duplicate-never-
   erases semantics). Missing map entry or missing timestamp →
   all session-attributed (contract 1). This is new state but not
   new retained paths (spec §State holds). Plumbing: new
   `CompletionDeps.sessionStartedAt` accessor, populated per
   adapter — OpenCode from the `session.created` boundary;
   DSH/Pi from their session-start boundaries (same
   first-observation-wins). Adapters without a start boundary
   record first observation; until wired, they fail closed
   (missing → block), and the plan must not claim they inherit
   until their wiring tests land.

## Notice delivery

New outcome string `foreign-findings` + new message builder
(rule/file/line/commit), delivered through the existing
foreign-dirty-notice contract (warn log with outcome marker,
`gate-counters` entry, no continuation/prompt/steer) — a new enum
value, not a new notify path. Dedupe reuses the shared
`noticeKeys` map with a namespaced key domain (`attribution:…`
prefix vs the existing path-set keys — one map, two non-colliding
domains, stated explicitly).

## Adapters

Harness-level verdict logic is shared, but startedAt wiring is
per-adapter (step 7): OpenCode, DSH, and Pi each need the
`sessionStartedAt` population plus one wiring test. DSH/Pi are
in scope for this plan, not a follow-up — the §Adapters section
may not claim inheritance until those tests exist.

## Tests (`tests/attribution.test.ts` — new, not `findings.test.ts` which plan 40 owns; `tests/seams.test.ts` — new, import-direction assertion as a unit test rather than shell, same gate)

Translator unit tests (SARIF sample from the worked session,
semgrep-JSON sample, malformed → error, multi-line region →
start..end). Harness integration (stubbed `run` multi-dispatch,
no real git): all-foreign → pass-with-note with state-ops parity
(block counts cleared, tracker files removed, memo cleared,
cache invalidated, counters marker present); mixed → block names
session findings only; blame failure → block; empty producer
output → block; exit-1-with-valid-SARIF → still attributes;
blame argv assertion (no rev, `-L` spans full region, parsed on
author-time); tie → session with floored start; multi-line region
with one session line → session; advisory gate failure →
producer never invoked; second identical idle → silent via
dedupe; `findings: true` without `check`/`producer` → config load error;
flat `gate_attribution_*` key ignored.
Fail-before: canned old/new author-times flipping the verdict
(the genuine fail-before is rule logic, not a missing module).

## Docs

- `docs/user/custom-checks.md`: attribution subsection under the
  Semgrep recipe (setting, producer example, stage-then-scan
  requirement, fail-closed list).
- Plan 36: flip Feature F header from spec to implemented +
  commit hash on landing.

## Verification before done

`npm run check`, `lint:md`, `lint:dup`, `typecheck`, `test`,
`build` (repo gate); fresh `.dev-framework/review.md`; reviewer
battery on the diff (pattern-guardian: no second notify path, no
new retained paths; code-reviewer: blame/time comparison,
abort/rollback participation).

## Open items for sign-off

1. Producer-as-shell-command — confirmed by review
   (`acceptance[].command` precedent); closed unless objected.
2. `gate.attribution.findings/check/producer/format` key shape —
   confirm or rename.
3. Empty-producer-output → block (fail-closed) — confirm the
   conservative read.
