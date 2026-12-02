# Plan 33 — Cross-adapter hot-path correctness and performance remediation

**Status: implementation and independent-review remediation landed
2026-12-02 — slices 1–7 per checklist §47, plus DSH dispose hardening,
review-coverage / ancestry-sharing / null-constitution dispositions, and the
review-driven cancellation, drain, and runtime-ordering fixes. Measurements
and conditional dispositions recorded below.**

**Audited revision:** `c0f178245029ac3f2b0caec56a67df02d7bd3404`.

**Post-implementation review:** [Independent findings and remediation tracker](33-independent-review.md)
— resolved with full verification and peer review; source reconciliation
recorded for citations that did not apply to this revision.

This document converts the OpenCode, DSH, Pi, and shared-core hot-path audit
into an implementation plan. It covers every reported finding, including the
low-priority and conditional items. It does not authorize every idea: each
work package below is classified as **implement**, **measure first**,
**conditional**, or **leave unchanged**.

The governing rule is:

> Optimize orchestration, obsolete work, and immutable package data without
> weakening any guard, review duty, changed-file coverage, completion check,
> race revalidation, or adapter-specific completion contract.

No product code or configuration behavior is changed by this plan itself.

## 1. Scope and objectives

### 1.1 Covered execution paths

| Area | OpenCode | DSH | Pi |
|---|---|---|---|
| Initialization | Plugin setup and per-project state | `apply(ctx)` mount and shared project state | Extension factory, project generation, and session scope |
| Prompt/context | Cached constitution and roster injection | Pre-step injection per session/config revision | Change-only prompt sections on `before_agent_start` |
| Pre-execution | `execute.before` plus defense-in-depth `permission.evaluate` | `tools/pre-execute` | `tool_call` |
| Post-execution | `execute.after` lint plus filesystem fallback | `tools/post-execute` format then lint | `tool_result` format then lint |
| Completion | Idle hook plus event fallback | Pre-terminal `turn-stopping` plus `steer` | `agent_before_settle` continuation |
| Review specialists | No automatic child fan-out | Up to three read-only child activations | Up to three bounded reviewer child processes |
| Shared work | Config/rules, glob and shell guards, Git discovery, fingerprints, review/pre-flight duties, gate commands, lint/format, runtime status | Same shared core | Same shared core |

### 1.2 Objectives

1. Fix correctness and concurrency defects before building more caching or
   scheduling on top of them.
2. Remove avoidable recurring work whose result cannot affect enforcement.
3. Reduce wall-clock latency with bounded parallelism only where operation
   independence is established.
4. Cancel obsolete work without converting cancellation into a red gate or a
   successful result.
5. Make expensive specialist dispatch fresh, bounded, and non-duplicative.
6. Improve command-configuration guidance, especially recurring `npx` startup
   cost, without rewriting user commands.
7. Add counters and regression benchmarks before undertaking conditional
   cross-session redesigns.

### 1.3 Non-goals

- No second tree-hash cache and no Plan 31 Proposal C command-proof cache.
- No scoped-verification shortcut presented as conclusive completion evidence.
- No caching of review substance, review freshness, pre-flight presence, Git
  state, or arbitrary command success across enforcement boundaries.
- No transparent rewriting of configured `npx`, package-manager, formatter,
  linter, test, or acceptance commands.
- No removal of OpenCode's permission layer to save parsing work.
- No unbounded filesystem or subprocess concurrency.
- No new runtime dependency for async mapping, caching, logging, or
  cancellation.
- No live model runs unless separately needed and explicitly approved, with an
  explicit model on every invocation.

## 2. Non-negotiable correctness and enforcement invariants

Every implementation slice must preserve all of the following.

### 2.1 Pre-execution and post-execution

1. Pre-flight remains a live pre-edit hard block in standard/strict and runs
   before ordinary guardrails. Actual edits must continue to observe artifact
   creation, deletion, and emptying without a stale presence cache.
2. Protected-path and dangerous-command decisions must not change. OpenCode's
   `execute.before` and `permission.evaluate` layers both remain unless a
   separately reviewed host-contract change says otherwise.
3. Read-only tools and non-mutating calls may bypass irrelevant artifact I/O,
   but not any check that actually applies to them.
4. Every potentially partial write is tracked before returning on tool error.
   Tracking is never traded away to avoid lint work.
5. Formatter recursion suppression remains intact. Formatting precedes linting
   for each applicable edit pipeline.
6. A lint result for earlier bytes is never the only lint evidence for later
   same-file content. Same-path aliases and project replacement must not
   confuse operation identity.
7. Duplicate-path tracker additions intentionally advance generation. Do not
   change this to Set-size-change-only generation updates.
8. Strict completion lint remains even after per-edit lint. Per-edit success
   does not prove the final tree.

### 2.2 Review and completion

1. Review remains substantive, covers every applicable changed file, and is
   fresh after same-file re-edits. Pathnames alone are not review identity.
2. The top-level session owns the review artifact. Specialist children report
   findings but never write the parent's artifact.
3. Tracker plus Git discovery remains. An empty event tracker does not prove
   an empty worktree.
4. Initial and trailing Git/file-set/content revalidation both remain. The
   first fingerprint is never reused as the post-await fingerprint.
5. Regular-file identity remains content-based. Do not replace SHA-256 with
   `mtime/size`; unreadable inputs remain conservative cache misses.
6. Only stable, genuinely clean, actually-ran completions populate the
   existing pass cache. Failed, cancelled, vacuous, or unstable evaluations
   do not.
7. Explicit `dev_framework_verify` / `/df-verify` remains live and uncached.
8. Gate failures are aggregated as today. Typecheck/test concurrency,
   bounded changed-file linting, and declaration-ordered acceptance checks
   are preserved.
9. Block budgets, no-progress stand-down, tracker cleanup, and contract
   weakening policy remain core-owned and per session.
10. Deferred commands are unknown/deferred, never PASS. A cached or deferred
    summary must describe its actual provenance.

### 2.3 Adapter completion contracts

1. A red standard/strict DSH verdict still uses `steer` as a behavioral
   completion block. An aborted turn must not be woken. `followup` remains a
   degraded fallback, not equivalent evidence of a pre-terminal block.
2. Pi preserves other extensions' entries and continuation proposals. One
   settlement produces at most one ODF continuation, and stale generations
   cannot wake replacement sessions.
3. OpenCode remains a bounded continuation at idle, not a claimed synchronous
   veto. The hook and event fallback must not double-run one boundary.
4. Cancellation is distinct from failure and success. It must not advance
   block/no-progress accounting, populate a PASS cache, or emit a continuation.
5. Reviewer/model selection is never silently changed. Specialist dispatch
   remains review-block-only, bounded, and exactly-once for folded findings.

## 3. Evidence and measurement limits

### 3.1 Directly reproduced or source-derived defects

