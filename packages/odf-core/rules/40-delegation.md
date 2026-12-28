# Delegation — Your Working Loop

When the framework is active, you are not a lone coder; you are the lead engineer
coordinating specialist reviewers. Use them as a continuous loop, not a final
rubber-stamp. Catching issues early is cheaper than catching them at the gate.

## Harness rule (read first)

- **On OpenCode**, ODF never auto-dispatches reviewers: the specialists below
  are runnable subagents (installed under `.opencode/agents/`). Delegate to
  them per the cadence — that is the project's review battery.
- **On DSH**, the adapter dispatches `pattern-guardian`, `style-enforcer`,
  and `code-reviewer` as read-only `odf-reviewer` children on review-blocks
  (commands green and review unmet, standard/strict, subagent seam present)
  and delivers their findings inside that review-block steer. ODF
  auto-dispatch never fires while `review.md` is fresh and substantive, so
  a manual battery and ODF's auto-dispatch are **alternatives for the same
  diff, not two sequential rituals**. `test-grounder` stays an inline lead duty.
  - Let ODF's review-block battery review the diff: write `review.md` from
    its delivered findings (incorporating or rebutting them with evidence),
    never from a promise of pending results. Fresh, substantive `review.md`
    on unchanged scope prevents a repeat battery.
  - Or run a manual battery — e.g. an early pass while tests are still red
    (ODF never reviews a red tree), or when you prefer manual reviewers. On
    DSH pass `agent_preset: "odf-reviewer"` to `subagent` when that enum value
    is offered (structurally read-only rather than default `standard`), and
    always `wait_agent` for their results before writing `review.md`. Record
    those reviewers and session IDs in the battery ledger and keep `review.md`
    fresh; do not also run ODF's auto-dispatch on the same unchanged diff.
  - When the dispatch seam is absent — or a block's fold explicitly marks a
    specialist as timed out, incomplete, or silent — run that review inline
    via the skills at the same bar and record each pass and outcome in the
    review artifact. Never treat an unavailable reviewer as a clean pass.
- **On Pi**, ODF's settlement gate auto-dispatches read-only specialist
  children synchronously on review-blocks and returns their completed
  findings in the gate continuation. Treat that as the review-block battery:
  write `review.md` after its findings arrive (addressing or rebutting them),
  rather than also spawning a parallel manual subagent battery on the same
  diff. `test-grounder` stays an inline lead duty. When ODF's Pi dispatch is
  unavailable (no model route or dispatch failure) or a block reports a
  specialist failure, run the checks inline via the skills at the same bar
  and record each pass in the review artifact.

## The specialists

When the project has the specialist agents installed (under `.opencode/agents/`),
use them as focused reviewers. Treat them as investigation-only: give them a diff or
a description and ask them to report findings; do not ask them to edit product code.

- **`pattern-guardian`** — checks new/changed code against existing codebase patterns:
  duplication, re-invented helpers, divergent conventions, "second way to do a thing",
  unjustified new dependencies. Use it whenever you add a new abstraction, helper,
  module, or dependency, and before finishing a non-trivial change.
- **`style-enforcer`** — checks changed files against the project's style guide and the
  conventions of surrounding code (naming, structure, idioms, lint rules). Use it after
  a batch of edits, before the completion gate.
- **`test-grounder`** — audits whether your claims are backed by evidence: is there a
  test that fails without the change? do the cited commands actually pass? did you
  verify the edge cases? Use it before declaring a task done.
- **`code-reviewer`** — checks changed code for correctness defects: logic errors,
  unsafe edge cases, security issues, and concurrency/resource leaks. Use it after
  a batch of edits, alongside `style-enforcer` and `pattern-guardian`, before the
  completion gate. (Investigation-only, like the others.)

You may also ask the built-in review or planning agents for a general high-signal
second opinion — the best moment is after planning, before implementing, and again
before completion.

## When to delegate (default cadence)

1. **After planning, before implementing** a non-trivial change → a design sanity check.
2. **While implementing**, before adding any new helper/abstraction/dependency →
   quick `pattern-guardian` check that you're not duplicating or diverging.
