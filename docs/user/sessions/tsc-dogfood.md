# Worked session 9: tsc dogfood — three finds, three fixes

Dogfooding `/df-init-tsc` on this repo (a 4-tsconfig tree) surfaced
three issues in one session — a wasted turn, a translator throw on real
tsc output, and a trial/gate scope mismatch — each fixed and
re-verified in-session. Real output, trimmed (timestamps and core
internals removed).

## Setup

This repo: root `tsconfig.json` plus
`packages/odf-core/tsconfig.json`,
`packages/odf-core/tsconfig.tui.json`, and
`packages/odf-attribution/tsconfig.json`. The `/df-init-tsc` flow wires
a tsc findings producer (attribution block, trial-run, brief).
Companion translator installed.

## What happened

**Find 1 — a deterministic refusal cost a full turn.** An init dead-end
(the companion translator missing) spent a whole agent turn to say
nothing could be done. The fix pushes dead-ends as toasts instead
(`75421d2`): the session is notified without spending the turn.

**Find 2 — the translator threw on real tsc elaboration.** Trial-running
this repo's own tsc output crashed translation on multi-line error
elaboration (the `~~~` gutter lines). The fix attaches elaboration to
the finding instead of throwing (`a767295`). Proof on live output:

```text
487-line live output parses (390 findings, 41 multi-line, zero throws).
```

**Find 3 — 390 trial findings on a tree whose gate typechecks clean.**
Trial scope (bare `tsc` at root) disagreed with project scope
(per-project builds): a single root producer can never cover this tree,
so wiring one would flood the gate with out-of-contract findings. The
fix pins the project into the command string (`-p <path>`) for
single-project trees and refuses multi-project trees outright
(`e0ced40`). Fail-before: 15 red; then 57 green; the review battery
caught two more bugs in the first cut (empty workspace entries crashing
the precheck, globstar patterns defeating the walk bound) — both fixed
red-to-green, ending 60/60.

Live close — the user ran `/df-init-tsc` on this tree and got the
refusal:

```text
df-init-tsc: 4 tsconfig projects found (packages/odf-attribution/tsconfig.json, packages/odf-core/tsconfig.json, packages/odf-core/tsconfig.tui.json, tsconfig.json) — a single producer can't cover them. Run df-init-tsc in a directory with a single tsconfig project instead. Nothing written.
```

`git status` clean after: nothing written, as promised.

## Takeaways

- Dogfood on the real tree found what unit tests didn't: the throw
  needed genuine tsc elaboration, the flood needed a multi-project tree.
- Trial and gate must run the same scope — the pin lives in the command
  string, so the two cannot disagree. That scope-in-the-string property
  is what eslint/semgrep already had; tsc joins it.
- One attribution block per config plus N projects equals honest
  refusal. `tsc` as a gate *check* (`npm run typecheck`) still gates;
  only per-finding blame is missing. Repo-wide producers (semgrep,
  eslint) are unaffected by the hole.
- The refusal's per-directory suggestion outran the command — root
  pinned, single block, so there was nowhere per-directory wiring
  could go. Trimmed after this session: the transcript above is the
  verbatim historical output; the refusal now ends at "Nothing
  written."
- This tree is the multi-config direction's reference case: 4 projects,
  live refusal observed, schema holds one block.
- Superseded by plan 49 (multi-project attribution lists, 2026-12-13):
  `/df-init-tsc` now wires one scoped entry per tsconfig project, and
  the root config — renamed `tsconfig.base.json`, a shared base rather
  than a project — no longer counts. The refusal above is the
  historical record.