| Finding | Evidence standing |
|---|---|
| Mutable session-ignore arrays leave stale compiled matchers | Directly reproduced in both directions: compile→add still fails to match; compile→remove still matches |
| DSH/Pi can skip the only lint of final same-file content | Source-derived interleaving; existing Pi test pauses formatting, not the linter |
| Pi gate-only single-flight permits overlapping settlement policy and specialist handling | Source-derived interleaving; no deferred-specialist overlap test found |
| Pi specialist signature reuses same-path results after content edits | Source-derived key: reason plus sorted filenames only |
| DSH pre-aborted turns can run full completion work | Source-derived ordering; abort check occurs only near steering |
| Raw in-flight path keys alias incorrectly and cross project generations | Source-derived key construction |

The source-derived defects still require fail-before behavioral tests. A
plausible interleaving is not a substitute for reproducing it in the adapter
harness.

### 3.2 Local warm-cache microbenchmarks

These measurements are from this Linux/Node checkout. They are not production
harness benchmarks and must not be presented as universal savings.

| Operation | Observed result | Interpretation |
|---|---:|---|
| `npx biome lint src/core/logger.ts`, six alternating runs | 412.3 ms mean | Portable package-runner default has substantial recurring startup cost here |
| `./node_modules/.bin/biome lint …` | 81.3 ms mean | POSIX local-shim alternative |
| `node node_modules/@biomejs/biome/bin/biome lint …` | 79.2 ms mean | Direct Node package-entrypoint alternative; about 330 ms saved per invocation here |
| Four-file direct Biome lint, sequential | 317.1 ms mean | Benchmark used genuinely file-scoped `{file}` commands |
| Four-file direct Biome lint, bounded parallel | 88.5 ms mean | Supports restricted lint parallelism only, not blanket formatter/command parallelism |
| 100 files × 64 KiB, sequential fingerprint pass | 59 ms | Full stat/read/SHA-256 pass |
| Same fingerprint set, bounded four-way | 37.5 ms | Latency improvement only; bytes read and hashes computed do not decrease |
| Full stubbed inspections over that fixture | About 122–131 ms | Context for fingerprint share, not a production gate total |
| Missing pre-flight artifact lookup | About 0.243 ms | Small per-call cost, but irrelevant calls can avoid it entirely |
| Present pre-flight artifact lookup | About 0.361 ms | Live reads for real edits remain mandatory |
| Core emitted debug record, redirected stderr plus stat/append | About 0.485 ms | Specific to the core file logger; not transferable to DSH/Pi sinks |
| Level-filtered debug call | About 0.0004 ms | Existing minimum-level gate is cheap |
| Stderr-only info record | About 0.008 ms | File I/O dominates the measured core debug record |
| Ten warm shared template scans | 8.7 ms mean | Understates DSH mirror cost and Pi reviewer-child amplification |
| Twenty warm Git status runs | 74 ms total; 3.7 ms/run | Explains why duplicate-session suites/inspections deserve measurement, not why revalidation should be removed |
| Six config-name stat probes | About 0.046–0.053 ms/scan | Already cheap and throttled; not a priority |
| Allowed file guard | About 0.002 ms | Not a bottleneck |
| Allowed shell guard with redirect scanning | About 0.006 ms | Parse reuse is primarily simplification |
| Sequential stat/read/SHA-256 of 26 core files | 11.7 ms/pass | Another large-changeset illustration, not a normal-session constant |

### 3.3 Statically counted amplification

These are exact operation counts from the audited source and template layout,
not latency measurements:

- One Pi template drift scan: **11 recursive directory reads plus 20
  source/destination file-read attempts**.
- A fresh Pi parent review cycle with three reviewer children can schedule
  **nine scans**: parent session start, first turn, settlement, plus session
  start and first turn for each child. That is statically equivalent to **99
  directory reads and 180 source/destination read attempts**, before version
  reads and snapshot writes.
- One DSH drift check with the skill mirror: **12 directory listings and 28
  file-read attempts**.
- OpenCode can tokenize a safe POSIX shell command four times across its two
  enforcement layers; DSH twice in pre-execution; Pi once. These counts do not
  make parsing a high-priority latency issue—the measured guard cost is tiny.

### 3.4 Workload evidence

Plan 31's session survey found 313 review-reason blocks among 328 total blocks
in its sample. That supports avoiding repeated specialist/model work and
retaining review-first command deferral. It does not count specialist launches
or prove how often cross-session gate coalescing would hit.

### 3.5 Existing optimizations to preserve, not re-propose

- One-second config-stat throttle, parsed-config cache, and reload generation
  guard.
- WeakMap-based glob compilation for immutable arrays.
- Concurrent typecheck/test, bounded changed-file linting, and a shared
  four-slot lint limiter.
- Content-hash PASS cache with tracker/Git/file-set and trailing revalidation.
- Review-first deferral of repository commands on blocking review failures.
- Same-session completion single-flight on all adapters.
- Pi change-only prompt sections and goal-registration boolean.
- DSH format re-entrancy suppression, path deduplication, continuity promise
  memoization, and pending-specialist caps.
- Pi specialist fan-out bounded to three and generation/abort checks around
  gate and reviewer awaits.
- Bounded subprocess output, lint feedback, structured findings, and folded
  specialist summaries.

## 4. Prioritized work register

| ID | Work package | Adapters | Class | Dependency / decision |
|---|---|---|---|---|
| WP-01 | Session-ignore matcher invalidation | All | Implement first | Confirmed correctness defect |
| WP-02 | Final-content lint drain plus normalized operation identity | DSH, Pi | Implement first | Design before multi-file parallelism |
| WP-03 | Whole-settlement Pi single-flight | Pi | Implement first | Correctness/concurrency defect |
| WP-04 | Content-aware specialist identity | DSH, Pi | Correctness first, optimization second | Pi stale reuse must be fixed before broader deduplication |
| WP-05 | Direct-local-tool configuration guidance | All/config | Implement | Documentation-only slice is independently shippable |
| WP-06 | Eligibility and one-time initialization early-outs | All, mainly OpenCode/DSH/Pi call paths | Implement | Use shared policy predicates; no copied exemptions |
| WP-07 | Pre-commit probe single-flight and lint-disabled suppression | All | Implement | Per project generation; all waiters still lint |
| WP-08 | DSH early abort exits | DSH | Implement | Mid-run cancellation remains WP-13 |
| WP-09 | Runtime-status/drift coalescing and ordered writes | All, amplified on DSH/Pi | Implement | No long-lived project-drift cache |
| WP-10 | Restricted multi-file post-edit scheduling | DSH, Pi | Implement narrowly | WP-02 first; lint-only first slice |
| WP-11 | Bounded completion fingerprint/stat latency | All | Implement | Preserve both snapshots and deterministic keys |
| WP-12 | Specialist dispatch efficiency and prompt compaction | DSH, Pi | Implement after WP-04 | No filename-only reuse or duplicated findings |
| WP-13 | Actual cancellation of obsolete DSH/Pi work | DSH, Pi | Careful design, then implement | Explicit cancelled outcome; retain generation checks |
| WP-14 | Quiet-path logging and diagnostic output bounds | All | Implement selectively | Preserve enforcement and failure evidence |
| WP-15 | Low-priority independent cleanups | Shared/adapter-specific | Batch only with tests | Several items are measure-first or conditional |
| WP-16 | Reload, constitution, roster, and lookup single-flight | Shared/OpenCode/Pi | Narrow implementations; some deferred | Null constitution needs invalidation semantics |
| WP-17 | Cross-session inspection coalescing | OpenCode, DSH only | Measure first / conditional | Never share Pi verdicts or per-session policy state |
| WP-18 | Lifecycle memory cleanup and liveness lookup | DSH, Pi | Conditional on verified host lifecycle | No arbitrary TTL eviction of evidence |
| WP-19 | Rejected and unchanged costs | All | Leave unchanged | Guardrails against unsafe future “optimizations” |

