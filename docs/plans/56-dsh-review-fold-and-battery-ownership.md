# 56 — DSH synchronous review fold and single-battery ownership

**Kind:** detailed implementation plan. **Status:** APPROVED (user-approved 2026-12-28; implemented 2026-12-28).

## Context

Plan 54 §2 found two review-loop defects:

- **#1 (DSH-only order/timing race):** the DSH adapter dispatches `odf-reviewer`
  children via `startActivation` with `delivery: "parent"` (fire-and-forget),
  immediately steers the lead to incorporate their findings and write
  `review.md` *before* any finding exists, and only folds findings into a
  later gate block via regex-scraping `Background subagent ... finished`
  parent notices. Transcripts showed leads editing `review.md` 15–27s after
  spawn and only 2 folded-findings steers for 6 dispatch steers.
- **#2 (DSH + Pi double-battery conflict):** shared `40-delegation.md` and the
  `peer-review` skill tell the lead to run its own subagent battery after a
  batch / before declaring done, colliding with ODF auto-dispatch at the stop
  boundary. Manual DSH `subagent` calls also ran on `standard` (write-capable)
  because the profile's `tool-subagent` row exposed no `agent_preset` parameter.

Verified DSH host facts (0.4.0-rc.1 installed source):

- `dsh-subagent` `receipt(activation)` returns `{ childId, name, result: activation.result.promise, dispose }` (`lib/index.js:2339-2346`); `result` resolves to `{ output, stopReason }` (`captureLocalResult`, `:1095-1109`, `:2312`).
- `delivery: "caller"` skips `notifySettlement` (`:2315`), so no `Background subagent ... finished` notices are sent to the parent inbox and no parent-delivery guidance is appended to the task (`:1517`).
- `agent/turn-stopping` is awaited serially with no host timeout wrapper (`dsh-agent-loop/lib/index.js:809`).
- `dsh-tool-subagent` exposes `agent_preset` (`enum: allowedAgentPresets`) when `allowedAgentPresets` is configured and `agentPreset` is unset; omitting `agent_preset` then still inherits the parent's preset (`dsh-tool-subagent/lib/index.js:215-238, 355-359`).

## Part 0 — Profile `allowedAgentPresets` (DONE 2026-12-28)

`df install-dsh` (plan 58) owns the profile wiring: on `dsh-tui` profiles with the
`agentPresets` seam it emits three `preset-patch` rows in its managed block for
presets `standard`, `ptc`, and `cordis` setting `tool-subagent`
`allowedAgentPresets` to include `"odf-reviewer"` (merging existing user entries
and config keys) without setting `agentPreset`. Default `subagent` inheritance is
unchanged when `agent_preset` is omitted. Opt out with `--no-reviewer-allowlist`.
The earlier profile-only wiring via `sync-vcc-preset.mjs` / hand-maintained
`subagent-odf-preset-*` rows is retired; live proof of the installer-owned rows
on 2027-01-01 is recorded in `58-dsh-reviewer-allowlist-installer.md` (original
live proof of the parameter itself: 2026-12-28 on DSH `0.4.0-rc.1`, Phase 70).

## Part 1 — Batch A: DSH synchronous review fold (#1)

Files: `packages/odf-core/src/adapters/dsh/index.ts`,
`packages/odf-core/tests/dsh-adapter.test.ts`.

### Contract

1. `DshSubagents.startActivation` type widened: `delivery: "caller"` and
   optional `result?: Promise<DshSpecialistResult>` (`{ output: Array<{ type?: unknown; text?: unknown }>; stopReason: string }`) plus `dispose?: () => Promise<void> | void` on the returned object.
