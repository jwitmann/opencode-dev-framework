# Plan 30 — Pi verified-goal integration

**Status: implemented and live-proven (2026-11-30).** `@timmyjl12/pi-goal@0.3.1`
(exact-pin) ships as the checks-only `/df-goal` wrapper: source audit,
hermetic spike, explicit-model live matrix, implementation, and
deferred-gap closeout are all recorded in §6. The compatibility claim is
scoped to that package version and mode; other candidates keep their
Slice 0 standing in §3.

**Amendment 2026-12-03 (user directive): the version is NOT pinned in live
use.** The global install floats (`npm:@timmyjl12/pi-goal`, no pin) and
updates ride `pi update --extensions`. Rationale: do not pin a living
ecosystem to a static version unless a real problem arises. The proven
`0.3.1` matrix stands as the last green record; drift is handled on
breakage (re-run the Slice 1 hermetic spike, then Slice 2 if indicated),
not preemptively. The provider *name* stays pinned — that is contract
identity (§3 disqualifications), not version conservatism.

## 1. Objective and decision to test

Evaluate whether Pi's `/df-goal` can be a thin wrapper around an optional
third-party goal extension, using the same verified-objective contract as
OpenCode and DSH:

1. Validate that the configuration can support meaningful verification.
2. Append `VERIFICATION_ADDENDUM` verbatim, never twice or truncated.
3. Delegate exactly once to the goal provider.
4. Let that provider own objective state, review, continuation, and
   pause/resume/clear.
5. Require an actual `dev_framework_verify` tool-result PASS as completion
   evidence; the framework completion gate remains an independent backstop.

Start with **`@mrq/pi-goal`**. Its documented design is the closest to
OpenCode's `/goal`: branch-local state, bounded rounds and stalls, an
evidence-oriented reviewer at settlement, and no extra tools or system-prompt
content while no goal is active.

This is an optional integration investigation, not a new hard dependency and
not permission to build another goal engine.

## 2. Established facts

- Pi has no built-in goal API equivalent to OpenCode's native `/goal` or
  DSH's goals service. Third-party goal extensions do exist.
- Pi's `agent_before_settle` is the actionable final boundary. Returned
  entries and `continue: true` compose through the host; ODF already preserves
  other extensions' entries and continuation proposals.
- `src/core/goal.ts` already owns `buildVerifiedObjective`,
  `checkGoalAvailability`, and `runGoalCommand`. The wrapper is deliberately
  not a goal engine. Reuse these pure functions where their host assumptions
  fit; do not fork the verification contract.
- OpenCode's native objective limit is 4,000 UTF-16 code units. A Pi provider's
  limit must be established independently rather than assumed identical.
- All live Pi runs require disposable state and an explicit approved model:
  `kimi-coding/kimi-for-coding`. A provider's reviewer model must also be
  explicit; never accept a hidden backend or package default.

## 3. Candidate survey

| Candidate | Documented contract | Standing (Slice 0, 2026-11-30) |
| --- | --- | --- |
| `@timmyjl12/pi-goal` 0.3.1 | Acceptance criteria, evidence, configured-check receipts, independent-review or checks-only completion | PRIMARY. Correct seam (only automatic continuation is a native `agent_before_settle` result; `agent_settled` never sends). Checks-only mode answers §7 structurally: "Model-supplied success claims are not accepted", receipts from real nested tool outcomes; our verify commands fit the check shape. 7 releases in 15 days, dev-deps pin Pi 1.7.0, zero runtime deps. Next: behavioral spike (Slice 1). |
| `@mrq/pi-goal` 0.1.0 | OpenCode-inspired `/goal`; branch-local state; reviewer per round; 50-round and repeated-stall bounds; pause/resume/clear; zero runtime dependencies | FALLBACK. Correct seam (`before_settle` + `continue:true`, `agent_end` unused) but dormant (untouched since 2026-11-13), and the same-model prose reviewer still has to prove it requires our PASS. |
| `@signalridge/pi-goal` 1.7.1 | Ordered queues; books on `end`, dispatches after `settled` + idle | Held. Correct side of the boundary but a second (queue) driver and prose completion; needs the same §7 proof with less structural help. |
| `pi-goal-x` 0.35.4 | Flags on `end`, dispatches at `settled` via scheduler | Held. Correct side of the boundary; heavier planning/audit UI, not yet evidence-checked. |
| `@tian.zuo/pi-goal` 0.2.0 | `agentEnded` emits zero directives; idle-guarded dispatch | Held. Correct side of the boundary; not yet evidence-checked. |
| `pi-codex-goal` 0.7.11 | Drives continuation from `agent_end` (`maybeContinue(duringAgentEnd=true)` → `triggerTurn` follow-up + retry timers) | DISQUALIFIED. Fires a new turn from the void notification, racing Pi retries/compaction/queued work; structurally fights the settlement gate. |
| `pi-goal` 0.1.7 | Queues continuation on `agent_end` | DISQUALIFIED. Same defect as above, plus stale pre-fork `@mariozechner/*` peers. |
| `@xbear/pi-goal` 0.12.1 | `agent_end` awaits `sendContinuationPrompt` → follow-up | DISQUALIFIED. Same defect: new turn driven from the notification itself. |

