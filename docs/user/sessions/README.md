# Worked sessions

Real runs against disposable fixtures (`/tmp`, not this repo), trimmed to
the plugin-relevant lines. Timestamps and core internals removed; prompts
and outcomes verbatim.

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
