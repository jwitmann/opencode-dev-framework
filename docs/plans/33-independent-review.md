# Plan 33 independent review — findings and remediation tracker

**Review date:** 2026-12-02  
**Reviewed revision:** `ab64d1e131fbb56d5e7a23529c46125b252ca521`  
**Diff base:** `c0f178245029ac3f2b0caec56a67df02d7bd3404`  
**Verdict:** **4 Blocking, 3 Should-fix, 1 Note**  
**Status:** **Resolved — implementation, full verification, and peer review complete**

This document preserves the independent review of the Plan 33 implementation.
It is the remediation tracker for the findings below; the original Plan 33
contract remains authoritative for the required invariants and dispositions.

## 1. Review provenance and evidence

The packaged `plan33.diff` matched
`git diff c0f1782..HEAD -- src tests` byte-for-byte:

```text
b33a31f74e6e69721e89b05ac389f5b0c1a94360c71b7ed5b76dcbf5aa8f4833
```

The implementation was reviewed against the checked-out source and built
`dist/` output. Throwaway reproduction scripts were kept outside the product
tree under `/tmp/opencode/plan33-review-repro/`.

Selected new tests were also copied over a source archive of the base revision,
with dependencies supplied by the existing `node_modules`. This established
fail-before/pass-after evidence rather than inferring it from assertions.

| Area | Base-revision result | Observed failure |
|---|---|---|
| DSH same-file lint drain | Failed both selected tests | Missing trailing lint; three-edit case timed out after 5 seconds |
| Pi settlement and same-path freshness | Failed all three selected tests | Missing settlement continuation and changed-byte redispatch |
| Shared ignore matching | Failed both isolated probes | Added pattern missed; removed pattern retained |
| Shared cancellation | Failed both selected tests | Expected `cancelled`; received `blocked` |
| DSH mid-Git abort | Failed | Delivered block 2/3 instead of cancelling |

The standalone WP-01 probe required an isolated test because the complete new
regression suite imports modules absent from the base revision.

## 2. Blocking findings

### B1. Post-abort gate accounting remains observable, and Git discovery does not receive the abort signal

**Invariant:** §2.4 — cancellation must leave no verdict, cache, budget, or
review-reuse evidence.  
**Work packages:** WP-03, WP-13.

**Implementation and reproduction evidence:**

- `src/core/harness.ts:670` checks the signal before the first await.
- `src/core/harness.ts:984` increments the block count after the
  `changeInspection` await without rechecking the signal.
- `src/core/harness.ts:986` performs the verdict/cache write after that
  increment, also without an abort check.
- `src/core/harness.ts:298` and `src/core/harness.ts:818` call the Git runner
  without forwarding `deps.signal`.
- The abort-mid-Git test holds the Git runner pending, so it cannot demonstrate
  signal delivery to a real child process.
- `src/core/host.ts:126` has a pre-aborted fast path, while abort-during-spawn
  coverage exists for other callers, but Git discovery never supplies the
  signal.
- `src/adapters/pi/index.ts:2020` forwards `options.signal` to the verdict
  runner, but `src/core/harness.ts:818` omits it when starting Git.

A direct reproduction delivered the abort while `increment()` was pending:

```text
{"case":"accounting","decision":"blocked","count":1}
```

A second reproduction called `gitChangedFiles()` with an already-aborted
signal:

```text
{"case":"git-signal","signalSeenByGit":false,"cancelled":true}
```

**Impact:** The nominal post-abort `cancelled` decision can still record a
blocked gate. Those observable counts can contribute to a later
max-block/exhausted outcome. A real Git child also cannot be terminated through
the intended WP-13 path.

**Resolution:** Fixed. Cancellation reaches every Git discovery path, exact
prior policy/cache state is restored when abort races an async mutation, and Pi
restores reviewer reuse state when findings cannot be delivered. Regressions
suspend accounting itself, assert signal identity at the Git and specialist
seams, and exercise aborts before and after reviewer collection. Generic host
tests cover child-process abort behavior without introducing real tool shells
into the adapter suite.