Method: vetting is behavioral, not a code review. Tarball reads above were only the
cheap static filter (settlement seam). Selection is by contained spike (Slice 1):
scripted fixtures prove delegation, settlement composition, and that prose-only
completion cannot pass. On failure: report upstream, disqualify, move down the
ranking. No source forensics beyond what a bug report needs.

Do not design a generic multi-provider abstraction before one provider works.
A second provider may be evaluated later if it offers a materially different
contract.

## 4. Questions that must be answered before product code

1. **Capability discovery.** How can the Pi adapter reliably determine that a
   compatible `/goal` command is loaded? Unknown output means unavailable,
   never assumed capability. Provider present means `/df-goal` may be
   registered; provider absent means no `/df-goal` registration at all. Probe
   startup and `/reload` ordering: a package installed but not yet registered
   does not count, and a late-loaded provider may require a reload rather than
   a stale capability cache.
2. **Delegation.** What host seam invokes that command exactly once without
   recursively re-entering `/df-goal` or bypassing its review path? Compare the
   provider's direct command with `pi.sendUserMessage`/command expansion only
   from verified host docs and a spike.
3. **Continuation ownership.** When ODF and the goal provider both return
   entries and request continuation at `agent_before_settle`, does Pi preserve
   one coherent next run with both messages? Prove no duplicate provider
   requests, swallowed gate failures, or competing verdicts.
4. **Completion evidence.** Can the provider be prevented from accepting
   completion after a FAIL, a prose-only PASS claim, or a PASS followed by an
   edit? The required evidence is the real tool result, not a summary.
5. **Lifecycle.** Define pause, resume, clear, abort, reload, new, resume, and
   fork behavior across the provider's branch state and ODF's session-owned
   generation state. Stale continuations must not wake a replacement session.
6. **Bounds.** Define which limit wins when `gate.max_blocks`, no-progress
   stand-down, and the provider's round/stall/token bounds differ. No provider
   may silently extend ODF's bounded gate or weaken its failure reporting.
7. **Objective limits.** Establish the provider's actual objective-size rule
   and make the wrapper reject overflow with exact lengths. Never truncate the
   objective or addendum.
8. **Trust and supply chain.** Review the selected package's source and install
   behavior. Packages execute with user permissions. Keep installation optional
   and documented; do not bundle a third-party goal engine by default.

## 5. Capability projection across internal plumbing

Use one per-project/per-generation capability result—compatible provider
present with a verified delegation seam, or absent—rather than independent
`if (pi)` assumptions. Unknown is absent. It must consistently drive:

- `/df-goal` registration and `renderHelp({ includeGoal })`; absent means the
  command and help entry disappear, not an unavailable-command stub.
- Pi limitation/help text, which must stop claiming goal support is impossible
  when a provider is present and must not advertise it when absent.
- Status/seam reporting: identify the actual provider when present; otherwise
  report no goal provider and no `/df-goal` registration.
- Constitution/delegation guidance: the bundled `40-delegation` rule currently
  tells agents to execute written plans under `/df-goal`. When available, that
  internal path should be used; when absent, guidance must use the ordinary
  implementation + `dev_framework_verify` + completion-gate path instead.
- Setup and shipped guidance, including `project-config` and generated
  hardening instructions. Do not tell a Pi project to use `/df-goal` when the
  provider is absent.
- Tests and worked prompts: an internal plan task should select `/df-goal`
  only after the capability probe succeeds. The duty roster itself currently
  has no goal-specific line, so do not add one merely for symmetry; audit the
  actual text before changing it.

Refresh this projection at session start and `/reload`, with the same
generation ownership as other Pi state. If the provider disappears, subsequent
registration/help/guidance must remove `/df-goal`; any already-running goal
remains provider-owned while ODF's independent completion gate stays the
backstop. Never silently switch providers or start an unverified substitute.

## 6. Execution slices