## 5. Phase 0 — Correctness baseline

### WP-01 — Repair session-ignore matcher invalidation

**Current behavior.** `compileGlobMatchers` caches by array identity.
`dfIgnore` mutates that same array with `push`/`splice`. Once compiled, the
WeakMap entry no longer represents the array contents. This can make the
completion gate ignore either too little or too much.

**Selected design.** Keep identity-based caching for genuinely immutable
config arrays, and add an explicit invalidation operation for the exceptional
mutable session-ignore array. Invalidate once after each command invocation
that actually adds or removes at least one pattern. No-op additions/removals
need not invalidate. Update the current comment claiming in-place mutation
“keeps the matcher cache hot”; that statement is incorrect once the array has
been compiled.

An immutable replacement-array design is acceptable only if every live state
reference is updated atomically across all adapters. Do not choose it merely
to avoid a small invalidation helper if it broadens lifecycle risk.

**Fail-before tests.**

1. Compile an empty session array, add `scratch/**`, and verify the next match
   excludes `scratch/note.txt`.
2. Compile a non-empty array, remove the pattern, and verify the file becomes
   coverable again.
3. Re-add a removed pattern and verify matching returns to the fresh-array
   result.
4. Drive full completion inspection after add and remove, including review
   coverage and PASS-cache inputs—not only the pure matcher.
5. Exercise add/remove through OpenCode, DSH, and Pi command surfaces.
6. Prove immutable config arrays still reuse compiled matchers and that an
   unchanged no-op `/df-ignore` does not create a new matcher generation.
7. Cover `--store` plus the caller's normal config refresh so session and
   persisted ignore behavior do not diverge.

**Acceptance.** Matching after every mutation equals matching a newly created
array with the same contents, while immutable-array caching remains in place.

### WP-02 — Guarantee a final-content lint and normalize operation identity

**Current behavior.** DSH and Pi use a raw-path `inflight` Set around the whole
format/lint operation. A second same-file result is skipped even when the
first linter is already checking old bytes. Raw keys also treat `a.ts`,
`./a.ts`, and an absolute spelling as different files, while equal relative
names from old and new project generations can collide.

**Required state model.** Replace the boolean whole-operation guard with a
per-file drain state keyed by:

- project generation identity; and
- lexically normalized absolute path, using existing path helpers. Do not use
  `realpath`, which adds I/O and changes symlink semantics.

The state must distinguish at least:

- an active formatter window, used to suppress formatter-generated re-entry;
- an active lint input generation;
- whether another genuine edit arrived while work was active; and
- a queued/trailing drain request.

A second edit while lint is running must schedule another cycle. Multiple
edits may coalesce into one trailing cycle, but edits arriving during that
cycle must keep the drain armed until a quiescent final lint exists. A fixed
“maximum one retry” that can drop the last edit is insufficient.

Formatter attribution must be explicit. If the host cannot distinguish a
formatter-generated notification from an unrelated edit during the formatter
window, choose the conservative behavior that still yields a lint of the final
bytes and document the formatting limitation. Do not introduce an unbounded
format/re-entry loop. The initial implementation may keep formatter execution
serial per file while draining trailing lint generations.

**Feedback contract.**

- A superseded lint result must not be presented as the final current-tree
  result.
- The final drained outcome must reach the same-turn feedback surface.
- Result order remains deterministic by input path and generation.
- Formatter failures, linter failures, timeouts, and skipped ghosts retain
  their existing meanings.
- Standard mode cannot rely on `gate.lint_changed` as a backstop because it is
  normally disabled there.

**Fail-before tests.**

1. Pause the first linter, apply a second same-file edit, release the first,
   and require a later lint whose input is the final bytes.
2. Repeat with a third edit during the trailing lint; require another drain,
   not a one-retry cutoff.
3. Retain the existing paused-formatter recursion case and prove no duplicate
   formatter loop or duplicate stale feedback.
4. Cover relative, `./`-prefixed, and absolute aliases for one file.
5. Replace the project while old work is paused; identical relative names must
   not suppress new-generation work or allow old feedback into the new scope.
6. Prove error-status writes are still tracked before any lint decision.
7. Verify final lint findings reach both DSH and Pi in standard mode.
8. Verify deletion/ghost handling and the format-before-lint contract.

**Acceptance.** Every quiescent same-file edit sequence ends with lint evidence
for the final observed bytes, without cross-generation suppression or
formatter recursion.

### WP-03 — Extend Pi single-flight across the whole settlement

**Current behavior.** `inFlightGate` is released immediately after
`runCompletion`, before verdict handling and specialist dispatch. A second
settlement can inspect and advance policy again while the first settlement's
reviewers remain active, then continue without the first dispatch's findings.

**Selected design.** Hold the existing per-session settlement ownership from
before completion inspection through:

1. completion evaluation;
2. generation/abort checks;
3. verdict handling;
4. specialist dispatch and findings folding;
5. final continuation/runtime-status decision; and
6. cleanup in one `finally` covering every return and throw path.

This remains per session, not factory-global. Different sessions must retain
independent concurrency. Preserve the existing pass/stand-down reset of
specialist dispatch state and the filtering/composition of incoming entries.

**Fail-before tests.**

1. Hold specialist dispatch open, invoke a second settlement for the same
   session, and require one completion inspection, one block-state
   advancement, one reviewer fan-out, and one continuation.
2. Verify the second call does not emit a continuation lacking the first
   dispatch's findings.
3. Verify another session can still settle independently.
4. Release on pass, stand-down, abort, generation replacement, specialist
   failure, and unexpected throw so a later live settlement is not wedged.
5. Preserve other extensions' entries and exactly-once ODF entry replacement.
6. Keep existing idempotence, abort, fork/resume, and stale-replacement tests
   green.

**Acceptance.** At most one ODF settlement policy pipeline is active per Pi
session, including its reviewer phase.

### WP-04 — Make specialist identity content-aware before reusing findings

**Current behavior.** DSH suppresses only pending reviewers, so an unchanged
completed review block can launch all three again. Pi deduplicates completed
dispatch, but its key is only `reason + sorted changed-file names`; changed
bytes at the same paths can incorrectly reuse old findings.

**Correctness requirement.** A specialist signature must represent at least:

- the review-block reason and exact ordered scope;
- current changed-file content identity, not only names or mtimes;
- session/project generation;
- relevant resolved review configuration; and
- reviewer brief identity/content, including project overrides.

