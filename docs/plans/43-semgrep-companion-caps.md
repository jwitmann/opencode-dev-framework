# Plan 43 — Semgrep companion capabilities (Phase 52)

Kind: thinking/direction plan (PROPOSAL). Explores the parked
semgrep work and the span-bridge design space; evolves freely until
the user approves, at which point the 52.1 design resolution becomes
gospel for implementation.

Direction (user, 2026-12-11): the as-is split ships nothing new for
end-users, so no companion release yet. Unpark plan 42's held items
(recipes polish, companion README, span bridge) plus plan 36 Phase
2's worked recipe, build them, then release the companion with a
story. Core `v1.20.0` ships independently on its own payload
(plan 41 attribution + `/df-baseline` + Phase 50 follow-up).

## Sources

- Plan 36, Phase 2 (unblocked 2026-12-10): "the SARIF span bridge
  (detail-suffix convention + boundary translator) and the worked
  recipe; design to be detailed tomorrow" — the design was never
  written. The loop↔scanner proof (semgrep 1.189.0, `eval()` fixture,
  `--error` requirement observed) lives in `/tmp` only.
- Plan 42 non-goals: no companion README beyond the npm minimum, no
  new features, no span bridge, no recipe changes beyond moving.
- Findings-landscape guidance: Phase-2 bridge targets SARIF (not
  semgrep-JSON), reference producer semgrep; recipe first,
  translator only where a consumer needs spans in rows.

## Starting position (landed by Phase 51)

- Companion 0.1.0: `sarif.ts` + `semgrep.ts` translators (moved,
  seam-pinned), 33-line npm-minimum README, two recipe docs moved
  over untouched (`semgrep-recipe.md`, `semgrep-baseline-gate.md`).
- Core owns the attribution ports (empty registry, `Finding` shape,
  split rule, blame runner) and never names a scanner.

## Slices (proposed)

- **52.1 Span-bridge design (design first, approval-gated).**
  Resolve the plan-36 one-liner into a reviewable design: what the
  detail-suffix convention carries, where the boundary translator
  sits (companion-side, core consumes `Finding`), and which row
  consumer needs spans. No code until the user approves the design;
  on approval the resolution is recorded here and this plan (or its
  implementation half) goes APPROVED/gospel.
- **52.2 Worked recipe.** Write up the loop↔scanner proof as a
  session receipt under companion docs; re-run against current
  semgrep if the `/tmp` scratch is gone (likely). Independent of
  52.1 — may go first as a quick win.
- **52.3 Companion README + recipe polish.** Real README
  (positioning: when the companion earns its install; load-order
  contract; config reference) and polished recipes. Blocked on 52.1
  for the config reference (can't document the bridge before
  designing it).
- **52.4 Companion release.** First real companion release
  (`odf-semgrep-v*`), version per caps (0.2.0 vs 1.0 decided at
  release time). Deliberate user action per repo rules, as with core.
- **52.5 Review battery + lead thorough read (process, binding).**
  After implementation, before commit: spawn pattern-guardian,
  code-reviewer, and style-enforcer over the diff plus test-grounder
  over the evidence (fail-before for the bridge, live-run receipts
  for the recipe), reconcile every blocking item, then a lead
  thorough read of the final tree. No commit until the battery is
  reconciled and recorded in a fresh review artifact. (Mirrors the
  Phase 51 pass that caught the release-script and seam bugs.)

## Open questions (for 52.1)

1. Detail-suffix convention: what span detail appends to finding
   rows, and in what grammar (extends the plan-40 row grammar or
   stands beside it)?
2. Boundary translator: new companion module or an extension of the
   moved translators — and does the open-string `format` contract
   need a second value?
3. Row consumer: which consumer needs spans in rows today (gate
   block output? review artifact?), or is the bridge speculative?
4. Producer scope: semgrep-only reference, or does the SARIF-first
   posture demand a second producer (ESLint JSON is closest-to-free)
   to prove interchange-over-implementation?