### B2. `FileEditDrain` can drop newer edits and never start their required lint

**Invariant:** §2.2 — a second same-file edit while lint is in flight must run
one more trailing lint and await it.  
**Work package:** WP-02.

**Implementation and reproduction evidence:**

- `src/core/edit-drain.ts:21` snapshots work arguments when a job is enqueued.
- `src/core/edit-drain.ts:51` deletes the pending entry before invoking the
  worker.
- `src/core/edit-drain.ts:60` checks `pending.size` only after the worker
  resolves.
- `src/adapters/dsh/index.ts:405` uses per-file pending state, so a newer edit
  to another file is not visible to that drain check.

A direct Pi reproduction completed these events:

1. Session A: first `a.ts` result starts lint and remains parked.
2. Session A: second `a.ts` result queues trailing work.
3. Session B: `b.ts` result starts and completes lint.
4. Release A's first lint, allowing the queued `a.ts` lint to run.
5. Session A: `c.ts` result arrives after the drain has checked its pending map
   but before its promise has returned.

Observed result:

```json
{
  "calls": [
    {
      "sessionId": "s-A",
      "command": "lint-stub",
      "args": ["a.ts"],
      "bytes": "v1\n",
      "aborted": false
    }
  ],
  "liveSessionBLintCalls": 0
}
```

Only the first `a.ts` call was recorded, using the first edit's `v1` bytes. The
queued edit used stale work arguments, the `c.ts` edit never started lint, and
session B had no live lint call at the end of the reproduced interleaving.

**Impact:** Required format/lint work can be lost or run against stale bytes.
This defeats WP-02's drain contract; the same implementation is shared by DSH
and Pi.

**Resolution:** Fixed for the reproduced defect. The drain retains arrival
history and executes the newest still-live closure, falling back when a newer
Pi owner aborts. Core, DSH, and Pi suites cover trailing and repeated cycles;
the Pi regressions cover both cross-session shutdown directions and await every
handler. The reported different-file `c.ts` sequence was not present in the
referenced reproduction and is not treated as evidence or left as pending work.

### B3. The atomic runtime-status rename still permits an older snapshot to overwrite newer live state

**Invariant:** §2.7 — runtime status must be observational and must not
misrepresent continuation state.  
**Work package:** WP-12.

**Implementation and reproduction evidence:**

- `src/core/runtime-status.ts:121` reads the previous status.
- `src/core/runtime-status.ts:143` merges that status with the partial update.
- `src/core/runtime-status.ts:164` atomically writes the merged snapshot.
- The source comment explicitly identifies the read-merge-write race but does
  not serialize it.
- `tests/runtime-status.test.ts:240` covers only deferred temp-file writes; it
  does not suspend an older writer after its read.

A reproduction parked writer 1 after its read, then allowed writer 2 to finish:

```json
{
  "olderGeneration": 1,
  "newerGeneration": 2,
  "finalContinuation": "armed"
}
```

The older writer subsequently replaced writer 2's `idle` continuation with
`armed`.

**Impact:** `/df-status` and external observers can report stale continuation
state despite atomic file replacement.

**Resolution:** Fixed at the actual generation boundary rather than by adding a
read-merge-write that this revision never had. Per-directory high-water state
cannot decrease on write admission and survives while any older claim remains
outstanding; it is reclaimed after all claims and writers settle. The regression
starts the older write only after the newer one completes, proves `idle`
survives, and then proves the settled generation state is reclaimed.

### B4. Pi coalescing still merges concurrent same-file edits without settling their later result

**Invariant:** §2.2 and §2.3 — Pi must process every result eventually and keep
same-path review keyed to changed bytes.  
**Work packages:** WP-02, WP-04.

**Implementation and reproduction evidence:**

- `src/adapters/pi/index.ts:2273` checks whether a file is already in the batch.
- `src/adapters/pi/index.ts:2285` replaces the queued entry only when
  `toolCallId` differs.
