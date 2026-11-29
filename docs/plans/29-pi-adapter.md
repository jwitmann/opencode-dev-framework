# Plan 29 — Pi adapter

**Status:** implemented and live-proven, 2026-11-29. Slices 0–7 green with
full unit, review, and live matrices (see the Slice 7 receipt). Pi
1.7.0 was the proven host. The adapter ships in the package manifest
(`pi.extensions`) with the user manual at `docs/user/pi.md`.

## 1. Read first and obey the repository contract

1. `AGENTS.md` — workflow, validation, local commits, and never-push rule.
2. `docs/plans/00-restart-brief.md` — current project state.
3. `docs/plans/03-config-spec.md` and `04-hook-mapping.md` — existing config and
   OpenCode hook contracts.
4. `docs/plans/25-dsh-adapter.md` — nearest implementation precedent: one shared
   core, thin host adapters, evidence before packaging.
5. `docs/plans/28-host-expansion-survey.md` — host ownership boundary. Pi is the
   sanctioned in-process candidate; command-hook hosts route to `anticomputer/dev-framework` (BAS).
6. `src/core/run-hooks.ts`, `harness.ts`, `commands.ts`, `lint.ts`, `protect.ts`,
   `runtime-status.ts`, and `src/adapters/dsh/index.ts` — the actual seams.

Execution constraints:

- Do **not** create a branch unless the user explicitly asks for one.
- Commit locally only after a complete, reviewed, green logical unit. **Never
  push, publish, or cut a release without a separate explicit user request.**
- No new runtime dependency is justified by this plan. In particular, do not add
  TypeBox merely for tool schemas; Pi validates JSON Schema. Host type imports
  must be type-only or supplied through Pi's documented host-package mechanism.
- Keep existing code Bun-compatible for OpenCode and Node-compatible for Pi.
- No TUI work, new config format, additional host, BAS change, or unrelated
  refactor is in scope.
- Do not weaken or bypass an active ODF gate. Fix the underlying cause.
- Any live model run requires the user's approval for that spike and an explicit
  model. Use `--model kimi-coding/kimi-for-coding`; never rely on a backend
  default. Unit tests never make model calls.
- Use disposable Pi state and project directories for all probes/live runs. Do
  not modify the user's real Pi settings, sessions, credentials, or projects.

Run the existing matrix before the first product edit to establish a baseline:

```bash
npm run check
npm run lint:md
npm run typecheck
npm run test
npm run build
```

## 2. Verified research baseline

Local host: **Pi 1.7.0**. `pi --list-models` initially reported no models, then
worked after the user reloaded shell configuration. It now exposes
`kimi-coding/kimi-for-coding`, among others. No provider prompt was sent during
research.

Official references checked on 2026-11-29:

- Extensions: <https://pi.dev/docs/latest/extensions>
- Packages: <https://pi.dev/docs/latest/packages>
- CLI: <https://pi.dev/docs/latest/cli>
- Settings: <https://pi.dev/docs/latest/settings>
- JSON/RPC lifecycle: <https://pi.dev/docs/latest/json>
- SDK: <https://pi.dev/docs/latest/sdk>

Installed examples under the globally installed
`@earendil-works/pi-coding-agent` package:

- `examples/extensions/protected-paths.ts` — `tool_call` denial for `write`/`edit`.
- `examples/extensions/permission-gate.ts` — dangerous-`bash` confirmation and
  non-UI denial.
- `examples/extensions/subagent/` — isolated `pi` subprocesses, JSON output,
  custom agent definitions, tool restrictions, abort propagation.
- `examples/extensions/send-user-message.ts` — steering/follow-up delivery.

Use `npm root -g` to locate that package on the current machine; inspect its
installed `dist/core/extensions/types.d.ts` rather than guessing event shapes.

### Critical lifecycle facts

- `tool_call` runs before execution and returns
  `{ block?: boolean, reason?: string, terminate?: boolean }`.
- `tool_result` runs after execution and can patch `content`, `details`,
  `structuredContent`, `isError`, and `usage`.
