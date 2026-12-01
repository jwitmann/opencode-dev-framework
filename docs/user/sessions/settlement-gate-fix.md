# Worked session 4: settlement gate fix

The red-to-green half of adapter work: the plan-29 Pi settlement-gate
slice failed 8 tests in the dogfood run, and the session fixed the tests
in place until the suite passed. Real output, trimmed (timestamps and core
internals removed).

## Setup

`npx vitest run tests/pi-adapter.test.ts`, slice 4 (settlement gate).
The tests fired the gate with no changed files tracked — and the gate
needs coverable files to continue on.

## What happened

All 8 settlement tests failed at once:

```text
 FAIL  tests/pi-adapter.test.ts > pi adapter slice 4: settlement gate > requests one continuation on a missing review
 FAIL  tests/pi-adapter.test.ts > pi adapter slice 4: settlement gate > skips an unchanged tree without running the gate
 FAIL  tests/pi-adapter.test.ts > pi adapter slice 4: settlement gate > stands down at the block budget
 FAIL  tests/pi-adapter.test.ts > pi adapter slice 4: settlement gate > stands down on the third identical failure
 FAIL  tests/pi-adapter.test.ts > pi adapter slice 4: settlement gate > admits again when new edits reset no-progress
 FAIL  tests/pi-adapter.test.ts > pi adapter slice 4: settlement gate > blocks on a weakened contract with a reload between evaluations
 FAIL  tests/pi-adapter.test.ts > pi adapter slice 4: settlement gate > preserves other extensions entries and requests exactly one turn
 FAIL  tests/pi-adapter.test.ts > pi adapter slice 4: settlement gate > counts blocks per session independently
```

First failure detail — the gate returned nothing where a settlement
continuation was expected:

```text
 FAIL  tests/pi-adapter.test.ts > pi adapter slice 4: settlement gate > requests one continuation on a missing review
AssertionError: expected undefined to deeply equal { entries: [ { …(4) } ], …(1) }

- Expected:
{
  "continue": true,
  "entries": [
    {
      "content": StringContaining "peer-review",
      "customType": "odf-completion-gate",
      "display": false,
```

Two causes, both in the tests, not the gate: the gate had no tracked
file to continue on, and the unchanged-tree assertion forgot the git
changed-file fallback probe always spawns. The fix:

```python
# 1. missing-review: track a file
+    trackFile("a.ts", dir);
     const result = await settle(settleEvent());

# 2. unchanged skip: assert no gate suite ran (git fallback probe still spawns)
-    expect(spawned).toEqual([]);
+    // The git changed-file fallback probe runs, but no gate suite does.
+    expect(spawned.map((argv) => argv[0])).not.toContain("ok-stub");

# 3. budget / identical / reset / weakened / entries / two-sessions: track a file first
+    trackFile("a.ts", dir);
```

Then the suite passed — via an intermediate 2-failed step in the same
session:

```text
Tests  2 failed | 58 passed (60)
```

```text
Tests  60 passed (60)
```

Progression in the same session: 8 failed → 2 failed → 60 passed.

## Takeaways

- The agent wanted to move on; the gate said no. No PASS, no done —
  the session kept working until the suite was green.
- Settlement needs something to settle on: a gate with no tracked files
  has nothing to continue, so the tests must track a file first.
- Assert the thing you mean: the unchanged-tree check meant "no gate
  suite ran", not "nothing spawned" — the git fallback probe always
  spawns, so assert on the suite marker instead.