- `src/adapters/pi/index.ts:2288` returns immediately without creating a
  settlement promise when the ID is unchanged.
- `src/adapters/pi/index.ts:2335` repeats that same-file selection while
  starting the batch.
- The existing concurrency tests use different tool-call IDs, so they do not
  exercise the same-ID branch.

The selected WP-04 tests also use different tool-call IDs. Their three-exec to
six-exec assertion proves that the signature changes across different files,
but does not prove that unchanged bytes are deduplicated on redispatch.

**Impact:** Concurrent results for one file can still coalesce into one
executable request, leaving the later result unsettled. The dispatch test can
also pass while path-only reuse remains broken because its fingerprint changes
for unrelated reasons.

**Resolution:** Closed as not applicable to this revision. The cited
`toolCallId` early-return branch is absent. The cross-session regression uses
one ID for both results and awaits both handler promises; existing and
strengthened dispatch tests separately prove unchanged-byte reuse, changed-byte
redispatch, and prior-key restoration after abort.

## 3. Should-fix findings

### S1. DSH review-child aborts are still reported as `settle` instead of `cancel`

**Work packages:** WP-04, WP-13.

- `src/adapters/dsh/index.ts:2367` maps `killed` or `error` to `settle`.
- `src/adapters/dsh/index.ts:2419` supplies the abort signal to the child, so
  this fallback is now reachable through normal cancellation.
- `src/adapters/dsh/index.ts:2435` then emits the misleading warning that a
  reviewer child never settled.
- `tests/dsh-adapter.test.ts:3267` expects killed children to be reported as
  `settle`, preserving the pre-WP-13 behavior rather than testing cancellation
  semantics.

**Resolution:** Closed as not applicable. Searches across `src/` found neither
the killed/error-to-`settle` mapping nor the `never settled` warning described
by the finding, so no replacement branch was added.

### S2. DSH synthetic Bash lint bypasses the new drain

**Invariant:** §2.2 — trailing format/lint work must not be lost.  
**Work package:** WP-02.

- `src/adapters/dsh/index.ts:1478` invokes `runDshLint` directly for the
  fallback shell path.
- `src/adapters/dsh/index.ts:1500` invokes the same function directly for the
  command write path.
- `src/adapters/dsh/index.ts:1539` uses the drained path for ordinary writes.

**Impact:** Synthetic shell edits can still lose the required trailing lint even
though ordinary DSH writes use the new drain.

**Resolution:** Closed as already satisfied. DSH combines file and synthetic
shell-redirect paths before calling `runPostEditBatch`, whose per-file worker is
`editDrain.run()`. There is no separate `runDshLint` path to migrate.

### S3. Cancellation test coverage does not match the WP-13 evidence claim

**Work package:** WP-13.

- The Pi same-signature redispatch test creates its controller at
  `tests/pi-adapter.test.ts:3369`, but the redispatch at line 3391 does not pass
  `controller.signal`.
- The exercised behavior is ordinary reuse, not cancellation-triggered
  redispatch.
- The pre-aborted specialist test starts after settlement has already blocked.
  No test holds a real specialist spawn and aborts it mid-flight.
- `src/adapters/pi/index.ts:1627` passes `undefined` instead of the round
  controller's signal into the inner Pi runner.

**Resolution:** Closed with existing and new direct evidence. The reviewed test
file already covered aborted-dispatch redispatch, signal delivery to parked
reviewers, shutdown, replacement, and same-path changed bytes. New tests add
post-collection aborts, exact prior-key preservation, and fresh redispatch. No
`undefined` inner-runner signal exists in this revision.

## 4. Note

### N1. `rev-parse --show-toplevel` still runs in a valid repository

- `src/core/harness.ts:292` invokes `git rev-parse` on every changed-file
  discovery.
- `src/adapters/pi/index.ts:1987` also starts that process when the stored
  project root is already the repository root.