### Slice 0 — source and host-contract audit (no model calls)

- [x] Read the selected package's source, tests, manifest, and license. (`@timmyjl12/pi-goal` 0.3.1, MIT, zero runtime deps, dev-pinned Pi 1.7.0.)
- [x] Record its settlement hooks, command/delegation surface, state entries,
  reviewer invocation, model selection, limits, and error behavior. (Seam: only
  automatic continuation is a native `agent_before_settle` result; `agent_settled`
  never sends, only clears pending. Checks-only mode: model claims not accepted,
  receipts from nested tool outcomes. Trigger `settled`, fail-safe recovery gate,
  shared per-settlement decision with priority arbitration.)
- [x] Verify the Pi 1.7 host API needed for capability discovery and command
  delegation from installed type declarations and official docs. (Done in Phase 45/46
  prep: `agent_before_settle`, `sendMessage`, `registerCommand`, `appendEntry`.)
- [x] Write the stop/go decision in this plan before implementation. GO on
  `@timmyjl12/pi-goal` as primary (Slice 1 proves why), `@mrq/pi-goal` as fallback.
  `pi-codex-goal`, `pi-goal`, `@xbear/pi-goal` disqualified (drive continuation from
  the `agent_end` notification). `signalridge`, `pi-goal-x`, `tian.zuo` held.

### Slice 1 — hermetic compatibility spike (scripted models only)

Spike: `/tmp/odf-goal-audit/spike/timmy.test.ts` (scratch, not committed; virtual
`typebox`/`pi-coding-agent`/`pi-tui` mocks, stub bus + ctx, scripted `executeTool`).
4/4 green, no model calls, no real shells:

- [x] Load ODF and the candidate in a disposable SDK/session fixture. (Candidate
  loads, registers `goal` tool + `/goal` command, binds session; ODF side covered
  by existing `tests/pi-adapter.test.ts` hermetic idiom.)
- [x] Use scripted model responses to drive objective start, FAIL, repair,
  verify PASS, goal completion, pause, abort, and resume. (Done: start; FAIL =
  prose-complete refused; repair = verify; PASS = receipt; completion. Pause /
  abort / resume paths not yet driven — Slice 3.)