- Pi executes sibling tools concurrently by default; preflight is sequential but
  result handlers may interleave in completion order.
- `agent_end` is **not** a completion boundary: retries, compaction recovery,
  steering, and queued work may follow.
- `agent_before_settle` is the actionable final boundary. It can return appended
  entries plus `continue: true`, ensuring one next provider request.
- `agent_settled` is notification-only. Aborted runs skip `agent_before_settle`.
- Boundary handlers compose: later handlers see earlier entry/continuation
  proposals. An adapter must preserve other extensions' entries and decisions.
- An unconditional continuation loops forever. ODF's existing budgets and
  no-progress detection remain mandatory.

## 3. Target contract

### Initial supported scope

Deliver the existing ODF contract on Pi, using the same `.dev-framework.yml` and
`.dev-framework/` project home:

- `off`, `advisory`, `standard`, and `strict` semantics;
- constitution, session duties, and startup drift mention;
- optional pre-flight artifact gate;
- protected-path and dangerous-command decisions;
- changed-file tracking, including failed/partial edit attempts;
- configured format-then-lint with model-facing, same-run findings;
- typecheck, tests, acceptance checks, strict changed-file lint, and substantive
  fresh review validation;
- anti-weakening, pass-cache invalidation, block budget, and no-progress stand-down;
- session and stored gate ignores;
- status, runtime, profile, verify, init, update, ignore, and help surfaces;
- npm/local/git package installation and lifecycle documentation.

### Explicitly deferred or degraded

- **`df-goal`:** unsupported until a native Pi goal/delegation contract is
  established. Do not register a fake wrapper or imply evidence enforcement.
- **Automatic specialist dispatch:** optional follow-up slice. Inline specialist
  review is the documented fallback until subprocess dispatch is live-proven.
- **TUI parity:** out of scope and unnecessary. Text output is sufficient.
- **Persistent pass state across process restarts:** unwanted. A new runtime
  re-verifies from scratch. Memory-backed block/no-progress stores are acceptable
  initially, matching the DSH precedent; document the reset honestly.

No OpenCode or DSH behavior change is intended. A shared-core fix requires a
regression test and the full existing suite; otherwise leave existing adapters
untouched.

## 4. Architecture and core reuse

Expected new files:

```text
src/adapters/pi/
├── index.ts       # default extension factory + Pi registration
└── extract.ts     # pure Pi-envelope → core-input helpers

tests/
├── pi-adapter.test.ts
└── pi-lifecycle.test.ts   # split only if the suite benefits from the boundary
```

Do not add `state.ts` or another abstraction preemptively. Follow the DSH
adapter's local shape and extract only when a real second use exists.

| Responsibility | Existing core to reuse |
| -------------- | ---------------------- |
| Config and reload | `loadConfig`, `configMtimeMs`, `reloadConfigIfChanged` |
| Initial anti-weakening contract | `snapshotEnforceable` |
| Constitution and duties | `loadConstitution`, `renderDutyRoster`, `driftMentionLine` |
| Pre-flight | `artifactStateFirst`, `preflightBlockReason`, `PREFLIGHT_RELS` |
| Guardrails | `checkToolCall`, `decideFileGuard`/`decideShellGuard` where a narrower seam is useful |
| Child artifact ownership | `isReviewArtifact`, `childArtifactDenial`, with explicit Pi parent evidence |
| Changed files | `createChangedFileTracker` |
| Format/lint | `formatFile`, `lintFile`, `createLintLimiter`, `isFormatFailure`, `isLintFailure`, `summarizeFormat`, `summarizeLint` |
| Completion | `runCompletion`, `actOnVerdict`, `continuationMessage` |
| Memory-backed state | `createBlockStore(undefined, map)`, `createStuckSnapshotStore(undefined)`, `createPassCache()` |
| Manual verification | `verifyGate` with the live tracker and session-ignore snapshot |
| Profile and ignores | `changeProfile`, `parseIgnoreArgs`, `parseIgnoreToolInput`, `dfIgnore` |
| Init/update | `runInitScaffold`, `runInitCommand`, `runUpdateCommand`, `checkTemplateUpdates` |
| Status/help/runtime | `renderStatus`, `renderHelp`, `renderRuntimeStatus`, `readRuntimeStatus`, `stampRuntimeStatus` |
| Host command execution | existing `runCommand` / `RunCommand` |