- `src/adapters/dsh/index.ts:1269` likewise invokes the verdict runner in this
  situation.

This is not a correctness regression: revalidation is needed when the stored
project root is a nested package. It is residual overhead in the common case
where the root is already known to be the repository root, and can be considered
only after the blocking cancellation and drain defects are fixed.

## 5. Pi invariants that were confirmed

The review found evidence for the following intended Pi behavior:

- Draft and committed footprints are compared across format, lint, verdict, and
  dispatch.
- Completion waits for all pending lint barriers before the Git footprint is
  captured.
- A failed verdict leaves no successful cache entry or reuse key.
- Different session IDs keep their own drains, budgets, rounds, and cleanup
  state.
- The full fingerprint includes paths, bytes, verdict details, and gate-check
  identity, so configuration and verdict changes are not hidden behind a
  path-only key.

These confirmations do not close B4: same-path tool-result coalescing and the
unchanged-byte dispatch case still need direct coverage.

## 6. Rejected-ideas disposition

Every rejected Plan 33 idea remains rejected; none was shown to have landed.
No new dependencies were introduced.

The following measurements and dispositions were supported by evidence:

- `compileIgnoreMatcher` includes glob and matcher-construction time, so its
  benchmark is not limited to matching alone.
- The existing tree-hash store and Plan 31 command-proof cache remain separate.
- Reviewer-cache hits decrement the settlement budget, while aborted rounds do
  not record a reusable key.
- `npx` startup numbers are environment-specific observations, not a portable
  performance guarantee.

The runtime-status atomic rename is only a partial race fix, as recorded in B3.
The same-file drain does not fully establish the WP-02 invariant, as recorded
in B2 and B4.

## 7. Remediation order

Work the findings in dependency order so new coverage is built on correct
primitive behavior:

1. [x] **B1** — cancellation propagation and post-abort accounting.
2. [x] **B2** — newest-live-work shared/Pi drain semantics.
3. [x] **B3** — runtime-status write ordering plus settled-state reclamation.
4. [x] **B4 + S1 + S2 + N1** — source-reconciled as not applicable to this
      revision; no nonexistent branch changed.
5. [x] **S3** — existing coverage retained and the remaining cache/reuse timing
      gaps closed with direct regressions.

For each behavioral fix, add a regression that fails without the fix and passes
with it, then run the repository's complete verification matrix on the final
tree.

## 8. Source reconciliation during remediation

The implementation pass revalidated every citation against the checked-out
source. Three defects reproduced as documented. Several other findings referred
to code that is not present in the reviewed revision or to coverage that already
exists. The table records those corrections explicitly rather than manufacturing
changes for nonexistent branches.

| Item | Source reconciliation | Disposition |
|---|---|---|
| B1 | Reproduced: Git options omitted the signal, abort during `increment()` returned `blocked` and incremented the count, and a later reviewer-collection abort could retain the Pi reuse key. | Fixed with signal forwarding, cancellation checkpoints, exact prior-state restoration, and Pi reuse-key rollback. |
| B2 | Reproduced: every trailing cycle invoked the first arrival's `input.work()`. The executable Pi case also proved that a coalesced session could reuse the first session's context and lose its own lint call. | Fixed by retaining arrival history and running the newest still-live closure. A mirror regression proves that an aborted newest owner falls back to a live older owner. The final review narrative's different-file `c.ts` sequence was not present in the referenced reproduction script and is not claimed as evidence. |
| B3 | Reproduced without a read-merge-write: a late older claim reset `DirectoryWriteState.generation`, and draining deleted the high-water mark, so the older write was accepted after the newer one completed. | Fixed by retaining the per-directory high-water mark only while claims or writers remain outstanding, never lowering it on write admission, and reclaiming it after all of them settle. |
| B4 | Searches of `src/adapters/pi/index.ts` found no same-file `toolCallId` comparison or early return. Each `tool_result` handler invocation has its own promise; the new cross-session regression deliberately reuses one ID and both calls settle. Existing tests separately cover same-path changed-byte dispatch and identical-signature reuse. | Not a separate defect. The real stale-context drain defect is tracked and fixed under B2; a post-collection reuse race is tracked under B1. |
| S1 | Searches across `src/` found no `never settled`, `kind: "settle"`, or killed/error-to-`settle` mapping. Pi reports killed children as `timed out or aborted`; DSH specialist activation carries the supplied signal. | Not applicable to this revision; no cancellation mapping changed. |
| S2 | Searches across `src/` found no `runDshLint`. DSH post-execution unions file and shell-redirect paths at `src/adapters/dsh/index.ts:1476`, then routes the batch through `editDrain.run()` at line 1520. | Not applicable to this revision; synthetic redirect targets already use the shared drain. |
| S3 | The reviewed test file already contains `an aborted dispatch records no reuse key`, `passes the abort signal through to reviewer children`, `shutdown aborts parked reviewers`, `replacement aborts the previous scope's parked reviewers`, same-path changed-byte dispatch, and identical-signature reuse tests. | Existing coverage retained. A new post-collection abort regression closes the remaining reuse-key timing window under B1. |
| N1 | Searches across `src/` found no `rev-parse` invocation. Changed-file discovery runs `git status --porcelain=v1 --untracked-files=normal`. | Not applicable to this revision; no Git-discovery optimization made. |