Tracker generation is useful for same-file adapter edits but is not sufficient
for all external modifications. A content signature derived during inspection
may be reused only with a live unchanged-input check at the reuse boundary.
Failure, timeout, cancellation, or unparseable output must not consume a
permanent successful-dedup key.

**Phased resolution.**

1. First remove Pi's stale same-path reuse with a fail-before content-edit
   test. If the complete content-aware design is not ready, fresh dispatch is
   the safe fallback.
2. Then add DSH completed-dispatch reuse only when the same live signature is
   revalidated. Do not copy Pi's old name-only key into DSH.
3. Keep review-artifact enforcement live even when specialist findings are
   reused. Reuse is a model-cost optimization, not review approval.

**Required tests.** Same bytes can reuse after live validation; same names with
changed bytes cannot; add/delete/reorder scope invalidates; brief edits
invalidate; failed/spawn-timeout attempts do not pin a key; findings fold once;
review freshness still blocks after any source edit.

## 6. Phase 1 — Low-risk, high-confidence savings

### WP-05 — Document direct local tool invocation

Add a **Commands** subsection to `docs/user/configuration.md`. Auto-detection
may retain portable `npx` defaults; the framework must not silently rewrite
arbitrary user commands.

Document this conventional npm/Node example:

```yaml
commands:
  lint:
    ".ts": "node node_modules/@biomejs/biome/bin/biome lint {file}"
```

And the POSIX alternative:

```yaml
commands:
  lint:
    ".ts": "./node_modules/.bin/biome lint {file}"
```

Guidance must say:

- prefer direct local invocation when the tool is an installed project
  dependency and the installation layout is known;
- retain `npx` as the portable fallback when layout/install state is uncertain;
- the Node package-entrypoint form is for conventional `node_modules`
  installations, not Plug'n'Play or arbitrary package-manager layouts;
- the `.bin` form is POSIX-specific unless a platform-equivalent path is
  supplied;
- target recurring lint/format commands, not one-time installation commands;
- preserve the exact linter arguments, `{file}`/`{dir}` behavior, timeout, and
  exit-code enforcement;
- users should verify the selected binary path in their own repository.

A short generated-config comment may link to this section, but detection tests
and generated commands need not change. Do not claim `npx --no-install` removes
the package-runner startup overhead without a separate measurement.

**Verification.** For a documentation-only slice, run `npm run lint:md`. If
installer/detection templates change, also run their focused tests and the full
product validation matrix.

### WP-06 — Move eligibility checks before irrelevant work

#### 6.1 OpenCode/DSH pre-flight artifact reads

Extract one core-owned pure eligibility/target helper and use it from both the
adapter and `preflightBlockReason`, so normalization and exemptions cannot
drift into two policies. It must preserve:

- file-tool recognition, including DSH `apply_patch` → `patch` normalization;
- read-only/shell exemptions;
- current and legacy pre-flight artifact writability exemptions; and
- pre-flight-before-guardrail ordering for real edits.

Only after eligibility is established may the adapter call
`artifactStateFirst`. Actual edits still perform fresh artifact reads in both
OpenCode enforcement layers. Shell writes still reach the completion-time
pre-flight backstop.

For DSH multi-path calls, read the artifact at most once per pre-execute call
when at least one eligible path exists. If advisory messages are consolidated,
retain every applicable path/reason in the resulting feedback.

**Tests:** read/shell/custom tools cause zero artifact reads; exempt artifact
writes cause zero old-artifact reads and remain writable; missing/empty
artifacts still deny/warn real edits; both locations and new-path precedence
remain intact; shell-created/deleted artifacts remain visible to the backstop.

#### 6.2 Pi/DSH no-path results

Perform pure command/path extraction immediately after dormant-mount checks.
If there are no mutation paths, return before config reload and, on Pi, before
`stateFor` session/logger/executor setup.

For any path-bearing result, retain reload-first behavior. Do not early-return
based on a potentially stale in-memory `off` profile, and do not reduce config
polling to only the currently selected filename.

**Tests:** reads and unknown tools perform no config stat/session setup;
the next path-bearing result still observes a config mtime change and applies
live profile/tracking semantics.

#### 6.3 DSH mount baseline

After the initial successful `loadConfig`, initialize the config mtime and a
current `lastConfigCheck`, as OpenCode and Pi already do. The first guard/lint
hook must not parse the same YAML again or load an unused constitution.

Constitution remains lazy until pre-step. If setting the mtime baseline exposes
a path where a null constitution is never loaded, stop and fix that lifecycle
explicitly rather than bypassing injection.

**Tests:** mount plus first guard performs one initial config parse total; first
pre-step still injects the constitution/roster/drift notice; a real config edit
reloads once; failed reload retains current state.

#### 6.4 Pi settlement outcome before child probing

Check non-completed outcome and already-aborted state before `resolvePiChild`.
Completed runs still require full child identity resolution so reviewer
children can never gate or continue.

**Tests:** aborted/errored settlement performs no marker `access` or parentage
probe; completed reviewer child still exits before gate work.

### WP-07 — Single-flight pre-commit capability detection

Add an in-flight probe promise to the per-project `HookState` generation. All
concurrent callers await the same `pre-commit --version` operation, retain the
same boolean result, and then run their own lint. A rejected probe promise is
cleared so a later call can retry; an ordinary nonzero availability result is
handled exactly as today.

Do not probe when `on_edit.lint` is false. Project replacement gets fresh probe
state. Do not cache host-bound Pi runner/logger closures themselves.

**Tests:**

- two same-session results waiting on a deferred probe spawn once;
- two sessions sharing a DSH/OpenCode/Pi project generation spawn once;
- true and false resolutions are reused by every waiter;
- rejection retries and no waiter lints are dropped;
- `precommit: auto` with lint disabled spawns nothing;
- OpenCode shared `runPerEditLint`, DSH, and Pi all cover the race.

### WP-08 — Exit early for already-aborted DSH turns

Check the turn signal before config reload, continuity, Git/gate work, and
before acquiring single-flight ownership. A pre-aborted turn must produce no
new Git/gate spawn, block/no-progress update, runtime stamp, specialist start,
`steer`, or `followup`.

Also check after any awaited completion work before runtime stamping or
specialist dispatch. This post-await check prevents additional side effects,
but it does **not** by itself solve block accounting or process cancellation
for an abort that arrives mid-gate; WP-13 owns that case.

Do not store a per-turn signal in the project-global `state.run`.

**Tests:** strengthen the existing pre-aborted test from “no steer” to “no new
work or state mutation”; add abort-before-specialist and abort-before-stamp
cases. Mid-run process termination remains a separate WP-13 test contract.

## 7. Phase 2 — Bound runtime-status and template-drift amplification

### WP-09 — Coalesce concurrent scans and enforce latest-state writes

#### 7.1 In-flight drift single-flight

Maintain a per-directory plus mirror-root in-flight promise for identical
`checkTemplateUpdates` calls. Remove it in `finally`. Share only concurrent
work; a later sequential stamp must rescan project-owned templates and mirrors.
A failed scan is never cached as current.

Do not add a global TTL or indefinite “templates current/missing” cache.