The Pi adapter must not import OpenCode or DSH adapter code. Conversely, do not
move Pi behavior into core merely because it is shared text.

### Runtime-status vocabulary

`runtime-status.ts` currently names OpenCode and DSH boundaries. Add explicit Pi
vocabulary where needed (`agent_before_settle` / settlement continuation) and
update rendering and parsers with tests. Never report Pi as `experimental.idle`
or DSH `turn-stopping`. Preserve existing OpenCode/DSH output unless a deliberate
shared wording improvement is requested.

Likewise, `renderStatus` currently has OpenCode-specific continuation wording.
Provide an honest Pi rendering path without populating DSH-only `HostSeams` or
inventing goal/reviewer availability.

## 5. State and lifecycle model

Use `ctx.cwd` as the project directory and
`ctx.sessionManager.getSessionId()` as the session identity. Do not resolve
project identity from `process.cwd()` alone.

- Build one adapter state per extension runtime/project, with per-session block,
  no-progress, instruction-fingerprint, and reviewer-dispatch data keyed by Pi
  session ID.
- `session_start` (`startup`, `reload`, `new`, `resume`, `fork`) establishes the
  current runtime state. A new runtime starts with no cached PASS and re-runs the
  final-tree contract.
- `session_shutdown` releases session-scoped resources and unsubscribes anything
  explicitly registered outside the normal extension lifecycle. Start no
  background process, watcher, socket, or timer from the extension factory.
- Parallel edits share the existing lint limiter. Session state must not leak
  across two Pi session IDs or across a runtime/project replacement.
- A resumed/forked session gets a deliberate state reset/rebuild. Never infer
  that an earlier in-memory PASS still covers the current tree.
- Child sessions owe no review artifact and cannot invoke gate tools or write
  the parent's review artifact. This requires explicit parent evidence in the
  reviewer slice; until then, do not claim automatic child detection.

Config-load failure logs clearly and mounts no enforcement, matching existing
adapter behavior. `profile: off` mounts no active hooks/tools. A later activation
may require `/reload` or a new session; document that rather than pretending a
dead mount can administer itself.

## 6. Slice 0 — Pi evidence spike before production code

**Goal:** prove the required seams on the installed host before changing the
published package.

Use a throwaway extension outside the repository's product source. Suggested
scratch layout:

```text
/tmp/opencode/odf-pi-spike/
├── agent/       # PI_CODING_AGENT_DIR
├── sessions/    # PI_CODING_AGENT_SESSION_DIR or --session-dir
├── project/     # disposable target project
└── probe/       # probe extension and sanitized observations
```

The probe should record event name, tool name, argument keys, cwd, session ID,
and relevant outcome—not secrets, file contents, credentials, or prompts.

Prove, in order:

1. The extension loads from a compiled JS entry and from the documented Pi
   development loading path; commands and one trivial tool register.
2. `before_agent_start` exposes the structured prompt section mechanism needed
   for deduplicated constitution/duty updates.
3. Real `tool_call` envelopes for `write`, `edit`, and `bash` expose the expected
   path/command fields and block decisions are honored.
4. Real `tool_result` envelopes expose enough information to track edits and
   append model-facing findings without losing existing result fields.
5. `agent_before_settle` can request exactly one bounded continuation with a
   custom message; a subsequent PASS settles. Verify abort/non-completed behavior.
6. Status/help text can be displayed without causing a model turn. Init/update
   handoff has a non-recursive next-turn delivery path.
7. Package loading works in a scratch Pi home without modifying the user's real
   settings.

Static loading/model-discovery checks need no provider call. Obtain explicit user
approval before any live prompt, then use the explicit model named above.

