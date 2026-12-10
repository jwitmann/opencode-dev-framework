# Plan 40 — Findings-block implementation (Feature B gospel)

`APPROVED` — 2026-12-10 (user "go ahead"; gospel from rev 1, rev 3 approved with the `findings_budget` knob folded in). Implements the Feature B resolved design in
`docs/plans/36-loop-quality-program.md` (both sign-offs `[DECIDED
2026-12-10]`). Approval makes it gospel: implement exactly, no deviation
without re-approval.

## 1. What ships

A `Findings (N blocking):` trailer appended to the inspection summary
whenever at least one blocking reason exists: one row per blocking reason
from held fields only, capped at the configured budget (default 10 rows)
with an overflow line, plus a `Rerun:` line under the single-failure rule. One row renderer plus one
mechanical append helper serve all three non-pass inspection returns (main
path, deferred review-first, stale-cache hit — §2.3). Policy, `/df-verify`,
the TUI, and stand-down summaries inherit it with zero changes (they all
consume the policy-level `summary`, itself built from `inspection.summary`
verbatim — verified: `commands.ts:78`, `tui.tsx:142`, `harness.ts:2014`
with stand-down embeds at 2062 and 2112).

## 2. Production changes

### 2.1 `src/core/gate.ts` — extract `describeStepOutcome`

Extract the per-step phrase from `summarizeGate` (lines 443–457) into:

```ts
export function describeStepOutcome(step: GateStep): string
```

returning exactly today's phrases (`skipped (${reason ?? "unknown reason"})`,
`no result`, `timed out`, `passed`, `failed (exit N)`). `summarizeGate` maps
`` `${step.name}: ${describeStepOutcome(step)}` `` — byte-identical output,
guaranteed by the new phrase-table test (§3 item 12, exact `toBe` per
phrase, written fail-before), not by the existing fragment assertions
(`gate.test.ts` uses `toContain` — the shape-blind style Feature C diagnoses).

### 2.2 `src/core/harness.ts` — `renderFindings`

```ts
export interface FindingsInput {
  report: GateReport; // the effectiveReport (stability step included when unstable)
  reviewState: ReviewState;
  reviewMissing: boolean;
  uncovered: string[]; // from reviewAssessment.uncovered
  preflightOpen: boolean;
  preflightTasks: string[]; // config.preflight
  weakenings: string[];
  budget: number; // from config.gate.findings_budget (always resolved, §2.4)
}

/** Maximum uncovered files named in one review row (mirrors MAX_LINT_BLOCK_LINES = 5). */
export const MAX_UNCOVERED_PER_ROW = 5;

export function renderFindings(input: FindingsInput): string

/**
 * Mechanical trailer join (not a second renderer — rows come only from
 * `renderFindings`): `findings === ""` returns the summary untouched.
 */
export function appendFindingsBlock(summary: string, findings: string): string
```

`renderFindings` assumes non-cancelled input: a cancelled report carries no
verdict, so rows are never computed for one (no call site invokes it on the
cancelled early-return). Zero rows → return `""` (no header, no rerun).

Row grammar (exact; row order gate → preflight → review → weakened —
[DECIDED 2026-12-10: new in this plan, not a plan-36 transcription.
Branch-chain order for gate/preflight/review (the order the inspection
reasons at `harness.ts:1496–1506`); weakened last as the ambient contract
condition, its narrative lead already fronting the summary while rows close
with context]):

- Gate, in `failedSteps` order: `` `- [gate] ${step.name} ${describeStepOutcome(step)}` ``.
  Skipped steps never render (`failedSteps` excludes them by construction,
  `gate.ts:426–428`). The stability step needs no special case: it renders
  as `- [gate] stability no result` through the shared helper. A member
  that is skipped or whose result is a clean pass is skipped defensively —
  a non-failure never renders as blocking, regardless of what the caller
  placed in `failedSteps`. On the unstable path rows render from the stale
  evidence alongside the stability row; the stability row marks the evidence
  as such — the call to action remains retry-the-gate (`staleSummary`), rows
  are the last-seen pointer.
- Preflight, config order, only when `preflightOpen`:
  `` `- [preflight] ${task} not recorded` ``.
- Review, at most one row, only when `reviewMissing`:
  `` `- [review] artifact ${reviewState}` `` plus, when `uncovered` is
  non-empty, `` ` — uncovered: ${shown.join(", ")}${overflow}` `` with
  `shown` = first 5 and `overflow` = `` ` (+${uncovered.length - 5} more)` ``.
- Weakened, given order: `` `- [weakened] ${w}` ``.

Block shape:

```text
Findings (N blocking):
<row×min(N,budget)>
[- +M more (see full text above)]
[Rerun: <command argv>]
```