#### 7.2 Immutable package-owned data

Memoize the loaded framework version for the process/package generation.
Template enumeration and bundled source contents may also be reused only at a
clearly defined loaded-package generation boundary. Project destination files,
DSH mirror copies, and project reviewer briefs remain live.

In a writable development checkout, document how package reload invalidates
package-owned caches; do not claim that a process-lifetime source cache sees
live edits to the framework's own bundled templates.

Where DSH already reads skill source contents for installed-template status,
reuse those contents for mirror comparison rather than reading the same source
again.

#### 7.3 Latest-request-wins snapshot writes

Serialize runtime snapshot writes per directory and attach a monotonically
increasing request generation. An older scan/write must not finish after and
overwrite a newer continuation state. Specialist-child mounts must not replace
a newer parent snapshot.

Tests must control both scan and write completion order. A simple “last write
to finish wins” rule is insufficient; the required rule is “latest requested
state wins.”

#### 7.4 Reduce known duplicate triggers

- Suppress runtime stamping for definitively identified Pi reviewer children.
  Unknown identity retains current behavior.
- Track DSH startup-drift completion independently from constitution
  reinjection, so a config-mtime revision does not repeat a supposedly
  once-per-session drift notice.
- Keep OpenCode/DSH/Pi normal parent runtime snapshots available. Fire-and-
  forget remains best-effort and non-blocking.

Separating all drift refresh from continuation-state updates, or refreshing
only at mount/init/update/explicit inspection, is a semantic status-freshness
change. It is deferred unless separately approved; it is not required for the
safe single-flight slice.

**Fail-before/regression tests.**

1. Concurrent identical stamps share one scan and produce one ordered final
   snapshot.
2. A later sequential stamp sees a real project template edit and a DSH mirror
   edit.
3. Failed scans are retried, not cached as current.
4. Older armed/pass/block writes cannot overwrite a newer idle/continuation
   state.
5. Known reviewer children do not stamp; unknown child identity does not gain
   a new exemption.
6. Config-triggered DSH constitution reinjection does not repeat startup drift.
7. Package version lookup occurs once per defined package generation.
8. Runtime readers still tolerate missing/corrupt snapshots and `/df-runtime`
   remains accurate about the information actually available.

## 8. Phase 3 — Measured parallel latency work

### WP-10 — Parallelize only proven independent post-edit operations

WP-02 is a prerequisite. Do not build parallel scheduling on the current
whole-operation skip behavior.

The measured 317.1 ms → 88.5 ms four-file result applies to direct,
file-scoped Biome lint commands. It does not prove arbitrary commands or
formatters safe to parallelize.

**Initial implementation slice:**

- distinct files only;
- lint-only pipelines with no configured formatter for those files;
- a standalone `{file}` token in the lint command;
- no `{dir}` or project-wide command shape;
- existing per-session four-process limiter and bounded mapper;
- deterministic input-path result/feedback order; and
- complete result/fault aggregation.

Commands without `{file}`, commands using `{dir}`, pre-commit fan-out, and
formatters remain sequential in this first slice. A later per-file
format→lint parallel pipeline requires an explicit independence contract or
user-approved configuration; a `{file}` string alone is not proof that an
arbitrary formatter has no shared side effects.

Every file still runs its configured linter. Concurrency changes wall time,
not coverage. Limiter acquisition should occur only when a command will
actually run.

**Tests.**

- Four independent deferred lint runners prove overlap and a maximum of four
  active processes including concurrent gate/per-edit work.
- Slow completion order differs from input order, but emitted steps/feedback
  remain deterministic.
- One rejection/failure does not cancel or hide other file results.
- Same-file aliases and re-entrant formatter events cannot occupy duplicate
  slots.
- Project-wide, `{dir}`, formatter-bearing, and pre-commit cases remain serial.
- Final-content drain tests from WP-02 remain green under parallel different-
  file work.
- Repeat the direct local Biome benchmark after implementation and report the
  actual command/fixture; no timing threshold belongs in the unit suite.

### WP-11 — Bound-parallel independent fingerprint and stat work

Promote/reuse the existing bounded async mapper rather than adding a second
implementation. Start with a small fixed bound (four is consistent with the
existing lint bound); do not introduce configuration without evidence it is
needed.

Eligible work:

- independent regular-file stat/read/SHA-256 operations within one fingerprint
  snapshot;
- independent artifact candidate fingerprints where all candidates are
  required and ordered output is reconstructed; and
- independent review-freshness stats, while preserving ordered new-path-first
  selection.

Do not parallelize away ordered fallback semantics by letting a slower legacy
read override a new-path artifact. Results must be assembled by input index,
not completion order.

**Preserve exactly:**

- both initial and trailing Git discovery;
- both initial and trailing content fingerprints;
- tracker generation/file-set checks around awaits;
- null-on-unreadable conservative behavior;
- deleted-file and directory-shadowing encodings;
- review/pre-flight candidate coverage including absence; and
- stable sorted cache-key construction.

This reduces latency only. It does not reduce bytes read, hashes computed, or
Git subprocess count.

**Tests:** preserve every existing harness mutation-race test; add one delayed
read plus another file mutation; new/legacy artifact precedence; deletion and
directory shadowing; unreadable input; mid-parallel read failure; deterministic
key ordering; review/pre-flight mutation during cheap assessment and during
commands. Re-run the 100-file fixture and report observed rather than promised
savings.

## 9. Phase 4 — Specialist efficiency without stale evidence

### WP-12 — Deduplicate, compact, and batch specialist orchestration

WP-04's content-aware identity is a prerequisite.

1. **DSH completed-dispatch reuse.** Reuse delivered findings only for a live
   revalidated identical signature. Pending-only caps remain when signatures
   differ. Changed bytes, changed scope, changed brief, or failed prior dispatch
   require fresh reviewers.
2. **Pi fresh dispatch.** The content-aware key replaces name-only reuse and is
   reset on pass/stand-down as today. No cross-session or cross-project reuse.
3. **One stable scope snapshot.** Snapshot `verdict.changedFiles` once and use
   it for every reviewer. Do not re-read the tracker separately for each kind.
4. **Compact prompts.** Include the changed-file list once, plus compact review
   diagnostics. Do not send each child the full parent continuation, the
   duplicated review summary, and the prefilled review skeleton with three
   copies of the scope.
5. **Batch setup.** Resolve invocation/provider capabilities once per dispatch
   operation and load independent briefs with bounded concurrency. Bundled
   briefs may use the package-generation cache; project overrides remain live
   per dispatch unless a separate invalidation contract exists.
6. **Preserve caps and composition.** At most three reviewer children, one per
   kind where applicable, review-block-only dispatch, explicit model/provider,
   exactly-once findings folding, and no child review-artifact writes.

**Tests.** Identical unchanged DSH block does not relaunch; same filenames with
changed bytes launches fresh on both adapters; large scope appears once per
prompt; all prompts use one stable snapshot; spawn failure/timeout does not pin
a dedup key; findings are not duplicated into multiple continuations; reviewer
instructions edits invalidate; review enforcement remains live regardless of
reuse.

