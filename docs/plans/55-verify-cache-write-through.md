# 55 — Write-through `passCache` for manual `verifyGate` (never replay into manual verify)

**Kind:** detailed implementation plan. **Status:** APPROVED (user decision in chat, 2026-12-28: correctness never trumped by optimisation; B′ write-through chosen over cached replay A); implemented and verified 2026-12-28.

## Contract

1. **`dev_framework_verify` and manual `verifyGate` always execute the gate live.**
   They never take the `passCache` fast-path hit and always return a real
   `GateReport` with the steps that ran in this call (`report.ran: true` with
   populated `steps` for a non-vacuous run). Cancellation behavior, verdict
   mapping, review handling (`reviewFirst` off), failure capture, and lack of
   `baseline`/weakening side effects on the manual report are unchanged.
2. **Write-through is optional at the `verifyGate` boundary.** Callers that do
   not pass the new 7th argument (TUI modal `tui.tsx`, existing tests, external
   callers) keep pure, zero-session-side-effect behavior exactly as today.
3. **When session cache wiring is passed, a live manual run updates only the
   session `passCache`:**
   - Uses `inspectCompletion` with `passCache` plus a new write-only flag
     `passCacheWriteOnly: true` (skips ONLY the fast-path lookup block; keeps
     fingerprint computation, post-run `revalidate()`, and the existing
     storage/clearing rules at the end of `inspectCompletion`).
   - Passes live `getTrackerFiles` and `getTrackerGeneration` from the
     holder's tracker so post-run and idle-side revalidation are live.
   - Only an overall clean, stable, non-aborted pass that actually ran stores
     `passCache`. Live failure, missing review, failed preflight, or unstable
     tree clears `passCache` via the existing `inspectCompletion` branch —
     never banks a pass on a red or stale tree.
   - Cancellation/abort: snapshot `{ key, summary }` before inspection and
     restore both if `inspection.cancelled === true` or `signal?.aborted`
     after inspection, mirroring `evaluateCompletion`'s rollback guarantee.
4. **Idle gate (`evaluateCompletion`) semantics are untouched.** It consults
   `passCache` as before, with its own `!weakened` guard, `baseline` check,
   `reviewFirst` deferral, `failureMemo` policy, and live revalidation. Because
   manual verify does not pass `baseline`, a weakened session can bank into
   `passCache` at most inertly — idle refuses replay while `weakened` is true
   (tested explicitly via profile-only weakening, which is outside the key).

## Code changes

- `packages/odf-core/src/core/harness.ts`:
  - Add `passCacheWriteOnly?: boolean` to `InspectionDeps` with doc comment.
  - Guard the fast-path cache-hit `if` at the `cachedKey` check with
    `deps.passCacheWriteOnly !== true &&`. No other change to `inspectCompletion`.
- `packages/odf-core/src/core/commands.ts`:
  - Export `VerifySessionCache` (`passCache`, `getTrackerFiles`,
    `getTrackerGeneration`) and helper
    `sessionVerifyCache(state: { passCache: PassCache; tracker: { getChangedFiles(): string[]; getGeneration(): number } }): VerifySessionCache`.
  - Add optional 7th parameter `sessionCache?: VerifySessionCache` to
    `verifyGate`; pass `passCache`, `passCacheWriteOnly: true`, and tracker
    callbacks when present; restore `passCache` on cancel/abort; update the
    `verifyGate` doc comments so they no longer claim "no session-state side
    effects" unconditionally (state precisely: always runs live; only touches
    `passCache` when wired).
- Adapters pass `sessionVerifyCache(holder)` as 7th arg only when a live
  matching `HookState` holder exists (`: undefined` otherwise):
  - DSH `/df-verify` command (`dsh/index.ts` ~2472, passes `sessionVerifyCache(state)`)
  - DSH `dev_framework_verify` tool (~2791)
  - OpenCode `dev_framework_verify` tool (~1135)
  - Pi `/df-verify` command (~2689) and `dev_framework_verify` tool (~3112)
  - `tui.tsx` unchanged (separate TUI process/cache instance).
- Tool descriptions unchanged: they already promise live execution.

## Tests (red before, green after)

In `packages/odf-core/tests/harness.test.ts` (`describe("passCache")`):

1. Write-through manual verify runs live twice on an unchanged tree (2 gate
   runs, `report.steps` non-empty both times, `passCache.key` populated).
2. Manual write-through pass followed by `evaluateCompletion` on the same
   tree skips re-running gate commands (1 gate run total, decision `pass`).
3. A file content edit between manual pass and idle evaluation invalidates
   the banked pass and idle runs gate commands live.
4. A pre-populated `passCache` never satisfies a manual `verifyGate`: seed via
   `inspectCompletion` directly (avoids `evaluateCompletion`'s PASS tracker
   cleanup), then manual verify still runs live commands.
5. Failing manual verify never banks a pass (`passCache.key` null; subsequent
   idle evaluation runs live).
6. Pre-aborted manual verify restores a pre-existing `passCache` entry
   unchanged and spawns no gate commands.
7. Profile-only weakening (`strict` → `advisory` with identical `gate` flags,
   `baseline` from strict snapshot passed only to `evaluateCompletion`) after
   a manual banked pass: idle refuses the cache hit and runs live commands.

## Validation

- `npm run check` (fix with `check:fix`), `npm run lint:md`, `npm run lint:dup`,
  `npm run typecheck`, `npm run test`, `npm run build` (`dist/` produced).
- Fresh `.dev-framework/review.md` covering this session's diff; commit locally
  (never push).
