# Plan 44 — Frictionless init (fewer turns, UI-batched questions)

Kind: thinking/direction plan (PROPOSAL). Explores restructuring
the `/df-init` flow so setup costs fewer agent turns and at most one
cheap human round-trip. Evolves freely until the user approves a
detailed shape; implementation stays gated on that approval.

Status 2026-12-11: PROPOSAL — user endorsed the direction
("sounds better", "all about removing frictions") plus batched UI
questions. No implementation started.

Status 2026-12-16: move #3's trial-compare mechanism superseded by
decision — fixed wrapper-first precedence (machine rule, agent override
on the record) instead of trial-run-and-compare (judgment hiding in
code). Shipped as checklist Phase 63. Move #2 verified already-shipped
(Phases 31–32: single trial run, timestamped trials, skill
don't-re-run contract — all pinned by tests on the current tree; see
Phase 64). Just-side brief evidence (`justTargets`/`justRecipes`
mirroring the make fields) is explicitly out of scope — follow-up if
just projects appear. Moves #4–5 stay parked.

## Problem

`/df-init` is turn-hungry. The loop as built
(`packages/odf-core/src/core/installer.ts` scaffold + brief, then
`templates/.opencode/skills/project-config/SKILL.md` agent pass):

1. **Handoff delivery** — 1 turn by construction (server API returns
   void). Unavoidable; not a target.
2. **Exploration loop** — the skill sends the agent hunting across CI
   workflows, build files, CONTRIBUTING, and lint configs. Unbounded
   reads across unbounded turns, repo-size-dependent.
3. **Double execution** — the machine trial-runs guessed commands,
   then the skill orders the agent to re-run every command itself
   ("trial results go stale"). Stale after seconds. Each suite re-run
   is minutes of wall time plus output-processing turns.
4. **Two human touchpoints** — up to 3 questions *plus* the mandatory
   review diff. Review happens regardless, so questions are a
   redundant round-trip wherever a safe default exists.

## Direction

Thicken the machine brief, thin the agent loop. Five moves:

1. **Brief carries evidence, not pointers.** Attach what the agent
   currently hunts: CI's actual verify commands (the tiebreaker
   verdict, not "go read CI"), `package.json` scripts verbatim,
   Makefile recipes for likely wrappers (not just names),
   lockfile/lint-config presence. Exploration turns → ~0.
2. **Machine trials count as verified-by-running.** Timestamp each
   trial in the brief; the agent verifies *semantics* by reading
   (does the typecheck skip generated artifacts?) but does not re-run
   the identical command the machine ran seconds ago. Only untested
   candidates (wrappers, acceptance) get executed — once, by whoever
   runs them first. Kills the duplicate suite runs, the biggest sink.
3. **Machine answers its own questions.** The Makefile-wrapper
   question is decidable in code: if `make check`/`verify` exists,
   trial-run it and compare against the bare guess. Enforceability is
   already computed. Brief questions become brief answers with
   evidence.
4. **One human touchpoint, host-rendered.** Default to zero
   round-trips: safe defaults flagged as assumptions in the review
   diff. True blockers (no safe default) surface as one batched UI
   prompt — all open decisions in a single call, bounded options,
   recommended default first — instead of scattered prose
   interrogation. One suspension max, clickable.
5. **Decide in core, render in adapter.** "Decision needed, options,
   safe default" is harness-agnostic. OpenCode renders it through the
   question tool; the CLI degrades to flags-or-default; DSH/Pi per
   their seams. No OpenCode-only mechanism in shared code; where no UI
   seam exists the fallback is today's behavior (defaults + review
   flags). The skill is written seam-first, widget-second.
6. **Semgrep init rides the same flow.** Neither the installer brief
   nor the skill mentions semgrep today, so companion setup is fully
   manual. Init detects semgrep in the project (config file, CI job,
   or binary present) and the brief proposes the companion wiring
   (translator + gate step) with trial evidence — one more option in
   the same batched UI prompt, one more section in the same review
   diff. No second flow, no extra round-trip.

## What stays

- The review diff: the user owns the merge. Never write without
  review, never commit.
- Safe-defaults-plus-assumptions: every default listed, none silent.
- The handoff turn, the enforceability bar (blocking profile + at
  least one real check), the no-secrets rule.

Nothing about correctness gets weaker. The split becomes: machine
proves *the command exits 0*, agent proves *it's the right command*,
human proves *it's their call*.

## Target budget

Before: 1 handoff + unbounded exploration + 2–4 suite re-runs +
0–3 question round-trips + 1+ review round-trips.
After: 1 handoff + one bounded verify-and-draft pass + 1 review
round-trip, questions only when truly blocked (batched, UI).

## Decisions (all open questions resolved)

- No command-execution cap: it was never the ask. Commands are cheap;
  round-trips are the cost, and the bounded verify-and-draft pass already
  bounds the work.
- Hardening draft stays in the same review diff: an opt-in second pass
  would itself be another turn, against this plan's direction.
- Blocker questions use each harness's native seam (df-init already ships
  on all three): OpenCode in-session re-prompt / question tool; DSH
  brief worded for host-native `skill` + `ask_user_question`, handoff via
  `agent.followup`; Pi brief delivered as session handoff
  (`deliverHandoff("odf-init-brief")`). Fallback for seamless hosts (DSH
  without `followup`, headless CLI): machine answers its own questions,
  brief records defaults + review flags.

## Implementation sketch (gated on approval)

- `installer.ts`: evidence-rich brief (CI verdict, scripts verbatim,
  wrapper recipes, timestamped trials, wrapper trial-run compare)
  plus semgrep detection (config/CI/binary) with proposed companion
  wiring in-brief.
- `project-config/SKILL.md`: verify-semantics-don't-rerun contract,
  assumptions-in-diff default, single batched host-rendered prompt
  for blockers only.
- Per-adapter: OpenCode question-tool rendering; CLI flags/defaults;
  DSH `ask_user_question` wording (already the brief's assumption);
  Pi handoff wording.
- Tests: brief-content contracts over fixtures (no real shells),
  skill-behavior pins where testable, enforceability bar unchanged.
