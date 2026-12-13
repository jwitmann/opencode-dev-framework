---
name: guide-to-rules
description: >
  Turn code rules already written in the project's guides (AGENTS.md,
  style guides) into executable Semgrep rules wired through
  `/df-init-semgrep`: inventory each claim, reuse an existing check
  where one already enforces it, draft a Semgrep rule where the claim
  is pattern-expressible, prove it on violating and allowed fixtures,
  and report per-claim coverage. Use after plugin setup when guides
  contain code rules that currently run on honor system alone.
---

# Guide to Rules

The project already declared its code rules in prose. This skill makes
the pattern-expressible ones mechanical — real Semgrep rules, trial-run
and wired into the gate — instead of leaving them to memory and review
luck. You propose; the user disposes. The source guides are never
edited: they stay the human-readable statement, the rules are their
executable shadow.

## When to use

After `/df-init` setup, when AGENTS.md or a style guide contains code
rules ("only X may call Y", "never use Z", "always use the project
logger") that no tool currently enforces. Also when a review keeps
catching the same prose-rule violation by hand.

## Steps

1. **Inventory the claims, with the user choosing scope.** Read only
   the guides agents are already instructed by — root and nested
   `AGENTS.md`, style guides, architecture docs with code rules. For
   each distinct claim record its path, heading, scope, and exceptions.
   Process and workflow claims (how to review, when to commit) are
   out: the framework already enforces those procedurally. One guide
   or all of them — the user picks before you inventory; no answer
   means stop.

2. **Reuse before writing.** For each code claim, first check what
   already enforces it: the typechecker, the project's linter config,
   an existing Semgrep registry rule (`semgrep scan --config auto`
   against a violating snippet), or a test. Point at that check in
   the report — never duplicate an existing enforcement with a new
   rule that says the same thing worse.

3. **Draft the rule where Semgrep can express it.** Write the rule as
   a local Semgrep YAML file under `.semgrep/` (the directory
   `/df-init-semgrep` detects first), with an id that names the
   project rule and a message citing the source path and heading, so
   a gate finding teaches where the rule came from. Patterns,
   `pattern-either`, `pattern-not-inside`, metavariable patterns —
   Semgrep's expressive range, honestly used.

4. **Prove it on fixtures before it touches the tree.** For every
   drafted rule, build a violating snippet and an allowed snippet in
   a scratch directory and run
   `semgrep scan --config <rule-file> <scratch>` on both. The rule
   counts only when the violating case is flagged under the exact
   rule id and the allowed case is clean. Iterate on the rule until
   both hold; a rule that only ever sees the violating case is a
   guess, not coverage.

5. **Wire it through the init flow, never by hand.** Run
   `/df-init-semgrep`, the `dev_framework_init_semgrep` tool, or
   `df init-semgrep` — whichever the host offers: it re-detects the local
   rules now under `.semgrep/`, trial-runs the clean tree through the
   real translator, and writes the scoped attribution block only on
   pass. If the trial surfaces existing violations, present them —
   the user decides fix-first versus scope adjustments. Never
   baseline them silently, and never overwrite an existing block
   outside this flow.

6. **Report coverage per claim.** Every inventoried claim lands in
   exactly one row: enforced by the new rule (id), already enforced
   (check named), or stays prose (why). Claims Semgrep cannot express
   — transitive reachability across call chains, runtime behavior
   needing execution, judgment calls — stay prose plus review, said
   plainly. An unproven rule is reported as prose, never as covered.

Interaction budget: resolve everything resolvable yourself; come back
with the coverage report plus at most 3 questions, all genuinely
user-only. Never interrogate mid-run — proceed on safe defaults and
list assumptions.

## Output

+ The per-claim coverage table: claim (source heading) → new rule id,
  existing check, or stays-prose with reason.
+ The drafted rule files as a reviewable diff, each annotated with
  its fixture-proof result (violating flagged / allowed clean).
+ The semgrep init outcome, including any pre-existing violations
  the trial surfaced.

## What stays out

+ Editing, shortening, or "updating" the source guides — they are the
  statement; rules shadow them, never replace them.
+ Workflow and process claims — the framework enforces those; this
  skill exists for code claims only.
+ Rules the guides do not state. If you believe a rule should exist
  but no guide declares it, that is a proposal for the user to add to
  the guide first — not a rule to sneak in here.
+ Inline suppressions added speculatively. Exceptions the user
  approves are recorded in the coverage report, in the open.
+ Auto-commit. The skill ends at the reviewed diff.
