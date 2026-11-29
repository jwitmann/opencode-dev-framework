# Plan 30 — Pi verified-goal integration

**Status:** proposed and deferred. Research recorded 2026-11-29. No goal
integration is implemented or live-proven. Do not treat this document as a
compatibility claim for any third-party package.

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

| Candidate | Documented contract | Why consider it | Questions before selection |
| --- | --- | --- | --- |
| `@mrq/pi-goal` | OpenCode-inspired `/goal`; branch-local state; reviewer per round; 50-round and repeated-stall bounds; pause/resume/clear; zero runtime dependencies | Smallest conceptual and packaging surface; closest delegation target | Source audit; exact delegation seam; continuation composition; whether reviewer honors the tool-result PASS; Pi 1.7 compatibility |
| `pi-goal-x` | Guided or ordered goals, persistent tasks/subtasks, optional independent completion auditor | Rich planning and audit UI; `/goal-direct` is a possible delegation path | Larger feature/cost surface; auditor model must be explicit; determine whether ODF should use only the direct path |
| `@timmyjl12/pi-goal` | Acceptance criteria, evidence, configured-check receipts, independent-review or checks-only completion | Strong deterministic-check model and documented continuation arbitration | Largest configuration/integration surface; defaults and reviewer model need review; avoid duplicating ODF's existing gate/config contract |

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

- [ ] Read the selected package's source, tests, manifest, and license.
- [ ] Record its settlement hooks, command/delegation surface, state entries,
  reviewer invocation, model selection, limits, and error behavior.
- [ ] Verify the Pi 1.7 host API needed for capability discovery and command
  delegation from installed type declarations and official docs.
- [ ] Write the stop/go decision in this plan before implementation.

### Slice 1 — hermetic compatibility spike (scripted models only)

- [ ] Load ODF and the candidate in a disposable SDK/session fixture.
- [ ] Use scripted model responses to drive objective start, FAIL, repair,
  verify PASS, goal completion, pause, abort, and resume.
- [ ] Capture continuation entries and provider requests. Prove exactly one
  delegation and no duplicate settlement continuation.
- [ ] With the provider present, verify registration/help/status and internal
  plan guidance select `/df-goal`; with it absent, verify all omit it and use
  the ordinary verify + completion-gate path.
- [ ] Prove a prose-only PASS cannot complete, and an edit after PASS
  invalidates completion until a fresh tool-result PASS exists.
- [ ] Keep all tests free of real model calls and real tool shells.

### Slice 2 — live compatibility matrix (explicit approval and model)

- [ ] Install into a disposable Pi home and project; never touch real user
  settings, sessions, credentials, or projects.
- [ ] Run with `--model kimi-coding/kimi-for-coding`; explicitly configure any
  independent reviewer to the same approved provider/model or do not run it.
- [ ] Cover a verified objective from wrap through actual verify PASS to goal
  completion.
- [ ] Cover FAIL → repair → fresh PASS, missing-review continuation, pause,
  resume, clear, abort, reload/resume/fork, and budget/stall stand-down.
- [ ] Cover empty/oversized objectives, `off`, advisory, and vacuous
  configurations: each must refuse clearly without starting an unverified
  substitute. With no compatible provider, verify `/df-goal` is absent from
  registration and help rather than producing a capability-error command.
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

Pi currently registers no `/df-goal`. Third-party candidates are under
evaluation only. Users should not infer that installing a goal package enables
ODF verification or that any candidate has passed the compatibility matrix.