- `N` = total rows before the cut, no singular special-case (`Findings
  (1 blocking):`). Shown = first `budget` rows; `M = N - budget`,
  rendered only when `N > budget`.
  The upward pointer is honest: every source message lists its full content
  uncapped above the trailer (`summarizeGate` all steps, `preflightOpenMessage`
  all tasks, `weakeningSection` all strings, `freshnessProblems` all uncovered
  — verified 2026-12-10).
- `Rerun: ${command.join(" ")}` (argv display precedent: `run-hooks.ts:373`)
  rendered iff ALL hold: the gate is the sole reason (`report.ran &&
  !report.ok`, `!reviewMissing`, `!preflightOpen`, `weakenings` empty),
  exactly one failed step, and that step carries a concrete command
  (`command !== undefined` and no token contains `{files}`, `{file}`, or
  `{dir}` — the only substitution tokens the codebase defines). The unstable
  path can never emit it: the stability step is a second failed step or, when
  alone, command-less.
- Zero rows → return `""` (no header, no rerun). The cancelled/disabled
  early-returns keep their literal summaries without calling it; the
  foreign-dirty notice path likewise never renders rows (plan 36: notices
  never render rows — verified the path returns its message untouched).

### 2.3 Call sites (all three non-pass inspection returns)

The trailer applies at every non-pass return, via `appendFindingsBlock` —
not only the main assembly. Per site:

1. Main path (`harness.ts:1496–1507`): build the `FindingsInput` from
   `effectiveReport`, `reviewState`, `reviewMissing`,
   `reviewAssessment.uncovered`, `preflightOpen`, `config.preflight`,
   `weakenings`, and replace the assembly with:

   ```ts
   const findings = renderFindings({
     report: effectiveReport,
     reviewState,
     reviewMissing,
     uncovered: reviewAssessment.uncovered,
     preflightOpen,
     preflightTasks: config.preflight,
     weakenings,
     budget: config.gate.findings_budget,
   });
   const summary = appendFindingsBlock(
     `${weakened ? `${weakeningSection(weakenings)}\n\n` : ""}${baseSummary}`,
     findings,
   );
   ```

   Byte-identical to today when findings are absent.
2. Deferred review-first (`harness.ts:1045–1056`): wrap the assembled
   summary — `summary = appendFindingsBlock(summary, renderFindings({
   report: { ran: false, reason: "deferred: review unmet", steps: [],
   ok: false, failedSteps: [] }, reviewState: assessment.state,
   reviewMissing: true, uncovered: assessment.uncovered, preflightOpen:
   false, preflightTasks: [], weakenings, budget:
   config.gate.findings_budget }))`. Yields exactly the review row
   (+ weakened rows if weakened); never a `Rerun` (`ran: false`).
3. Stale-cache hit (`harness.ts:1383–1395`): `summary =
   appendFindingsBlock(staleSummary, renderFindings({ report: { ran: true,
   steps: [stabilityStep], ok: false, failedSteps: [stabilityStep] },
   reviewState: "present", reviewMissing: false, uncovered: [],
   preflightOpen: false, preflightTasks: [], weakenings, budget:
   config.gate.findings_budget }))`. Yields
   `- [gate] stability no result` (+ weakened rows if weakened); never a
   `Rerun` (command-less step). `uncovered: []` is correct here: the review
   row is gated on `reviewMissing`, which is false on this path.

No other call-site changes: advisory inherits via `inspection.summary`,
policy via line 2014, verify/TUI/stand-down verbatim as verified above.
`failureSignature` is untouched — rows derive from the same inputs and never
affect no-progress identity.

### 2.4 Config surface (`gate.findings_budget`)

- `types.ts` `GateConfig`, after `max_blocks`: `/** Finding rows before
  the overflow line (default 10). */ findings_budget: number;`
  (`Config.gate` is `Partial<GateConfig>`, so the input stays optional —
  one type change).
- `config.ts` schema, after the `max_blocks` line:
  `findings_budget: z.number().int().positive().optional(),`
  (mirrors `max_blocks` exactly; 0/negative/fractional/non-numeric reject
  at load, fail-closed like every other gate key).
- Resolved (`raw.gate?.max_blocks ?? 3` precedent, inline literal):
  `findings_budget: raw.gate?.findings_budget ?? 10,` — the decided
  default lives here; no harness-side default constant.
- Flat shape: `case "gate_findings_budget": gate.findings_budget =
  toNumber(value);` plus the `FLAT_ONLY_KEYS` entry.
- `installer.ts` scaffold, after `max_blocks: 3` (commented — opt-in,
  default already 10):

  ```yaml
  # Optional: finding rows before the overflow line (default 10).
  # findings_budget: 10
  ```

- `docs/user/configuration.md`: commented reference entry under `gate:`
  with the flat-key equivalent, following the `ignore:` entry pattern.

## 3. Tests (fail-before, then green)