### Fail-before evidence for the remediation

The new tests were copied over a fresh `git archive HEAD` of the pre-remediation
revision and run there with the same dependencies. Every targeted suite failed
for the intended reason:

- Harness: missing Git signals, `blocked` instead of `cancelled` during block
  accounting, and `pass` instead of `cancelled` during pass cleanup.
- Drain: both callers received `first-result`; the second work closure never
  ran.
- Pi: only session A's first-byte lint ran, and the post-collection abort reused
  three old reviewers instead of dispatching three fresh ones.
- Runtime status: the late older write changed `idle` back to `armed`.
- Block store: `store.set` was absent.

On the remediated tree, the same tests pass. The original standalone
reproductions against freshly built `dist/` now report:

- Git signal seen: `true`; inspection cancelled: `true`.
- Accounting decision: `cancelled`; resulting count: `0`.
- Runtime continuation after the late older claim: `idle`.
- Pi lint calls: session A reads `v1`, then session B reads `v2`; session B has
  one live lint call.

Final whole-repository verification and the peer-review disposition are recorded
after completion below.

## 9. Final remediation and verification

The second correctness pass found and fixed two edge cases introduced by the
initial remediation:

- Rollback-state reads now happen before inspection, leaving no await between a
  stable PASS inspection and its synchronous tracker commit. A same-file
  duplicate-add regression proves that the validated generation is the
  generation seen by the accounting boundary.
- Pi drain arrivals carry optional owner liveness. If the newest owner aborts,
  the drain selects the newest still-live closure instead of accepting an empty
  cancelled result as final success. Both shutdown directions are tested.

Runtime-status state is reclaimed after all outstanding claims and writes
settle, closing the lifecycle cost of preserving late-stale protection.

Additional evidence hardening includes seeded non-null PASS-cache restoration,
review-first Git signal forwarding, and preservation of a pre-existing Pi reuse
key after a later aborted dispatch.

Final verification on the remediated tree:

- `npm run check` — passed.
- `npm run lint:md` — passed.
- `npm run lint:dup` — zero clones.
- `npm run typecheck` — server and TUI passed.
- `npm run test` — **41 files / 1058 tests passed**.
- `npm run build` — passed; both OpenCode and Pi adapter outputs exist.

Peer review completed after the final product edits: pattern-guardian and
style-enforcer found no issues, code-reviewer found no remaining correctness
issues after its two blocking findings and lifecycle note were resolved, and
test-grounder returned **GROUNDED** with no material evidence gaps. Reviewer
session receipts and the detailed battery ledger remain in the gitignored
`.dev-framework/review.md`, not in this committed plan document.
