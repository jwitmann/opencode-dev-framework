# 32 — Settlement gate worked session (brief for agent)

Create a new worked session doc from a real dogfood run (ses_dd99b76fdffekZI9778V4T9ux1, plan 29-pi-adapter).

## Source

- Session export: `/tmp/opencode/ses_dd99.json` (3579 msgs)
- FAIL block: `msgs[469]` tool output
- Fix: `msgs[475]` + `msgs[476]` python edits
- PASS: `msgs[488]`

## Target

1. Create `docs/user/sessions/settlement-gate-fix.md`
2. Update `docs/user/sessions/README.md` with 4th entry

## Style (must match existing 3 sessions)

- Real output, trimmed. Prompts and outcomes verbatim.
- Timestamps and core internals removed.
- Same structure as `blocked-gate-fix.md`: Setup > What happened > Takeaways
- Keep it short. No marketing language.
- Must pass repo checks per `AGENTS.md` (markdownlint, etc.)

## Content to include verbatim

FAIL block (`npx vitest run tests/pi-adapter.test.ts`):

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

First failure detail:

```text
 FAIL  tests/pi-adapter.test.ts > pi adapter slice 4: settlement gate > requests one continuation on a missing review
AssertionError: expected undefined to deeply equal { entries: [ { …(4) } ], …(1) }
```

Fix summary:

- Tests fired gate with no changed files. Gate needs coverable files.
- Git-fallback probe always spawns, so `expect(spawned).toEqual([])` was wrong.
- Fix: `trackFile("a.ts", dir)` before settle, assert spawned doesn't contain `"ok-stub"`.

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

PASS:

```text
Tests  60 passed (60)
```

Progression: 8 failed → 2 failed → 60 passed in same session.

Takeaway angle: agent wanted to move on, gate said no. No PASS no done.

## Verify

- Run checks per `AGENTS.md` before finishing.
- Do NOT modify `tests/pi-adapter.test.ts`, only `docs/`.