2. On a review-block (`verdict.decision === "blocked"`, `reason === "review"`, standard/strict, `seams.subagents === true`, non-docs scope — all unchanged): when `liveSignature` differs from `dshDispatchedSignatures.get(sessionID)` (or null / degraded `turn-` identity, unchanged), dispatch all three specialists **concurrently** (`Promise.all` over `SPECIALIST_KINDS`) with `delivery: "caller"`, `agentPreset` when `reviewerPresetReady`, `outputSchema` when capability-advertised, and bounded signal.
3. Batch budget constant `DSH_SPECIALIST_TIMEOUT_MS = 600_000` (10 min, one shared timer for the parallel batch). One `batchController` aborts on the 10 min timer or on parent `signal` abort (listener removed in `finally`).
4. Each specialist races its `startActivation` and its `receipt.result` against `batchController.signal` abort so neither a hung start nor a hung child blocks past budget/abort, and `raceBatchAbort` attaches a `.catch` sink on entry so an early-return abandoned promise never becomes an unhandled rejection. Disposal rule (refined during review against DSH `dsh-subagent` lifecycle): call `dispose()` best-effort (never awaited before steering, deduped via a local set + memoized by the host) on **every** started receipt — DSH `continuable` local children otherwise remain resident holding a tree pool slot even after `result` settles — AND attach a side observer on each `startPromise` so a receipt that resolves *after* batch abort/timeout is disposed too rather than leaked unowned.
5. Harvest per kind:
   - `result` promise absent on receipt → inline-review fallback line for that kind (never treated as clean, never pinned in reuse key).
   - Resolved with `stopReason !== "completed"` → explicit incomplete line naming `stopReason` and requiring inline review (never a clean pass). Timeout → explicit timed-out line naming the 10 min budget and requiring inline review.
   - Resolved `completed` → join non-empty `text` blocks of `result.output`; run existing exported `extractStructuredFindings(text)` — if non-null, fold `(structured)` lines (preserves plan 27 behavior on receipt output); else fold closing text; empty text → explicit no-closing-output line (silence is not a pass).
   - `startActivation` throw/reject → existing warn log + explicit failed-to-start inline-review line for that kind.