Unit (`tests/findings.test.ts`, pure `renderFindings`, no run stub):

1. Gate-only single failure → exact block including `Rerun: npm test`;
   pins the N=1 header literally (`Findings (1 blocking):`).
1. Gate + review input re-rendered under the decided grammar (header
   `Findings (2 blocking):`, two rows, NO `Rerun` — the plan-36 sketch
   example predates the narrowing and violates it on all three points;
   see §6; doubles as the `!reviewMissing` negative case).
1. `lint:src/a.ts failed (exit 1)` — the headline per-file case.
1. Multi-failure → no `Rerun` line.
1. Command containing `{files}` → no `Rerun` line (defensive guard;
   substitution is total at execution, so the reachable suppressors are
   multi-failure and command-absence).
1. Stability step → `- [gate] stability no result`, no `Rerun`.
1. Review states `missing` (no uncovered suffix) and `stale` (suffix),
   each with NO `Rerun`; 7 uncovered files → 5 named + `(+2 more)`.
1. Preflight two tasks → two rows, config order, no `Rerun`.
1. Weakened two strings → two rows, no `Rerun`.
1. 12 findings → header `Findings (12 blocking):`, 10 rows,
   `- +2 more (see full text above)`.
1. Boundaries: exactly 10 findings → no overflow line; 11 findings →
   `- +1 more (see full text above)`.
1. `ran: false` + review-missing → review row, no `Rerun` (the deferred
   shape at unit level).
1. Skipped step never renders; a `failedSteps` member with a clean-pass
   result is skipped defensively; empty input → `""`.
1. `describeStepOutcome` phrase table in `tests/gate.test.ts`: exact `toBe`
   per phrase (all five) — this test, not the existing fragments, carries
   the byte-identity guarantee; written fail-before like the rest.
1. `config.test.ts`: default resolves to 10; custom value honored;
   0, negative, fractional, and non-numeric rejected at load; flat key
   `gate_findings_budget` mapped.
1. Budget honored: budget 3 with 5 findings → header `Findings
   (5 blocking):`, 3 rows, `- +2 more (see full text above)`.
1. `installer.test.ts`: init scaffold contains the commented
   `findings_budget` lines.

Integration (stubbed run, existing conventions):

1. `harness.test.ts`: weakened + gate-failed inspection → summary order is
   lead, base, findings trailer.
1. `commands.test.ts`: `verifyGate` FAIL summary contains the block verbatim
   (inheritance proof).
1. Deferred review-first block carries the review row and no `Rerun`.
1. Stale-cache-hit block carries `- [gate] stability no result` and no `Rerun`.

Goldens (plan-39 mechanism, `tests/snapshot.ts` `expectGolden`):

1. `harness/findings-gate-review.txt` (gate + review, no rerun),
   `harness/findings-rerun.txt` (single failure + rerun),
   `harness/findings-overflow.txt` (12 findings).
    Division of labor per the entailment rule: goldens pin full-block shape
    (header/overflow/row grammar); unit tests pin branch predicates (rerun
    absence, skip absence, empty string) that a golden cannot express.
    No fragment `toContain` duplicated where the golden entails it.

Bench: no new scenario (bench measures gate overhead, not summary text).
Full bench must stay 9/9; an exact-match assertion broken by the intended
trailer is updated to the new text, never weakened.

## 4. Verification

Fail-before run (every unit + integration test fails on the unmodified
tree for the missing feature, not fixture bugs — check failure text),
fixtures blessed with `vitest -u` and each reviewed line-by-line before
counting as pass (plan-39 discipline), implement, then: `npm run
check` (+`check:fix`), `lint:md`, `lint:dup`, `typecheck`, `test`, `build`,
bench 9/9. Battery (pattern-guardian, style-enforcer, code-reviewer,
test-grounder) on the increment; fresh `.dev-framework/review.md`; commit
locally, never push.

## 5. Exclusions (restated from plan 36)

## 6. Sketch-example correction (plan 36, applied with this plan)

The plan-36 illustration predates the narrowing and violates the decided
grammar three ways (header says 3 with two rows shown; `Rerun` alongside a
review reason). Corrected to:

```text
Findings (2 blocking):
- [gate] lint:src/a.ts failed (exit 1)
- [review] artifact stale — uncovered: src/b.ts
```

(no `Rerun` — the review reason makes it non-gate-only). Single-failure
rerun is covered by test 1 and `findings-rerun.txt`, not by this example.

No TUI changes, no config knob, no per-line lint parsing, no
`{files}`-reconstruction inference, no structured-span translator (Phase 2
parked), no `failureSignature` change. The lint-tail precedent
(`(findings omitted for N more files: …)`, `lint.ts:450`) was considered
for the overflow line and deliberately not followed: the lint tail names
files because under `standard` it is the only place the model learns them;
findings content is always fully present above, so names would duplicate.