**Stop conditions:** if settlement continuation, real tool denial, or safe
next-turn handoff cannot be proven, stop implementation and record the exact
host gap in this plan and `08-notes.md`. Do not substitute `agent_end`, claim
support from documentation alone, or proceed to packaging.

**Exit:** sanitized observations and a short spike receipt appended to this plan;
no production adapter yet.

## 7. Slice 1 — Adapter lifecycle, constitution, and duties

Implement the default Pi extension factory in `src/adapters/pi/index.ts`:

- initialize the shared `HookState` with injected `runCommand`, logger, tracker,
  memory-backed stores, lint limiter, pass cache, ignores, and anti-weakening
  snapshot;
- register `session_start`/`session_shutdown` lifecycle handling;
- register `before_agent_start` to refresh constitution, duty roster, and drift
  mention from the current config;
- prefer structured `systemPromptOptions.sections` updates keyed by stable ODF
  section names over persistent custom messages;
- change Pi-facing text only when content changes, avoiding duplicate injections
  and unnecessary prompt-cache misses;
- keep `off` fully dormant and advisory non-blocking.

Tests must prove:

- valid mount and config-load failure behavior;
- first injection, unchanged-content deduplication, and changed-content refresh;
- no duplicate roster/drift lines after repeated starts;
- new/resume/fork/reload rebuild semantics and no cached PASS reuse;
- independent state for two session IDs;
- shutdown cleanup and no factory-started background work;
- no OpenCode/DSH import or behavior change.

Run the full matrix. New behavior needs fail-before/pass-after evidence.

## 8. Slice 2 — Pre-flight and guardrails

Register `tool_call` and add pure extraction in `extract.ts`:

- `write`/`edit`: `input.path`;
- `bash`: `input.command`;
- `powershell`: its command field, after inspecting the installed type;
- unknown/custom/malformed input: safe no-match, never a property-access crash;
- redirect targets where the shared command parser exposes them, with explicit
  tests rather than claiming parity by assumption.

Enforcement order mirrors existing adapters:

1. child review-artifact ownership check where parentage is known;
2. pre-flight denial, with the pre-flight artifact itself writable through its
   resolved relative/absolute spellings;
3. `checkToolCall` protected-path and dangerous-command verdict;
4. profile mapping: advisory warns/allows, standard/strict deny, off abstains.

Return `{ block: true, reason }` for denial. Do not set `terminate`: a denied edit
must not kill the whole run. Unexpected guard errors follow the existing
profile-dependent policy rather than relying on Pi's exception handling.

Tests: allowed edit, protected relative/absolute paths, dangerous shell, advisory,
off, `protect_off` (guardrails off while pre-flight/lint/gate stay on), pre-flight
ordering and artifact exemption, malformed envelopes, PowerShell, redirect
coverage, and child-artifact denial with explicit parent evidence.

## 9. Slice 3 — Changed-file tracking and post-edit format/lint

Register `tool_result`:

- reload config and skip only when the profile is fully off;
- extract all relevant paths, including supported redirect targets;
- track before inspecting `isError`, because failed tools may partially write;
- on failed calls, track but do not format/lint an unreliable result;
- on success, run configured formatting before linting through the shared
  limiter and existing helpers;
- preserve original `details`, `structuredContent`, `usage`, and unrelated result
  content when appending ODF feedback;
- append clear `[odf post-edit]` text stating that the edit landed and needs
  repair.

For model-actionable lint findings in standard/strict, Pi may set `isError: true`
and return the finding text immediately, matching DSH's stronger same-run repair
loop. Advisory only reports. Formatter failures and infra-looking lint outcomes
(timeout, exit 127, or silent nonzero) must not be mislabeled as model-fixable
lint or used to wedge the edit; log them and retain gate tracking.

Tests must pin result-field preservation (especially `structuredContent`), partial
writes, no-path tools, duplicate paths, formatting order, infra classification,
advisory/off behavior, parallel completion order, and limiter use. No formatter
or linter recursion should be introduced through Pi tools.

## 10. Slice 4 — Completion at `agent_before_settle`

Register only the actionable settlement boundary:

