# Plan 43 — Semgrep companion capabilities (Phase 52)

Kind: thinking/direction plan (PROPOSAL). Explores the parked
semgrep work and the span-bridge design space; evolves freely until
the user approves, at which point the 52.1 design resolution becomes
gospel for implementation.

Status 2026-12-16: SUPERSEDED — fulfilled, then renamed. Plan
43's own text records 52.1–52.3 DONE 2026-12-11; 52.4's
`odf-semgrep-v*` release was tagged as `odf-semgrep-v0.1.0` and
published as `opencode-dev-framework-semgrep@0.1.0` (deprecated on
npm; first release under the new name was 0.2.0), after which the
companion was renamed to
`opencode-dev-framework-attribution` (commit `0974114`, now
0.7.1) carrying the semgrep translator, init flows, sanitized
formats, and README/recipes. 52.5's battery is covered by each
release's own pass. Checklist Phase 52 marked accordingly. (Prior
status 2026-12-11: PROPOSAL — design approval gate; overtaken, not
revoked.)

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

- **52.1 Span-bridge design (DONE 2026-12-11 — design approved by
  user, implemented, full review battery reconciled; see the
  implementation note below).**
  Resolved the plan-36 one-liner into a reviewable design: what the
  detail-suffix convention carries, where the boundary translator
  sits (companion-side, core consumes `Finding`), and which row
  consumer needs spans. No code until the user approves the design;
  on approval the resolution is recorded here and this plan (or its
  implementation half) goes APPROVED/gospel.
- **52.2 Worked recipe (DONE 2026-12-11).** Wrote up the loop↔scanner
  proof as session receipts under companion docs (exit-code half
  re-proven headlessly, block half observed live, silent-pass half
  fully observed); re-ran against current semgrep as planned.
- **52.3 Companion README + recipe polish (DONE 2026-12-11).** Real
  README (positioning, formats table, row grammar, contract, host
  matrix — structure informed by the semguard README survey, recorded
  in the session); recipe gained its span section under 52.1. Blocked
  on 52.1 for the config reference — unblocked and done.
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

## Open questions (for 52.1) — Q4 DECIDED 2026-12-11, rest PROPOSED

1. Detail-suffix convention: greppable prefix byte-identical; span
   detail appended as `path:startLine[:col][-endLine[:endCol]]` plus
   producer snippet where supplied. Renderer holds fields only —
   translators normalize, core renders. Span-less output is pinned
   byte-identical by `attribution.test.ts` ("names rule, file, line,
   and blaming commit") — the suffix appears only when span data is
   present.
2. Boundary translator: extend core `Finding` with optional
   `startColumn`/`endColumn`/`snippet` (core port change; blame and
   notice-dedup keys untouched — both key on path/lines only).
   Companion translators populate; no second `format` value.
   Column validation follows the `assertLineRange` strictness
   precedent (present-but-malformed fails closed; absent is fine).
   The companion `seams` test pins the entry's registration imports
   as text — the ESLint translator must add its import there AND
   update that test. DSH/Pi adapters don't touch core `Finding`
   (their "findings" are separate concepts), so no adapter changes.
3. Row consumer: `formatForeignFinding` as-is plus suffix. Session
   and foreign lines gain spans together; no divergence possible.
4. Producer scope: semgrep-only PLUS an ESLint-JSON translator as
   the interchange proof (user-approved scope extension). SARIF
   stays the first-class interchange; semgrep the reference
   producer.

## 52.1 implementation (APPROVED 2026-12-11 — user: "go")

Pre-implementation reads confirmed the gap is narrow: both
translators already populate `startLine`/`endLine`; the fixture
`real.sarif` already carries `startColumn`/`endColumn`/`snippet`
(unconsumed). Nothing approved here changes blame, split, or
dedup keys (all line-granular). Columns are render-only
metadata: they populate only as a complete pair, any half-pair
fails closed — no closure needed, unlike blame's line range,
which keeps its legacy `endLine = startLine` default. ESLint
anchors on its schema-required `column`, optional `endColumn`;
fatal parse errors (`ruleId: null`) fail closed. Renderer rule:
`path:startLine[:startColumn][-endLine[:endColumn]]`,
same-line equal columns collapse to a point, snippet appended
as `— "snippet"` after the message; span-less output stays
byte-identical per the pinned test. Shared pair-validation
lives in core (`normalizeColumns`, one way to do a thing —
translators spread it); translators hold producer specifics
only. Recipe gains a span section; the rest of this plan
(52.2–52.4) stays PROPOSAL.
