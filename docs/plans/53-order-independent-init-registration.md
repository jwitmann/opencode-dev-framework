# 53 — Order-independent `/df-init-*` registration (execute-time flow lookup)

**Kind:** detailed implementation plan. **Status:** APPROVED (user-directed fix, 2026-12-16).

## Incident

`~/tvmRSS`: `/api/plugin` shows both `opencode-dev-framework` and
`-attribution` active, but `/api/command` lists only
`df-goal, df-init, df-update` — all four `df-init-*` commands missing.
Same backend, `finnomena` / `animeRSS` / this repo have all four
(animeRSS even lists core *before* the companion). Host log for the
tvmRSS boot (`run=d04ce579`) shows core completing load before the
companion. Root cause: OpenCode loads local plugins concurrently, so
the "list the companion first" contract is advisory. Core's one-shot
setup checks `getInitFlow()` before the companion's import side effect
fires and skips registration permanently. Supersedes plan 48 slice 2's
"conditional registration" premise ("the host loads it before core"),
which is proven false. Frozen plan 48 text untouched.

## Change

Register all four `df-init-*` commands **unconditionally** at adapter
setup on all three harnesses; resolve the flow with `getInitFlow()`
**at execute time**. Flow present → existing path (`parseArgs` +
`runCommand`). Flow absent → existing core seam
`runMissingInitFlowCommand` (currently dead code, covered by
`attribution-seams.test.ts`), which delivers the refusal through the
normal handoff. `renderHelp` keeps its presence check (help still
matches capability in steady state — at render time all plugins are
loaded). Net contract change: a companionless tree now offers commands
that refuse gracefully instead of offering nothing; the refusal names
the label and writes nothing.

No subscription/late-flush machinery: execute-time lookup is immune
to every load order on every host with zero lifecycle questions, and
reuses the seam plan 48 slice 1 built for exactly this.

## Files

- `packages/odf-core/src/adapters/opencode/index.ts` —
  `registerProducerInitCommand`: always `editor.add`; execute looks
  the flow up at invoke time, miss path when absent.
- `packages/odf-core/src/adapters/dsh/index.ts` — same: always
  `ctx.commands.register`; handler branches at invoke time.
- `packages/odf-core/src/adapters/pi/index.ts` — same for all four
  blocks: always `pi.registerCommand`; handler looks up at invoke
  time (`lookupInitFlow` moves inside the handler).
- Comments: replace the "host loads it before core" premise in all
  three adapters; soften `packages/odf-attribution/src/index.ts`
  companion-first wording to a harmless convention (order no longer
  load-bearing for commands).
- Tests: replace `tests/init-commands-conditional.test.ts` with
  `tests/init-commands-registration.test.ts` for the new
  contract (unconditional registration; invoke-with-flow runs it;
  invoke-without-flow delivers the miss text), including the
  regression test for this incident (setup with empty registry, flow
  registered late, invoke → flow runs).
  `tests/dsh-adapter.test.ts` and `tests/pi-adapter.test.ts`
  `df-init-semgrep` cases needed no changes (still passing — they
  never pinned the conditional path); `tests/init-help.test.ts` unchanged
  (help behavior preserved). Red-check the regression test against
  the old code.
- `.vcc-brain/specs/plugin-load-diagnostics.md` — mark the race fixed.
- This plan doc; checklist entry on completion.

## Verification

`npm run check`, `lint:md`, `lint:dup`, `typecheck`, `test`, `build`;
peer-review battery; then user restarts their serve backend (their
call — it disrupts live sessions) and re-queries
`/api/command?location[directory]=~/tvmRSS` for all four commands.

Live-state note (2026-12-16, post-fix): the backend restarted before the
user's own restart and re-rolled the load order — `/api/command` now
returns all four `df-init-*` commands in all three locations including
tvmRSS. Same configs, different outcome depending on boot: the race
signature, confirming the diagnosis. The fix removes luck from
the equation — no boot order can lose the commands again.
