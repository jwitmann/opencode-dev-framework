# Worked sessions

Real runs — disposable fixtures (`/tmp`) and dogfood on this repo —
trimmed to the plugin-relevant lines. Timestamps and core internals
removed; prompts and outcomes verbatim.

- [First gated session](first-gated-session.md) — the full loop on a green
  tree: constitution, per-edit lint, manual verify, idle gate.
- [Blocked gate, fix, pass](blocked-gate-fix.md) — a red tree blocks the
  session; the agent proves the failure pre-existed, fixes, re-verifies.
- [Plan under `/df-goal`](verified-goal-run.md) — a two-step `PLAN.md`
  executed as a verified goal: contract appended, native completion gated
  on the framework's PASS.
- [Settlement gate fix](settlement-gate-fix.md) — an 8-failure
  settlement-gate slice fixed in-session: track a file, assert the suite
  marker, re-verify to 60 passed.
- [Pre-flight bypass fix](preflight-bypass-fix.md) — a settle-time
  backstop closes the shell-write hole the edit hook couldn't see,
  fail-before proven by stash.
- [Plan takedown](plan-takedown.md) — a proposed cache already
  existed, so the plan was rewritten and nothing was built.
- [Semgrep new-findings-only gate](../../../packages/odf-attribution/docs/semgrep-baseline-gate.md) —
  `--baseline-commit` as a gate check, companion-side: new violations
  block, legacy findings and pure moves stay silent,
  stage-before-you-scan caveat. (Lives with the companion package,
  which provides the Semgrep translators.)
- [Semgrep quiet gate on a live project](semgrep-quiet-gate.md) — 20
  registry findings audited and dispositioned on a real Go service,
  `make release-tag` baseline process, `--refresh` re-proving the pipe,
  and the clean-tree trial PASS that proves the empty-findings
  contract.
- [Semgrep loaded triage on a live project](semgrep-loaded-triage.md) —
  281 registry findings on a real Go service grouped, fixture-excluded,
  second-opinioned, and dispositioned with reasoned suppressions before
  tagging `v0.1.0`; the loaded complement to the quiet-gate session.
- [tsc dogfood](tsc-dogfood.md) — `/df-init-tsc` dogfooded on this
  repo's own 4-tsconfig tree: a wasted turn, a translator throw on real
  elaboration, and a trial/gate scope mismatch, each fixed and
  re-verified in-session, closing on the live multi-project refusal.
- [Attribution live matrix](attribution-live-matrix.md) — plan 48
  slice 4: absent refuses and present blames on all three hosts,
  registration boundary pinned by stub-host drivers, blame split
  proven on real `dist`/`tsc`/`git blame`.