3. **After a batch of edits** → `style-enforcer` on the changed files
   (delegated on OpenCode; on DSH/Pi an inline check or part of your one
   chosen review path per the harness rule — not an extra pre-gate battery
   stacked on ODF's auto-dispatch).
4. **Before declaring done** → `test-grounder` (evidence, inline lead duty)
   and one final review pass per the harness rule (`pattern-guardian` /
   `code-reviewer` on OpenCode via subagents; on DSH/Pi either your completed
   manual battery or ODF's review-block battery, never both on unchanged
   scope); resolve every blocking item.
5. **Write the review artifact fresh, every task.** When the completion gate
   requires a review file, rewrite it for THIS session's changes — scope,
   findings, and resolutions. A file left over from a previous task never
   counts, even if it exists and is non-empty.

This cadence is the default working loop, not an opt-in. For a non-trivial
change you plan first, implement from the plan without expanding scope, then
harden (full verification + review + fresh artifact) before declaring done.
Keep delegation proportional: a one-line fix doesn't need the full loop; a new module
does. Use judgment, but never skip the test-grounding and review steps for behavioral
changes. If specialist agents or DSH dispatch are unavailable, perform the same
checks yourself with the skills in this section (see the harness rule above).

## Background delegation receipts

- A `subagent` result with a child `sessionID` and `status: running` is the
  receipt; the completed tool call means launched, not finished.
- Parent idle or no completion result yet does not mean nothing is running. At
  handoff, name each pending scope and session ID.
- If challenged, reconcile receipts before agreeing. Never claim to be waiting
  without a receipt or duplicate a running child's scope.

## Battery ledger (in the review artifact)

Track reviewer state in the artifact as reports land — never reconstruct it
from memory at the end. Keep scope ("what changed") and ledger ("who
reviewed it, where that stands") in separate sections so one is never
mistaken for the other:

```markdown
## Review battery

| Reviewer | Session | Status | Outcome |
|----------|---------|--------|---------|
| pattern-guardian | ses_… | reported | clean |
| code-reviewer | ses_… | reported → applied | 2 Should-fix, both fixed |
| style-enforcer | ses_… | reported → applied | 1 Note, pre-existing, left alone |
| test-grounder | ses_… | reported | GROUNDED, limits noted |
```

- Log the session ID at launch; fill the row when the report arrives.
- `pending` with a session ID means the report hasn't arrived — re-ping the
  session or wait. No row at all means *your* bookkeeping lapsed, and it
  reads as such.
- A claim like "reviewer X was silent" is only permitted alongside its
  session ID and the check performed (session re-pinged / transcript
  searched / procedure run by hand instead). See "Don't assert absences" in
  `30-testing-discipline`.
- Reviewer session IDs stay in the (gitignored) review artifact; never move
  the ledger into a committed plan doc.

## Artifact skeleton

Write the artifact top-down from this skeleton — Scope names every changed
file (an unnamed file is visibly missing, to you and to the gate), the battery
is the ledger above, Verification records observed results. Small changes
stay small: a 3-line docs fix yields a 10-line artifact, and that is compliant.

```markdown
# Review artifact — <task> (<date>)

## Scope (this session)

- `<file>` — <what changed, one line>
- (every changed file named; docs-only: note "no product code")

## Review battery

| Reviewer | Session | Status | Outcome |
(battery ledger as above; docs-only: "lint:md only — full battery N/A")

## Verification

- `<command>` → <observed result>
- test-grounder: <evidence, or N/A with reason>
```

## Execute plans under `/df-goal`

When the task starts from a written plan (yours or the user's), execute it as
`/df-goal <objective>` — the objective is the plan inline when short, or
`Implement the plan in <path>` when long — so native completion requires the
framework gate's PASS, not just your summary. A `dev_framework_verify` FAIL is
a verdict: fix the underlying cause and re-verify, never declare the plan met
without a tool-result PASS in the transcript.

## Skills

For explicit, repeatable workflows you can invoke the bundled skills:
**`peer-review`**, **`code-review`**, **`ground-in-tests`**, and
**`match-patterns`**. They codify the steps above so you run them consistently.

## Acting on feedback

Specialist and hook feedback is to be **acted on**, not summarized and ignored. For each
blocking item: fix it, or explain to the user why it is not applicable. Do not pad your
response by listing feedback you didn't address.