1. reload config and skip `off`, child sessions, and non-completed outcomes;
2. call `runCompletion(state, sessionID)`;
3. use `actOnVerdict` for common logging and continuation text;
4. on `blocked`, preserve `event.entries`, append one
   `custom_message` entry such as `customType: "odf-completion-gate"`, set
   `display: false`, and return `continue: true`;
5. on PASS or stand-down, add no continuation;
6. preserve other extensions' existing continuation proposals and entry order.

Do not gate on `agent_end`. Do not start new work from `agent_settled` while
handlers are still settling.

Tests must prove red-gate continuation, review-missing continuation,
anti-weakening, PASS settlement, max-block stand-down, third-identical-failure
stand-down, changed-failure reset, unchanged-tree skip, child skip, abort/error
skip, entry composition, and exactly one requested provider request per boundary.
Include two concurrent sessions and a reload between evaluations.

Extend runtime/status types and rendering for Pi with fail-before/pass-after
coverage. The Pi status must describe settlement continuation, memory/reset
semantics, missing native goal support, and inline review fallback honestly.

## 11. Slice 5 — Agent tools and human commands

Use native Pi registration. Prefer plain JSON Schema plus existing runtime
validation; avoid TypeBox runtime imports.

| Surface | Required behavior |
| ------- | ----------------- |
| `dev_framework_verify` | `verifyGate` over the live tracker + ignores; text PASS/FAIL; never increments blocks or requests continuation |
| `dev_framework_set_profile` | validate profile, call `changeProfile`, then make the new config effective through the shared reload path |
| `dev_framework_ignore` | `parseIgnoreToolInput` → `dfIgnore`; readable invalid-input result; refresh config after a stored write |
| `dev_framework_status` | current Pi-specific status, changed files, block counts, and real limitations |
| `dev_framework_runtime` | read/render the Pi runtime snapshot without guessing before first report |
| `dev_framework_init` | run the shared scaffold/trial-run and return or deliver the wizard brief without recursive model execution |
| `dev_framework_update` | detect drift and return/deliver the review handoff; never rewrite templates directly |

Register human `df-status`, `df-runtime`, `df-help`, `df-profile`, `df-verify`,
`df-ignore`, `df-init`, and `df-update` commands with Pi's slash-command naming.
Full reports use text display without feeding an LLM turn. Short confirmations
may use notifications when UI exists; print/RPC modes still need a working text
path.

For init/update, use the spike-proven `nextTurn`/custom-message delivery only
when a handoff is necessary. A clean rerun stays silent and never starts a
no-op agent turn. An agent-tool invocation during a running turn returns the
brief as its tool result instead of recursively starting another run.

Do not register `df-goal` while native goal support is absent. Documentation
must state this capability gap explicitly.

Tests cover every registration, invalid inputs, unchanged-tree verification,
retry-state non-mutation, no-LLM status/help calls, init/update handoff versus
clean rerun, print/RPC-safe text output, and child denial/redirect for every gate
tool when child detection is available.

## 12. Optional slice 6 — Specialist subprocess dispatch

This slice is required only if claiming automatic specialist dispatch. It is not
required to document inline specialist review as the initial supported fallback.

Use the installed Pi subagent example as the pattern, not as an invisible product
dependency:

- isolated `pi` subprocess with explicit model and disposable/session-safe state;
- pattern/style/correctness reviewers restricted to read/search tools;
- test-grounding receives only the controlled command execution it needs and
  never edits product code;
- explicit parent/child role propagation so the child completion gate and review
  ownership stay with the parent;
- findings return as text to the parent, which resolves them and writes the fresh
  review artifact;
- abort/timeout/spawn/error output remains visible;
- no reviewer writes `review.md`, invokes gate tools, or silently changes model;
- absent/unproven dispatch falls back to the same inline review bar, loudly and
  without claiming a specialist ran.

Live-proof one real finding and one clean review before marking this slice done.
Do not enable project-local agent prompts outside the user's trust policy.

## 13. Slice 7 — Package, installation, and documentation

### Package

