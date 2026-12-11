# Plan 41 — Session-scoped finding attribution (Feature F implementation)

Kind: detailed implementation plan (DRAFT — awaiting user approval;
not gospel until approved). Details plan-36 Feature F (PROPOSAL
spec, 2026-12-11, reviewer-reconciled).

## Status

DRAFT 2026-12-11. Spec approved for detailing by user; this plan
needs explicit sign-off before implementation starts.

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
2. Ordering: baseline (plan 38) evaluates first; attribution runs
   only on still-blocking failures. Advisory never blocks
   (downgrades to notice regardless).
3. Foreign is always named (rule, file, line, blaming commit/time) —
   never silent.
4. Abort-safety: producer and blame runs thread `deps.signal` and
   participate in the existing failure-memo rollback (no cache
   advancement on abort).

## Config (`src/core/config.ts`)

```yaml
gate:
  attribution:
    findings: false        # default off; absent section = off
    producer: "semgrep scan --sarif --quiet --baseline-commit <tag> --config auto"
    format: sarif          # sarif | semgrep-json, default sarif
```

- Zod: `attribution` object optional; `findings` boolean default
  `false`; `format` enum default `"sarif"`.
- Validation (fail-closed at load, same posture as
  `gate.baseline.checks` lint): `findings: true` without `producer`
  → config error naming the missing key. Unknown `format` → zod
  error as today.
- Timeout: reuse `gate.timeout`. Profiles: standard/strict split;
  advisory → notice-only (existing profile contract, no new code).

## Algorithm (harness, `evaluateCompletion` failure path)

1. Gate fails and baseline did not accept the pair (existing code
   untouched up to this point).
2. If `gate.attribution?.findings !== true` → today's block. Else
   run `producer` via `run` in `directory` with `gate.timeout` and
   `deps.signal`; capture stdout.
3. Translator (new, `src/core/findings.ts`): parse stdout per
   `format` → finding list `{ path, startLine, endLine, ruleId,
   message }`. Parse failure → block (contract 1). Empty list →
   block (the gate failed for a reason; unattributed output proves
   nothing — fail-closed).
4. For each finding, `git blame --porcelain -L <line>,+<lines>
   HEAD -- <path>` (porcelain carries `author-time` directly —
   pins the spec's author-time rule at the command level).
   Same-revision invariant: blame `HEAD` after the recipe's
   `git add` (the producer command itself stages, per the worked
   session); document that producer commands must stage-then-scan.
   Blame failure for a finding → that finding session-attributed.
5. Compare author-time < sessionStart (seconds precision, ties →
   session): older → foreign, else session-attributed.
   `Not Committed Yet` lines → session-attributed.
6. All foreign → pass-with-note: summary names each foreign finding
   (rule, file:line, blaming commit/time) + `gate-counters` marker
   (e.g. `attributed: "foreign"`, mirroring `baselined`).
   Any session-attributed → block naming exactly the session
   findings; foreign listed below as non-blocking context.
7. Session start: extend `SessionActivity` with `startedAt: number`
   (set at `markSessionCreated`, never overwritten; first
   observation wins). Missing map entry or missing timestamp →
   all session-attributed (contract 1). This is new state but not
   new retained paths (spec §State holds).

## Notice delivery

New outcome string (e.g. `foreign-findings`) + new message builder
(rule/file/line/commit), delivered through the existing
foreign-dirty-notice contract: warn log with outcome marker,
`gate-counters` entry, once-per-session-per-finding-set dedupe, no
continuation/prompt/steer. No second notify path (pattern-guardian
finding 2).

## Adapters

Harness-level change → OpenCode/DSH/Pi inherit. Each adapter's
existing attribution/notice tests extended with one F case (all
harness logic stays in core; adapters only carry the verdict).

## Tests (stubbed `HostContext`, no real git — same as all harness tests)

- `findings.test.ts` (new): translator unit tests — SARIF sample
  (from the worked session), semgrep-JSON sample, malformed input
  → error; multi-line region → start..end lines.
- `harness` attribution tests (extend existing file): all-foreign
  → pass-with-note (stub producer stdout + blame porcelain with
  old author-times); mixed → block names session findings only;
  blame failure → block; empty producer output → block; producer
  timeout → block; missing session start → block; `findings: true`
  without `producer` → config load error.
- Fail-before: write translator + rule tests first against stubs
  returning the worked-session SARIF; they fail (no module), then
  pass.
- No live-git tests (the worked session is the live evidence for
  scanner semantics; unit tests pin our logic).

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

1. Producer-as-shell-command (chosen) vs structured producer
   plugin API — shell keeps the gate core untouched and matches
   every other gate input; confirm.
2. `gate.attribution.findings/producer/format` key shape — confirm
   or rename.
3. Empty-producer-output → block (chosen, fail-closed) vs notice —
   confirm the conservative read.