Model-process savings must be measured by dispatch counters, not inferred only
from block counts. Do not add live model calls merely to benchmark this slice.

## 10. Phase 5 — Reclaim obsolete work safely

### WP-13 — Thread cancellation through DSH/Pi execution

#### 10.1 Ownership

- DSH: one signal per stopping evaluation, never a turn signal stored in
  project-global `state.run`.
- Pi: an abort controller owned by each session scope, aborted on shutdown and
  when that scope is replaced. Existing generation checks remain defense in
  depth.

#### 10.2 Propagation

Thread cancellation through:

- Git and gate command execution;
- changed-file lint/format execution where the host supports it;
- reviewer child execution;
- Pi host `exec`; and
- both core `runCommand` fallback paths, including specialist fallback.

Preserve existing timeout and watchdog behavior. A watchdog firing does not
prove the host child has exited; scratch cleanup must respect that distinction.

#### 10.3 Verdict semantics

Introduce an explicit cancelled orchestration outcome. It must not become exit
127, an ordinary red gate, a skipped PASS, or an empty successful result.
Cancellation bypasses verdict policy, block/no-progress advancement, PASS-cache
storage, tracker-clearing commits, specialist continuation, and runtime status
updates for the cancelled evaluation.

If cancellation races an already-completed evaluation, use the existing
generation/abort boundary to decide whether any result may commit and test that
ordering. Never “undo” a red gate by relabeling a genuine command failure as
cancelled.

**Tests with stubbed processes/signals:**

1. Pre-aborted and mid-Git/mid-test DSH evaluations terminate the fake process
   and produce no verdict/counter/cache/steer/stamp.
2. Pi shutdown and project replacement abort gate, lint, and reviewer processes
   through host exec and both fallback paths.
3. Timeout still reports timeout; user cancellation reports cancelled; genuine
   nonzero exit still reports failure.
4. An aborted command never resolves as an empty success.
5. Existing stale-result tests remain, proving generation checks still catch
   anything cancellation cannot stop.
6. A watchdog winner does not cause deletion of a directory still used by a
   live child.

## 11. Phase 6 — Logging and diagnostic volume

### WP-14 — Remove redundant quiet-path work before changing logger semantics

#### 11.1 OpenCode/core

- Remove or rate-limit no-verdict allowed-permission debug records and expected
  already-tracked filesystem-fallback records.
- Keep denials, warnings, gate summaries/counters, stand-downs, and errors.
- Retain logger minimum-level filtering, parent-directory caching, rotation,
  and best-effort file behavior. The measured stat/append cost does not justify
  asynchronously abandoning block/error evidence.
- A clean no-change idle may avoid a repetitive info note if the visible gate
  contract remains unchanged; do not silence an evaluated PASS/FAIL.

#### 11.2 DSH

- Compute each lint/format summary once for logging and feedback.
- Avoid “no command configured” debug spam per file; once per config/extension
  or an explicit debug verbosity policy is sufficient.
- Keep exclusion/ghost diagnostics useful and all model-facing failures.
- Do not probe or acquire limiter slots for operations that cannot run.

#### 11.3 Pi headless

- Bound serialized formatter/linter `stdout` and `stderr` diagnostic fields and
  include explicit truncation/omitted-byte metadata. Model-facing feedback
  keeps its existing caps and failure information.
- Interactive UI already avoids debug/info serialization; preserve that.
- If normal headless info output is a compatibility contract, introduce and
  document an explicit verbosity policy rather than silently deleting it.
- Warnings, errors, and model-facing findings remain visible.

**Tests.** Allowed quiet calls do not require core file logging when their only
record was removed; denials/warnings/gate results remain; logger rotation and
level tests stay green; large-output serialization is bounded with metadata;
headless verbosity behavior is explicit; DSH summary construction/no-op log
counts are covered.

## 12. Phase 7 — Lower-priority cleanups and conditional redesigns

### WP-15 — Independent small cleanups

None of these should displace the correctness or subprocess/model-cost work.
Each landed item needs its own focused regression test.

| Item | Disposition and contract |
|---|---|
| Reuse shell redirect targets within one OpenCode/DSH hook | Implement as simplification, not a claimed major speedup. Pi already demonstrates reuse. Keep both OpenCode enforcement layers and the full quote/heredoc/redirect/`tee` matrix. Move immutable parser sets/helpers to module scope where safe. No cross-call command-string memoization. |
| Lazy `existingFiles` in `runGate` | Compute only when a test/acceptance command actually consumes `{files}`. Changed-file lint and ghost semantics stay unchanged. Deletions still run typecheck/test. |
| `substituteFiles` without `{files}` | Return `splitCommand(template)` directly, avoiding repeated `files.join(" ")`; preserve standalone versus embedded token expansion when present. |
| Review-coverage CPU | Measure before changing. Current per-file regex/full-review scans may matter only for large scopes. Any optimization must preserve escaped path matching, deleted files, and exact uncovered-file ordering. |
| DSH subprocess output materialization | Conditional. Per-consumer limits need an explicit diagnostics contract; do not truncate useful lint/gate failures merely to save memory. |
| Pi specialist JSONL parsing | Scan backward to the last qualifying assistant `message_end`, or retain only `lastText`. Prove equivalence on multiline/non-JSON/trailing-event fixtures. Never truncate raw stdout before finding the final message. |
| Pi specialist scratch cleanup | Clean settled nonzero/unparseable failure paths. Do not remove merely because a watchdog fired while the child may still be alive. |
| Pi specialist setup repetition | Low priority relative to model processes; handled with WP-12 batching where practical. Preserve live project brief overrides. |
| Append-mode constitution bundled read | Make bundled loading lazy when a local override wins. This occurs only on load/reload; add replace/append/local-override equivalence tests. |

### WP-16 — Reload, constitution, roster, and lookup mechanics

#### 12.1 Config reload single-flight

Coalesce only same-generation/same-mtime reloads. A genuinely newer mtime must
be able to start a newer generation, and existing stale-generation commit
protection remains. Failed loads retain current state and must not be cached as
successful.

The ordinary six-stat polling batch is already cheap and throttled. Async stats
or event-based invalidation are not priorities without profiles showing event-
loop impact. Do not lengthen the one-second interval without accepting slower
config/profile activation.

After explicit profile/ignore writes, update the mtime baseline when refreshing
state to avoid a redundant immediate reload, provided failure and precedence
behavior remain unchanged.

#### 12.2 Constitution load state

An explicit unloaded/loading/loaded state can coalesce concurrent first turns
and avoid repeated empty-result probes on Pi/DSH. It must invalidate at the
same config/project-generation boundaries as the constitution itself.

Caching a null result creates a semantic question: late-created rule files are
not observed until invalidation. If late discovery without config reload is
intended, either define file-input invalidation or leave null results uncached.
`off` can return without I/O immediately.

#### 12.3 OpenCode child-session lookup

Share only in-flight ancestry walks, remove failed promises for retry, and
preserve eviction on session deletion. A deletion during a walk must not
repopulate stale cache state.

#### 12.4 Duty-roster rendering