6. Fold all three kind outcomes into **this review-block's single steer** under one clear header (address findings or rebut with evidence, then write the fresh review artifact — do not treat non-completed entries as clean reviews). Remove the old `"Specialist review dispatched ... completion notices will arrive shortly"` line and the separate cross-block `Specialist findings (...)` append.
7. Reuse key `dshDispatchedSignatures` (kept): pinned only when **all three** kinds completed cleanly (`completed` with a `result` promise and non-empty output, not failed to start) and the turn signal is not aborted; **any non-pinnable round also deletes any previously stored key** (refined during review: otherwise a prior clean K1 key surviving an incomplete drifted round R2 would falsely claim K1's findings are in the immediately preceding steer if bytes revert to K1). An identical-signature repeat block on a clean-pinned round does not respawn; it steers the review summary with one short line noting the specialist findings above already cover these exact bytes. Pass/stand-down also clears the key.
8. Turn abort during dispatch/wait: parent abort triggers `batchController` abort and deduped `disposeOnce` on every receipt (plus the late-start side observer); after `await Promise.all`, existing pre-steer abort checks (`signal?.aborted === true` / `isTurnAborted`) hold → no reuse key pinned and **no steer / followup** (pre-steer abort guard in `dsh/index.ts` retained).
9. Retire notice-scraping machinery made unreachable by `delivery: "caller"`:
   - Delete `SPECIALIST_NOTICE_RE`, internal `enteringMessageText` (unused elsewhere), `dispatchedSpecialists`, `specialistFindings`, `pendingSpecialist`, `trackSpecialist`, the `pre-step` notice scan block, and `specialistFindings` fold at `:2147-2153`.
   - Keep exported `extractStructuredFindings` (now called on receipt output text) and `SPECIALIST_FINDINGS_SCHEMA` and their unit tests.

### Tests (red before product change, then green)

Rewrite/update `describe("specialist spawn")` stubs and assertions in
`tests/dsh-adapter.test.ts` plus new tests for:

- First review-block steer already contains all three reviewers' closing findings and `request.delivery === "caller"`; no `Specialist review dispatched` / `completion notices` wording; no extra parent `pre-step` notice needed.
- Parallel dispatch (all three `startActivation` calls issued before any `result` resolves).
- `extractStructuredFindings` structured preference when a receipt output text contains `Structured result: ...`.
- Non-`completed` `stopReason` (e.g. `max-tokens` or `error`) and `no result` receipt → explicit inline-review lines, no reuse pin (identical repeat block retries fresh).
- Partial `startActivation` rejection → other two findings still delivered, failed kind inline-review line, no reuse pin (repeat retries failed/all fresh per contract: all fresh since pin only on 3/3 clean).
- Parent turn abort while `result` promises pending → children `dispose()` called and **zero** `steer`/`followup` calls.
- Reuse: identical repeat block on non-degraded identity spawns 0 new children and steers; changed scope bytes spawn fresh 3; pass clears key; degraded `turn-unknown` identity never reuses.
- Keep/update existing assertions on reviewer preset selection, `outputSchema` capability gating, docs-only/gate-block/advisory/child-session non-dispatch, brief loading, provider probe count.

Also update the three other test-local `startActivation` stubs only if invoked on review paths (lines ~607 and ~2168 are parked on git gate commands and never reach spawn).

## Part 2 — Batch B: single-battery ownership wording (#2)

Files: `packages/odf-core/rules/40-delegation.md`,
`packages/odf-core/templates/.opencode/skills/peer-review/SKILL.md`.

1. `40-delegation.md`:
   - Expand **Harness rule** to three hosts: OpenCode (unchanged manual subagent cadence); **DSH** (ODF auto-dispatches `odf-reviewer` read-only battery on review-blocks and folds findings into that review-block feedback — manual battery and ODF auto-dispatch are alternatives for the same diff, not two sequential rituals: manual reviewers must use `agent_preset: "odf-reviewer"` when that enum value is exposed and `wait_agent` before writing `review.md`, and a fresh `review.md` prevents ODF auto-dispatch; letting ODF's review-block battery handle review is equally valid); **Pi** (ODF auto-dispatches read-only specialist children synchronously at settlement review blocks and returns their findings in the gate continuation; treat that as the review-block battery — avoid spawning a second full battery on the same unchanged scope, and write `review.md` from delivered findings). Keep `test-grounder` inline lead duty and inline fallback when the seam is absent. `agent_preset` mentioned strictly as DSH-only.
   - Scope cadence steps 3–4 so on auto-dispatching hosts they do not mandate a *subagent* pre-gate fan-out duplicating ODF's review-block battery — inline checks or an intentional `odf-reviewer` battery per the harness rule. Never weaken `test-grounder` evidence duty or review artifact freshness rules.
2. `peer-review` skill template step 2: branch by host — OpenCode delegates the three as subagents in parallel as today; on DSH/Pi when invoked by the lead for a pre-gate pass, run the three checks inline (or on DSH delegate with `agent_preset: "odf-reviewer"` + `wait_agent` if an independent subagent pass is specifically wanted) rather than spawning `standard`-preset subagents that duplicate the gate's auto-dispatch battery. Specialist-as-child instructions (do only your assigned step, never write review file) unchanged.

Note: project-local skill copies (e.g. `.dsh/skills/peer-review/SKILL.md`) are
scaffold outputs — not overwritten silently here; update via `/df-update` (or
explicit refresh). This session's own local `.dsh` copy can be refreshed via
existing `dev_framework_update` flow if desired; default leave repo scaffold
state to `df-update` unless clean.

## Verification

- Narrow `vitest run tests/dsh-adapter.test.ts` (from `packages/odf-core`), plus
  `rules.test.ts` / `installer.test.ts` / snapshot tests if templates/rules
  snapshots change (update snapshots only after inspecting diff).
- Full matrix: `npm run check` (via `check:fix` first if needed), `npm run lint:md`,
  `npm run lint:dup`, `npm run typecheck`, `npm run test`, `npm run build`
  (verify `dist/`).
- Update `.vcc-brain/specs/dsh-completion-gate.md` (specialist review-block
  synchronous fold contract on DSH) and `.vcc-brain/index/index.md` only if
  module responsibilities wording changed (one-line note in dsh entry),
  `docs/plans/05-implementation-checklist.md` (Phase 69), and plan 54 §2
  status notes **before** `.dev-framework/review.md` and final review/verify.
- Peer review (`code-reviewer` / `pattern-guardian` / `style-enforcer`), fresh
  `.dev-framework/review.md`, local commit(s), never push.
