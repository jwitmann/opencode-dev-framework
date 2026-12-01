# Worked session 5: the pre-flight bypass

The gate had a hole: the pre-flight hook checked only edit-tool
writes, so shell redirects and scripts could change files without
owing the record. The session closed it at settle time — and proved
the tests pin the fix by failing first. Real output, trimmed.

## Setup

Pre-flight denied edits until the agent recorded upfront research —
but only for edit/write/patch. Anything via shell (`a > file`,
scripts) landed untracked, and the completion gate, which trusts the
tracked set, could pass a tree it never fully saw.

## What happened

A shell-parsing extension was on the table; the agent rejected it:

> You were right to reject the shell-parsing extension (wrong
> contract, false positives, partial coverage). The settle-time check
> is sounder: one shared-core change, catches every write path, no
> setup-time false positives, and it mirrors the proven
> review-missing loop.

The fix: the completion gate blocks finishing with changed files
until the pre-flight artifact exists (`reason=preflight`) — the hook
stays the early nudge, the gate is the backstop. Committed as:

```text
feat: settle-time pre-flight backstop closes shell-write bypass
```

Fail-before, run visibly in the transcript after the test-grounder
subagent went silent:

> You're right — it never reported back. Rather than wait on it, I'll
> perform its exact procedure myself, visibly, right now:

```bash
git stash push -- src/core/harness.ts && npx vitest run tests/harness.test.ts -t "settle-time pre-flight backstop" 2>&1 | grep -E "Tests |FAIL" | head -8; git stash pop ...
```

```text
 FAIL  tests/harness.test.ts > evaluateCompletion > settle-time pre-flight backstop > blocks (reason=preflight) when files changed but the artifact is missing
 FAIL  tests/harness.test.ts > evaluateCompletion > settle-time pre-flight backstop > blocks git-detected shell edits when the artifact is missing
 FAIL  tests/harness.test.ts > evaluateCompletion > settle-time pre-flight backstop > documents the gateless boundary: no settle backstop without a gate section
      Tests  3 failed | 4 passed | 68 skipped (75)
```

Stash popped, full suite green, `dev_framework_verify` **PASS**
(gate passed, typecheck passed, test passed) — recorded as
"stash → 3 fail → pop → 842 green".

## Takeaways

- Fix at the layer that catches every path: one shared-core gate
  change instead of parsing shell syntax at setup time.
- Restraint is a finding too: the shell-parsing extension stayed
  unbuilt — wrong contract, false positives, partial coverage.
- A silent reviewer is a finding, not a pass: the grounder never
  reported back, so the agent ran its procedure in the open and
  recorded that honestly instead of claiming a report that never came.