A `WeakMap<ResolvedConfig, string | null>` is a safe small CPU cache if resolved
configs remain immutable; reload naturally supplies a new key. Keep change-only
host prompt-section writes. This is lower priority than I/O/subprocess work.

#### 12.5 Absent Pi goal-provider probing

**Leave unchanged for now.** Repeated absent-provider probing supports late-
loading providers. No optimization is justified without host-cost measurement.
If later needed, use only short negative backoff and retain invoke-time
re-probing; never cache absence for the process lifetime.

### WP-17 — Cross-session gate stampedes: instrument before redesign

All adapters already prevent same-session overlap. Distinct sessions can still
run identical repository suites concurrently, but occurrence frequency was not
measured.

First add content-free counters for overlapping automatic inspections and
manual/automatic overlap: adapter, project-state identity category, command
leg categories, and coalescing eligibility—not paths, contents, prompts, or
review text.

If measurements justify work:

- Consider exact simultaneous inspection coalescing only for OpenCode/DSH over
  the same shared `HookState` and identical live inputs.
- Keep `evaluateCompletion`, block counts, no-progress state, tracker cleanup,
  and final verdicts per session.
- A failed/unstable inspection must not poison later live evaluations.
- Tracker-only/gitignored files and differing session-ignore state prevent
  accidental coalescing.
- Mid-run edits invalidate every waiter.
- Explicit verify stays live and is not silently served the automatic cache.
- Pi is excluded from blanket sharing: its caches and resumed/forked-session
  guarantees are session-owned.

A per-project queue can reduce resource contention without sharing evidence,
but it does not eliminate duplicate suites. Do not describe it as coalescing.

**Stop condition.** Without observed costly overlap, retain the current simple
per-session mechanism.

### WP-18 — Lifecycle cleanup and session lookup scalability

#### DSH session maps

`injectedSessions`, `continuityBySession`, specialist dispatch/findings maps,
and possibly block/no-progress entries can live for the mount lifetime.

Clean them on a verified host session-end/deleted event. Continuity entries may
use a bounded LRU because re-querying is semantically safe. Do not TTL-evict:

- pending specialists or unconsumed findings;
- injection markers, which would repeat prompt/token work; or
- block/no-progress state needed for bounded enforcement.

If DSH exposes no reliable lifecycle event, document the limitation and leave
correctness state intact rather than guessing.

#### Pi session-liveness lookup

Replace repeated spread/scan of the session map with a live-state identity Set
only if many-session profiles justify it. Creation, deletion, shutdown, project
replacement, and fork/resume race tests are mandatory. The Set is lookup state,
not a new cache of verdicts or capabilities.

## 13. WP-19 — Costs and cache ideas explicitly rejected

The following are not implementation backlog items:

1. Removing trailing Git/file-set/content revalidation or reusing the initial
   fingerprint after an await.
2. Replacing content hashes with file lists, mtimes, or sizes.
3. Skipping Git discovery because the event tracker is empty.
4. Reusing review substance/freshness or pre-flight presence across reads.
5. Adding Plan 31 Proposal C or another command-proof cache without its missing
   explicit readable-input eligibility design and new measured justification.
6. Caching explicit verification results.
7. Caching lint/format success by filename, or by bytes alone without linter
   config and external-input semantics.
8. Sharing Pi PASS results or final verdicts across sessions.
9. Copying Pi's old filename-only specialist signature into DSH.
10. Broadening specialist-report reuse across sessions, revisions, or merely
    matching path lists.
11. Permanently caching project template drift, absent config state, or absent
    goal-provider state.
12. Caching host-bound Pi executors/loggers across events/sessions.
13. Removing strict completion lint because per-edit lint ran.
14. Changing repeated-path tracker generation semantics.
15. Removing OpenCode defense-in-depth permission checks to save tokenization.
16. Running all gate legs or arbitrary formatters concurrently.
17. Converting abort/watchdog outcomes into normal failures or successes.
18. Transparent package-runner command rewriting.
19. Optimizing direct agent `npm run check` repetition with a plugin cache;
    Plan 31 correctly classifies that as agent behavior outside the gate.

## 14. Execution slices and delivery order

Each slice is independently reviewable and committable locally. Do not combine
the entire document into one large change.

### Slice 0 — Reproduction and observability

- Add the fail-before correctness regressions for WP-01 through WP-04.
- Add focused counters where current tests cannot observe work: artifact reads,
  config parses, pre-commit probes, drift scans, runtime writes, specialist
  launches/reuse, settlement overlap, and cancellation.
- Capture benchmark scripts/fixtures under an ignored scratch location or as
  maintainable tests where appropriate; do not commit ad hoc timing output as
  product evidence.

**Go condition:** each correctness test fails for the stated reason on the
unfixed code. If a defect cannot be reproduced, reassess the finding rather
than changing code on speculation.

### Slice 1 — Correctness fixes

- WP-01 session-ignore invalidation.
- WP-02 final-content lint drain and normalized operation identity.
- WP-03 whole-settlement Pi single-flight.
- WP-04 Pi stale-reuse correction and the shared content-aware signature
  foundation; DSH completed reuse may wait for WP-12.

Run each adapter's focused suite after its change, then the full matrix for the
finished batch. Reviewer battery and a fresh review artifact are mandatory.

### Slice 2 — Independent low-risk savings

- WP-05 command guidance; this documentation-only piece may land separately.
- WP-06 eligibility and mount/no-path early-outs.
- WP-07 pre-commit single-flight.
- WP-08 pre-aborted DSH early exit.

Keep actual edit enforcement tests and DSH aborted-turn contract prominent.

### Slice 3 — Runtime/drift bounds

- WP-09 concurrent scan coalescing, package-version reuse, latest-state writes,
  DSH mirror/source reuse and startup marker, known Pi child suppression.
- Re-measure warm scans and count actual operations before/after.

### Slice 4 — Bounded latency work

- WP-10 lint-only independent multi-file scheduling.
- WP-11 bounded fingerprints/stats.
- Re-run WP-02 drain tests and every completion race test.

### Slice 5 — Specialist and cancellation hardening

- WP-12 DSH reuse and prompt/setup compaction.
- WP-13 DSH/Pi actual cancellation.
- WP-15 specialist parser/scratch items where independently ready.

Cancellation and specialist reuse must not be bundled together if their review
or failure domains become difficult to separate.

### Slice 6 — Selective cleanup and measurement-gated work

- WP-14 logging/output bounds.
- WP-15 small cleanups with clear tests.
- WP-16 narrow single-flight/caching improvements whose invalidation semantics
  are settled.
- WP-17 only after overlap measurements.
- WP-18 only with verified lifecycle events or demonstrated many-session cost.

## 15. Verification and review matrix

### 15.1 During implementation

1. Write the regression first and observe it fail for the intended reason.
2. Iterate with the narrowest test file, using stubbed host/process interfaces;
   unit tests never shell out to real project tools.
3. Run the relevant shared-core and adapter suites after each behavioral edit.
4. Use existing helpers and configuration conventions. Any new shared mapper,
   cache key, config key, or cancellation type requires pattern review.