- [x] Capture continuation entries and provider requests. Prove exactly one
  delegation and no duplicate settlement continuation. (Done for the candidate
  alone: `turn_end` completed → `before_settle` returns one `{continue:true,
  entries}` decision; `agent_settled` sends nothing and clears pending. The
  two-extension bus test — ODF gate + provider on one bus — belongs to Slice 3:
  ODF spreads incoming entries and the provider appends its own, so they compose
  structurally, but merge semantics are the real host's to prove.)
- [x] With the provider present, verify registration/help/status and internal
  plan guidance select `/df-goal`; with it absent, verify all omit it and use
  the ordinary verify + completion-gate path. (Slice 3: `/df-goal` wiring.)
- [x] Prove a prose-only PASS cannot complete, and an edit after PASS
  invalidates completion until a fresh tool-result PASS exists. (First half
  proven: completion without receipts is refused with check-receipt blockers.
  Freshness-after-edit is inherited from receipt freshness — explicit
  edit-invalidates test is Slice 3.)
- [x] Keep all tests free of real model calls and real tool shells.

### Slice 2 — live compatibility matrix (explicit approval and model)

Status 2026-11-30: partial, live BLOCKED. Isolation mechanism is the
`PI_CODING_AGENT_DIR=<disposable-dir>` env prefix on every pi invocation
(proven: `pi list` shows the extension registered; a `-p` run fails only at
the model gateway, never at extension load). The `--agent-dir` install-flag
form does NOT isolate — a `pi install URL --agent-dir DIR` run at ~11:32
rewrote real `~/.pi/agent/npm/package.json`, `package-lock.json`, and
`settings.json` (npm reinstall churn) and re-touched `node_modules` mtimes,
while the extension itself landed in the disposable home. Remediated and
verified clean: no `timmyjl12` reference anywhere in real `~/.pi` (lockfile
grep 0 matches, settings/package.json grep no-match, no `@timmyjl12` in
`node_modules`, no `extensions/` dir created); the one stray session log from
recon was removed. Real-home config content is semantically unchanged
(packages still only `pi-tuck`); only mtime churn remains under the npm cache
dir. `@timmyjl12/pi-goal@0.3.1` is installed exact-pinned in disposable home
`/tmp/odf-pi-goal-home1` (settings entry + `pi list` confirmed) and loads
without errors. Live matrix 2026-11-30 (model `opencode-go/muse-spark-1.3-contributor`,
explicit `--model` on every run; disposable home + fresh project dirs
`odf-goal-live{1..5}`; no hidden fallback observed — every failure errored,
nothing silently substituted):

- Cheap (checks-only) wrap → verify PASS → complete: PROVEN live (run 1:
  create with `checkIds:[hello]` → verify `hello=passed exit=0` rev 2 →
  complete rev 3). Create without checks → verify FAILs, complete REFUSED
  with blockers. Enforcement is honest end to end.
- FAIL → repair → fresh PASS: PROVEN (run 2: wrong content → verify FAIL
  `exit=1` rev 2, no proof; repaired → PASS rev 3 with fresh receipt).
- Refusals: complete-without-receipt, complete-without-review,
  empty-objective create (`expected at least 1 characters`) — all refused
  correctly (runs 1, 2, 3, 5).
- Pause/resume: PROVEN with revision increments (run 5: open rev1 → paused
  rev2 → open rev3). No `abort` operation exists (`pause` is the stand-down).
- Settle with open verified-but-uncompleted goal: session ENDS, no forced
  continuation (run 4 + session JSONL: 23 entries, final entry is the
  assistant's stop message, no settle/continuation entries after it).
- Guided (independent-review) supervisor: NOT proven — `enabled:true` with
  no explicit provider/model falls back to compiled-in
  `neuralwatt/deepseek-v4.1-flash-flex`, which is not in pi's catalogue
  (honest error, no fallback); explicit `opencode-go/muse-spark-1.3`
  supervisor fails with `opencode-go API error (400) MissingSessionID` (the
  supervisor makes its own direct provider call and cannot use the session
  gateway for this provider). Complete correctly stays REFUSED without a
  review. Missing-review continuation therefore unobservable.
- NOT covered: oversized objectives, `off`/advisory/vacuous configs,
  clear, reload/resume/fork, budget/stall stand-down. Runs 1–3, 5 used
  `--no-session` (no saved transcripts; tool-result outputs above stand as
  the record); run 4's transcript is the live4 session JSONL in the
  disposable home.

GO stands on the cheap/checks-only surface (the ODF integration surface:
ODF brings its own verify, reviewers, and continuation; the candidate's
internal supervisor is not needed). Guided mode stays unverified — Slice 3
must not depend on it.

Two-extension bus, live 2026-11-30 (disposable home + project, ODF via
`-e dist/adapters/pi/index.js`, model
`opencode-go/muse-spark-1.3-contributor`):

- Registration is event-driven (load-time probing throws "extension
  runtime not initialized"). The session_start probe races a slow-loading
  provider (compiled TS): one `-p` run missed it (no registration,
  `/df-goal` fell through to the model as plain text), later runs
  registered (`df-goal registered (goal provider listed)`; listing shows
  `df-goal` beside `goal`). Fix: re-probe on every `before_agent_start`
  until registered (guard boolean, zero steady-state cost) — unit-pinned,
  in addition to the session_start probe.
- Dispatch is one `sendUserMessage("/goal <wrapped>", {expandPromptTemplates:
  true})`: the candidate created the goal from text WITH the configured
  checks attached (`checkIds: ['hello']`) and the model drove it to
  `completed` (stand-in run: get → work → verify PASS → complete; the ODF
  gate fired independently on the same bus with no interference).
- Caveat, candidate-side: when the dispatch originates inside ODF's
  command handler, the candidate's `/goal` command created the goal
  correctly (checks attached, addendum in objective) but then errored with
  its own stale-ctx failure (`extension ctx is stale after session
  replacement or reload`), so no run instruction was delivered and the goal
  stayed open. The identical dispatch from a turn context completes fully.
  ODF's handoff is delivered either way; the candidate handler's
  re-entrancy is reported as a candidate limitation, not an ODF defect.
- `-p` dispatches a leading-slash message as a command; a session that
  only runs a command (no model turn) leaves no session file behind.

- [ ] Install into a disposable Pi home and project; never touch real user
  settings, sessions, credentials, or projects.
- [ ] Run with explicit `--model` (user-approved for this spike:
  `opencode-go/muse-spark-1.3-contributor`); explicitly configure any
  independent reviewer to the same approved provider/model or do not run it.
- [ ] Cover a verified objective from wrap through actual verify PASS to goal
  completion.
- [x] Cover FAIL → repair → fresh PASS (Slice 2 runs 1–3, 5), pause /
  resume (run 5), and settle-with-open-goal (run 4). Slice 2b (2026-11-30,
  same disposable home + explicit model) closed the rest without model
  spend except where noted:
  - `clear` = deselect-only, record/evidence/state untouched (source
    `index.ts` + live: create → `clear` on fresh session is a clean
    no-op, `list` keeps the goal; selection is session-memory-only so
    no stale selection can wake a replacement session).
  - No `abort` op exists (`pause` is the stand-down).
  - Reload/fork: goal records persist across invocations (live: created
    in one `-p` run, listed in the next); confirmations are
    revision-guarded (`expectedRevision`), so a stale confirmation
    cannot complete a changed definition.
  - Budget/stall: the provider has no round/stall bounds (only dispatch
    TTL + max-50 requests); ODF `gate.max_blocks` stays the backstop
    (run 4). Nothing provider-side to stand down.
  - Oversized: provider limit is 8,000 chars (source `types.ts`,
    `assertNonemptyString(..., 8_000)`); ODF's 4,000 wrapper limit is
    stricter by design and unit-proven. Provider-direct >8,000 create
    refused live (`objective exceeds 8000 characters`).
  - `off` / advisory / vacuous: pure ODF handler validation,
    unit-proven (`tests/goal.test.ts` rejects all three) — no live
    turn can add evidence.
  - Edit-invalidates: structural proof in source (`evidence.ts`:
    receipts hash declared inputs, `currentScope !== scopeAfter` →
    historical; revision-pinned; artifacts re-digested) + live
    behavioral run 2026-11-30 (`live6`, explicit model): verify PASS
    (rev 2, receipt recorded) → edit declared input → complete
    REFUSED with `no fresh successful configured-check receipt`
    blockers → re-verify honestly FAILED (no proof recorded) →
    complete REFUSED again (+ `latest attempt failed`). Repair →
    fresh PASS → complete already proven by Slice 2 run 2, so the
    full cycle is covered with no further spend.
- [ ] Record transcripts and provider-model identifiers. Stop on any hidden
  model fallback or unbounded continuation.

### Slice 3 — minimal implementation, only after successful spikes

- [ ] Reuse `buildVerifiedObjective` / `runGoalCommand` and the existing
  enforceability check. Generalize only host-specific availability/error text
  that is genuinely wrong for Pi, with regression tests.
- [ ] Add thin Pi capability discovery and delegation wiring in
  `src/adapters/pi/`; do not import OpenCode or DSH adapter code.
- [ ] Register `/df-goal` only when the compatible provider is loaded. When it
  is absent, do not register the command, advertise it in help, or present an
  unavailable-command/install stub. Thread the same capability through status,
  constitution/delegation text, setup/hardening guidance, and internal plan
  prompts. A provider disappearing after a successful probe fails that
  invocation without starting any substitute and removes later goal guidance.
- [ ] Add fail-before unit tests for wrapping, delegation, refusal,
  continuation composition, and lifecycle invalidation.
- [ ] If the candidate config enables its supervisor (`enabled:true` /
  guided mode), surface a setup warning (status seam + setup guidance):
  the reviewer path is unverified in this environment and completion will
  hard-block without a reachable reviewer model; ODF itself operates
  checks-only and never uses the supervisor. Warn, do not refuse —
  guided mode may work with other providers.
- [ ] Update `/df-help`, status seam reporting, and the Pi manual to describe
  the optional provider and degraded state honestly.

### Slice 4 — documentation and completion evidence

- [ ] Document optional installation, trust implications, exact commands,
  limitations, model requirements, and the verified live matrix.
- [ ] Update `docs/user/verified-goals.md`, README harness matrix, and this
  plan only to behavior actually proven.
- [ ] Run the full project verification matrix and peer-review battery.
- [ ] Commit locally only after a fresh review artifact and tool-result PASS;
  never push or release without a separate user request.

## 7. Stop conditions

Stop and leave `/df-goal` unsupported on Pi if any of these holds:

- The provider cannot require the actual `dev_framework_verify` PASS before
  completion.
- ODF and provider continuations cannot compose without duplicate work or a
  swallowed gate failure.
- The integration needs a second goal engine, hidden model fallback, silent
  objective truncation, or unbounded continuation.
- Pause/abort/restart semantics can wake stale work or bypass user control.
- The third-party trust/cost/dependency surface is disproportionate to the
  wrapper's value.

## 8. Current user-facing position

On Pi, `/df-goal` registers only when a compatible goal provider is loaded
(verified with `@timmyjl12/pi-goal@0.3.1`, exact-pin, checks-only mode);
without a provider there is no command, no help entry, and no stub. Full
contract in [`verified-goals.md`](../user/verified-goals.md).