- Build `dist/adapters/pi/index.js` through the existing `tsconfig.json`.
- Add `package.json` `pi.extensions` pointing at that built entry.
- Reuse shipped templates/skills where Pi supports them. Verify whether the
  existing `.agents/skills` mirror is sufficient before adding any `.pi` mirror.
  Do not create a second skill copy by default.
- Host-provided Pi modules are peer/development/type dependencies only, never
  bundled as a second runtime copy. Prefer type-only imports and plain JSON
  Schema to avoid TypeBox altogether.
- Do not add a public `./pi` export unless Pi actually needs it;
  `pi.extensions` is the package-loading seam.
- Do not add `install-pi` unless a real profile-wiring requirement emerges.
  Pi's documented `pi install/remove/update` commands should be enough.

Validate `pi install` from a local package into a disposable Pi home, `pi list`,
hot reload, `pi update --extensions`, and `pi remove`. Confirm the built package
contains `dist`, rules, templates, and required runtime dependencies without
bundling Pi itself.

### Documentation

Once live evidence exists, update together:

- new `docs/user/pi.md`: install/mount, contracts, commands/tools, limitations,
  lifecycle, troubleshooting, and live evidence;
- README: equal Pi installation path and harness comparison, without changing
  its existing section structure;
- `docs/README.md`: OpenCode, DSH, and Pi as equal adapter choices;
- `docs/dev/architecture.md`: Pi entry point and plan-29 reference;
- `AGENTS.md`: supported adapter layout and any Pi live-run constraint;
- `docs/plans/00-restart-brief.md`, this plan, and the implementation checklist;
- `docs/plans/08-notes.md`: actual host gaps and tripwires only;
- `docs/user/team-setup.md` only if Pi adds a new generated-file ownership class;
- `docs/user/lifecycle.md`: link the Pi-specific upgrade/removal section.

Do not claim support before the live matrix passes. Document inline reviewer
fallback and missing `df-goal` as current limitations, not hidden omissions.

## 14. Verification matrix

### Every product slice

Run the narrow new tests frequently, then the full project matrix before commit:

```bash
npm run check
npm run lint:md
npm run typecheck
npm run test
npm run build
```

Verify `dist/` contains the Pi adapter. Use stubbed Pi contexts and `RunCommand`
in unit tests; never shell out to real model providers or project tools in those
tests. Every behavior change needs a test demonstrated to fail without the change
and pass with it. Re-run after any later product edit; a stale PASS is invalid.

### Live evidence before “supported”

Use a disposable project, Pi home, and session directory with the explicit model.
Capture enough transcript evidence to prove, not merely report:

1. constitution and duty injection without duplication;
2. protected-path and dangerous-command denial;
3. pre-flight denial and artifact release;
4. format/lint feedback after a real edit, including one repair;
5. red-test completion continuation and subsequent PASS;
6. missing/stale review continuation and fresh-artifact PASS;
7. budget and no-progress stand-down without a false completion claim;
8. advisory and off behavior;
9. unchanged-tree skip and abort/error behavior;
10. status/runtime/verify/ignore/init/update surfaces;
11. package install, reload, update, and removal;
12. specialist dispatch if that optional claim is made.

Record host version, exact model, scratch paths, session IDs, and outcomes in the
plan's receipt. Do not include credentials, private prompts, or private source.

### Final review

Before declaring a slice complete, run the repository's prescribed peer-review
cadence, resolve blocking findings, write a fresh `.dev-framework/review.md`,
and re-run the full matrix. The summary is written only after verification and
review are green.

## 15. Risks and stop conditions

- **Wrong completion boundary:** using `agent_end` creates premature gates. Stop
  and correct the adapter if `agent_before_settle` cannot be proven.
- **Handler composition:** replacing another extension's entries/continuation
  decision breaks coexistence. Preserve the full proposal.
- **Parallel tool execution:** shared mutable assumptions can lose edits or lint
  the wrong result. Test completion-order interleaving and limiter behavior.
- **Result laundering:** replacing `content` can drop `structuredContent`.
  Preserve every unrelated result field.