5. Keep benchmarks separate from correctness assertions; CI must not depend on
   tight wall-clock thresholds.

### 15.2 Before declaring any product slice done

Run, on the final tree:

```bash
npm run check
npm run lint:md
npm run lint:dup
npm run typecheck
npm run test
npm run build
```

Use `check:fix` for auto-fixable issues and re-run `check`. Verify `dist/` is
produced. Read command exit codes directly or redirect to a log; never read a
status downstream of a pipe.

A documentation-only batch needs `npm run lint:md` only. A later product edit
invalidates a prior PASS and requires the full matrix again.

### 15.3 Review duties

- Run pattern, style, correctness, and evidence review proportionally to the
  slice; all behavioral slices require correctness and test grounding.
- Write `.dev-framework/review.md` fresh for every slice, naming every changed
  file and recording the reviewer battery and observed commands.
- Resolve blocking findings before writing “peer review clean.”
- Commit locally only after validation; never push without the user.

### 15.4 Live evidence

Hermetic adapter tests are the default. If a host API or real process-cancel
claim cannot be established from types/tests, perform a minimal host spike
first. Any live model run requires explicit user approval where applicable,
disposable state, and an explicit approved model. No hidden provider fallback
or unbounded continuation is acceptable.

## 16. Content-free observability

Add only counters needed to make optimization decisions observable. Suggested
categories:

| Counter/event | Fields | Decision it informs |
|---|---|---|
| `preflight-eligibility` | tool category, eligible yes/no, artifact read yes/no | Confirm irrelevant reads are gone |
| `precommit-probe` | shared/waiter, result category | Confirm one capability probe per generation |
| `drift-scan` | adapter, mirror yes/no, shared yes/no, outcome | Validate WP-09 operation reduction |
| `runtime-write` | superseded/written/failed, continuation category | Prove latest-state ordering |
| `edit-drain` | trailing run yes/no, alias/generation category, outcome | Prove final-content lint and measure extra runs |
| `settlement-singleflight` | overlap rejected/completed, phase category | Prove WP-03 without file/prompt contents |
| `specialist-dispatch` | launched/reused/invalidated/failure category | Measure model-process savings and freshness invalidation |
| `completion-cancelled` | adapter, phase, signal delivered yes/no | Distinguish cancellation from red/PASS |
| `gate-overlap` | adapter, automatic/manual, shared-state eligible yes/no | Decide whether WP-17 is worthwhile |

Do not log file contents, review text, objectives, credentials, command stdout
by default, or other sensitive payloads in these counters.

## 17. Overall completion criteria

This plan is fully implemented only when:

- every **implement** work package is either landed with its test contract or
  explicitly narrowed by a documented user-approved decision;
- every **measure first/conditional** item has recorded evidence and a go/no-go
  decision, rather than being silently treated as mandatory;
- all adapter invariants in §2 hold on OpenCode, DSH, and Pi;
- no accepted optimization relies on stale live evidence or reduced coverage;
- the direct-command documentation accurately describes portability limits;
- final before/after measurements state their fixture and environment;
- the full project validation and required review battery pass on the final
  product tree; and
- `docs/plans/05-implementation-checklist.md` and this plan reflect actual
  landed behavior, not aspirations.

## 18. Audit-to-plan traceability

This register prevents a summarized finding from disappearing during
implementation planning.

| Audit finding | Disposition |
|---|---|
| Mutable session-ignore stale matcher cache | WP-01, correctness baseline |
| DSH/Pi final same-file lint can be skipped | WP-02, correctness baseline |
| Pi settlement single-flight ends before specialists | WP-03, correctness baseline |
| Pi name-only specialist signature suppresses fresh review | WP-04, correctness baseline |
| DSH completed specialists can respawn unchanged work | WP-04/WP-12 after content-safe identity |
| Direct local tool invocation versus recurring `npx` | WP-05 |
| OpenCode/DSH irrelevant pre-flight reads | WP-06 |
| Exempt pre-flight artifact writes read old artifact | WP-06 |
| DSH advisory multi-path duplicate pre-flight work/logging | WP-06 |
| Pi/DSH no-path result setup/reload | WP-06 |
| DSH first-hook duplicate config parse/constitution load | WP-06 |
| Pi child probe before outcome/abort checks | WP-06 |
| Pre-commit initial concurrent probes | WP-07 |
| Pre-commit probe while lint disabled | WP-07 |
| DSH pre-aborted full gate | WP-08; mid-run WP-13 |
| Repeated runtime drift scans/version reads/snapshot writes | WP-09 |
| DSH mirror duplicate source reads | WP-09 |
| DSH startup drift repeated per config-mtime revision | WP-09 |
| Pi nine-scan parent/reviewer-child amplification | WP-09 |
| Runtime snapshot stale-writer race | WP-09 |
| Restricted DSH/Pi multi-file lint latency | WP-10 after WP-02 |
| Blanket format/project/`{dir}` parallelism risk | WP-10 excludes it |
| Sequential completion file fingerprints/artifact stats | WP-11 |
| Intentional duplicate Git/fingerprint/review reads | Preserve; WP-11 changes latency only |
| Specialist prompt repeats scope three times | WP-12 |
| Specialist setup probes/brief reads repeated per child | WP-12 |
| DSH/Pi stale work continues after abort/replacement | WP-13 |
| Core fallback execution omits cancellation signal | WP-13 |
| OpenCode quiet-path file logging | WP-14 |
| DSH duplicate summaries/no-op debug logs/clean-idle noise | WP-14/WP-15 |
| Pi headless serialization and large diagnostic output | WP-14 |
| OpenCode/DSH repeated shell parsing | WP-15, low priority |
| Parser per-call immutable allocations | WP-15, low priority |
| Eager gate existence scan | WP-15 |
| Repeated file-list joining without `{files}` | WP-15 |
| Review-coverage regex/scan CPU | WP-15, measure first |
| DSH full subprocess output materialization | WP-15, conditional |
| Pi specialist JSONL whole-output parsing | WP-15 |
| Pi specialist scratch directories on settled failures | WP-15 |
| Append-mode unnecessary bundled rule read | WP-15 |
| Overlapping config reload work | WP-16 |
| Null constitution result repeatedly probed | WP-16 only with invalidation semantics |
| OpenCode concurrent first child-ancestry lookup | WP-16 |
| Repeated duty-roster rendering | WP-16, low priority |
| Absent Pi goal-provider per-turn probing | WP-16: leave unchanged without measurement |
| Cross-session identical repository suites | WP-17, measure first |
| DSH long-lived session maps | WP-18, lifecycle event required |
| Pi session-liveness O(n) scans | WP-18, profile first |
| Config-name polling and guard/constitution micro-costs | No priority; retain current mechanisms |
| Direct shell verification churn | Outside plugin optimization; Plan 31 behavior guidance remains |
| Plan 31 Proposal C / extra tree-hash cache | Rejected by WP-19 |

The implementation thesis is unchanged from the audit: **deduplicate in-flight
mechanics and obsolete work, make immutable package data cheap, parallelize
only independent work, and leave all live enforcement evidence live.**