- **Recursive handoff:** init/update or reviewer delivery must not trigger nested
  turns from an active tool. Use the spike-proven delivery path.
- **Stale state after reload/resume/fork:** no cached PASS or prior block snapshot
  may silently bless a new runtime. Rebuild deliberately.
- **Reviewer recursion:** a child Pi process must not become another top-level
  review owner. Explicit role propagation is mandatory for dispatch claims.
- **Dependency duplication:** loading a second copy of Pi/TypeBox can split
  registries and classes. Keep host packages out of runtime dependencies.
- **Silent capability gaps:** no pretending that goals, specialists, TUI, or
  persistence exist. Document the exact supported contract.
- **Host upgrades:** use Pi 1.7.0 for the initial receipt and re-probe on upgrade.
- **Scope drift:** do not add BAS ports, other hosts, unrelated core refactors,
  or OpenCode/DSH changes. Report blockers and unrelated findings instead.

## Slice 7 receipt (2026-11-29, Pi 1.7.0, `kimi-coding/kimi-for-coding`)

Package lifecycle proven in disposable home `/tmp/odf-pi-pkg-home`
(agent dir only, never the user's real settings): `pi install`
(local path) → `pi list` shows the package → plain `pi -p`
startup mounts the factory (no `-e`) → `pi update --extensions`
("already up to date") → `pi remove` → `pi list` empty.
`pi.extensions` manifest + `dist/adapters/pi/index.js` present in the
built package (`files` already covers `dist/`). No `install-pi` added:
`pi install/remove/update` suffice. Skills mirror
(`./templates/.opencode/skills`) declared in the manifest; per-resource
surfacing goes through `pi config` and is not separately live-proven.

Live matrix (disposable project/home/sessions under
`/tmp/odf-pi-live2/`, installed package, explicit model every run;
prompts all scoped to the project dir per the roaming lesson):
constitution/duties cited unprompted (R1); `.env` denied via `bash`
and `edit` in standard (R1); pre-flight release via artifact (R-B2),
with the bash-append bypass recorded as a known shared-core wrinkle
(see `08-notes.md`); staged `NOLINT` marker failed post-edit lint
(`exit 1`, model-facing) then repaired clean (R1); red tests repaired
without weakening to PASS (R-D2); review-block continuation with
three read-only specialist children, one `[should-fix]` resolved by
rebuttal, fresh review, PASS (R-C); `max_blocks: 1` + always-red
check stood down loudly with no false claim (R-E2); advisory
warned/allowed/reported and `off` abstained with surfaces intact (R-F/G); unchanged
skip (R-D) and SIGINT abort with no settle (R-I); all seven agent
tools and all eight human commands exercised, `/df-status` and
`/df-verify` rendering headless with no model turn (R-J/H).
Honest deltas: red-`continue:true` is unit-pinned per reason and
live-proven via the review-block wire; no-progress stand-down is
unit-pinned (budget stand-down is the live-proven half);
pre-flight denial on `edit`/`write`/`patch` is unit-pinned with live
release. Preflight YAML breakage mid-matrix also demonstrated the
documented fail-open: loud `loadConfig` error, no enforcement, no
throw.

Verification contract: `dev_framework_verify` run on the final
committed tree returned `DEV_FRAMEWORK_VERDICT: PASS` (no changed
files, gate skipped by rule). Tool-result evidence, not a substitute
matrix — the full matrix above stands as the behavioral proof.

## 16. Completion checklist and handoff

- [x] Slice 0 evidence spike and stop/continue decision recorded.
- [x] Slice 1 lifecycle/constitution/duties green and reviewed.
- [x] Slice 2 pre-flight/guardrails green and reviewed.
- [x] Slice 3 tracking/format/lint green and reviewed.
- [x] Slice 4 settlement gate/status green and reviewed.
- [x] Slice 5 tools/commands green and reviewed.
- [x] Specialist dispatch live-proven (slice 6 + R-C clean review with
  a real `[should-fix]` finding).
- [x] Package lifecycle proven in a disposable Pi home.
- [x] Pi manual and all current project documentation updated.
- [x] Full live matrix recorded on the final tree.
- [x] Full project matrix and peer review green on the final tree.
- [x] Local commits completed; nothing pushed or released without the user.

Recommended prompt for the fresh session on an existing ODF host:

```text
/df-goal Implement the plan in docs/plans/29-pi-adapter.md
```

Begin with the baseline matrix and Slice 0 only. Do not start product
implementation until the spike's exit criteria are met.

## Slice 0 receipt (2026-11-29, all seven seams proven)

Baseline matrix before the first probe edit: `npm run check` clean,
`npm run lint:md` 0 issues, `npm run typecheck` clean, `npm run test`
35 files / 705 passed, `npm run build` clean with `dist/` produced.

Host: Pi 1.7.0. `pi --list-models` exposes `kimi-coding/kimi-for-coding`
(plus `k3`, `k3.1-pro`, others).

Probe: `/tmp/opencode/odf-pi-spike/probe/probe.ts` (sanitized JSON-lines
observer: event name, tool name, argument KEYS only, cwd, session id,
outcome; sentinel-path block only). Never committed to the repo.
`sendMessage(..., { deliverAs: "nextTurn" })` confirmed present in the
installed `types.d.ts` as the designed init/update handoff path (to be
live-proven in slice 5).

Stop/continue: CONTINUE — all seven seams proven (2026-11-29, model
`kimi-coding/kimi-for-coding`, disposable agent/session dirs and project;
no user settings, sessions, credentials, or projects touched):

1. Extension loads from the compiled JS entry (`tsc`-emitted `probe.js`
   via `-e`) and from the documented dev path (`-e ./probe.ts`, jiti).
   Factory runs clean on bare startup; trivial tool (`odf_spike_echo`)
   and command (`/odf-spike-status`) register without error.
2. `before_agent_start` exposes `systemPromptOptions` with a mutable
   `sections` object (`customPrompt`, `forceSystemPrompt`,
   `selectedTools`, `hiddenTools`, `toolSnippets`, `toolGuidelines`,
   `promptGuidelines`, `appendSystemPrompt`, `sections`, `cwd`,
   `contextFiles`, `skills`). Live write-path proven: setting
   `sections["odf-spike"]` made the model begin its reply `PINEAPPLE`.
3. Real `tool_call` envelopes: `write` `{path, content}`, `edit`
   `{path, edits}`, `bash` `{command[, timeout]}`, `read` `{path}`.
   Denial honored: sentinel `ODF_PI_SPIKE_DENY.txt` write returned
   `block: true`, produced no `tool_result`, left no file, and the run
   continued to `done`.
4. Real `tool_result` envelopes carry `content` blocks,
   `structuredContent`, `details`, `isError`, `usage` (edit result had
   `details`; bash result had `structuredContent`); chained-patch
   preservation is documented host behavior the adapter will rely on.
5. `agent_before_settle` bounded continuation proven: first settle with
   `continue: true` + one `custom_message` entry drove exactly one more
   provider request, the second settle passed, then `agent_settled`
   (`aborted: false`). Abort: SIGINT to a mid-tool `pi -p` run kills the
   process with no settle handlers firing and no continuation — consistent
   with the skip-on-abort rule the adapter will enforce by outcome.
6. `/odf-spike-status` ran with no model turn at all (no
   `before_agent_start`, no settle): `ctx.ui.notify` is the UI-mode
   channel, `console.log` from the handler is the working print-mode
   text path. `sendMessage(..., { deliverAs: "nextTurn" })` confirmed in
   the installed `types.d.ts` as the init/update handoff path (to be
   live-proven in slice 5).
7. Package loading works in a disposable home: local package with a
   `pi.extensions` manifest installs via `pi install`, shows in
   `pi list`, and its factory loads on plain startup without `-e`.

Sanitized observations (event/tool/keys/cwd/session only) live in the
scratch dir `/tmp/opencode/odf-pi-spike/` (never committed). Product
implementation may begin at slice 1.
