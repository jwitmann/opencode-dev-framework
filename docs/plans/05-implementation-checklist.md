# Implementation Checklist

Use this as the source of truth during implementation. Check items off as they are completed.

## Phase 1 — Project scaffold

- [x] 1.1 Initialize `package.json`
  - name: `opencode-dev-framework`
  - version: `0.0.1`
  - license: `MIT`
  - main: `dist/index.js`
  - types: `dist/index.d.ts`
  - files: `["dist", "commands", "rules"]`
  - scripts: `build`, `typecheck`, `test`, `lint`, `lint:fix`, `format:check`, `format:fix`, `lint:md`
- [x] 1.2 Add `.gitignore` (node_modules, dist, .DS_Store, *.log)
- [x] 1.3 Add `tsconfig.json` (target ES2022, strict, outDir dist, declaration true)
- [x] 1.4 Add `LICENSE` (MIT)
- [x] 1.5 Install dev dependencies
  - `typescript`
  - `@opencode-ai/plugin`
  - `yaml`
  - `zod`
  - `minimatch` or `picomatch`
  - `vitest` (test runner)
  - `@biomejs/biome` (formatter + linter)
  - `markdownlint-cli2` (Markdown linter)
- [x] 1.6 Add `biome.json` config
  - Enable formatter and linter.
  - Include `src/**/*.ts`, `tests/**/*.ts`.
  - Set indent and line width conventions.
- [x] 1.7 Add Markdown lint config (`.markdownlint.json` or `.markdownlint-cli2.jsonc`)
  - Disable rules that conflict with Prettier/Biome if needed.
- [x] 1.8 Create directory structure
  - `src/`
  - `bin/`
  - `rules/`
  - `templates/`
  - `tests/`
  - `examples/go-service/`
- [x] 1.9 Add GitHub Actions workflow `.github/workflows/ci.yml`
  - Use Node.js v22 (not Bun) because Bun is not available in this environment.
  - run lint
  - run lint:md
  - run tests
  - run build
  - publish to npm on tags starting with `v`
- [x] 1.10 Initial commit

## Phase 2 — Core config

- [x] 2.1 Define shared types in `src/types.ts`
  - `Profile`
  - `Config`
  - `ResolvedConfig`
  - `CommandMap`
  - `GateConfig`
- [x] 2.2 Implement `src/config.ts`
  - Find config file using precedence list.
  - Parse YAML or JSON.
  - Validate with Zod.
  - Implement `.dev-framework.yml` flat-key parser as fallback.
  - Resolve profile defaults.
  - Cache config per session.
- [x] 2.3 Unit tests for config loader
  - native YAML loads correctly
  - fallback `.dev-framework.yml` loads correctly
  - profile defaults applied
  - invalid config throws readable error
- [x] 2.4 Implement config-to-opencode generator in `src/config-to-opencode.ts`
  - Translate `protect` globs into OpenCode `permission` object.
  - Translate `commands.format` into OpenCode `formatter` object.
  - Return fragments as plain objects.
- [x] 2.5 Unit tests for generator
  - permission rules generated for protected paths
  - formatter rules generated per extension
  - `.dev-framework.yml` protect string split into array

## Phase 3 — Guardrails

- [x] 3.1 Implement `src/protect.ts`
  - Match tool name and args against protected paths.
  - Support `edit`, `write`, `patch`, `bash` tools.
  - Match globs with `minimatch`/`picomatch`.
  - Return `"allow" | "warn" | "deny"`.
- [x] 3.2 Implement `tool.execute.before` hook in `src/index.ts`
  - Use `protect.ts`.
  - `advisory` profile: log warning, allow.
  - `standard`/`strict`: throw clear error.
  - `off`: no-op.
- [x] 3.3 Unit tests for guardrails
  - edit to protected file denied in strict
  - edit to protected file warned in advisory
  - edit to allowed file passes
  - `git push` bash command denied

## Phase 4 — Edit-time lint

- [x] 4.1 Implement `src/lint.ts`
  - Resolve linter command for file extension.
  - Substitute `{file}`.
  - Run command via host adapter with timeout.
  - Return stdout, stderr, exit code.
- [x] 4.2 Implement `file.edited` hook in `src/index.ts`
  - Skip if `on_edit.lint` is false.
  - Skip if file matches `exclude`.
  - Run linter and log result.
  - In `strict`, throw on lint failure (configurable).
- [x] 4.3 Unit tests for lint
  - linter runs for changed `.go` file
  - no lint for excluded file
  - timeout respected
  - output captured

## Phase 5 — Completion gate

- [x] 5.1 Implement changed-file tracking
  - Track files edited during the session.
  - Provide `getChangedFiles()` and `clearChangedFiles()`.
- [x] 5.2 Implement `src/gate.ts`
  - Run typecheck, test, and lint-changed commands.
  - Handle `scope: changed` by substituting `{files}`.
  - Apply `timeout`.
  - Aggregate results.
- [x] 5.3 Implement `session.idle` hook in `src/index.ts`
  - Skip if `gate.skip_unchanged` and no changes.
  - Call gate.
  - On failure, emit loud structured log.
- [x] 5.4 Add `/df-verify` command
  - Original plan: create `commands/df-verify.md`. Later superseded by
    plugin-registered slash commands (Phase 17).
- [x] 5.5 Unit tests for gate
  - passes when all green
  - reports failure when test fails
  - skips when unchanged
  - scopes to changed files

## Phase 6 — Constitution injection

- [x] 6.1 Implement `src/rules.ts`
  - Discover rules files from config or defaults.
  - Read Markdown files.
  - Concatenate into a single context block.
- [x] 6.2 Implement `session.created` hook
  - If profile is not `off`, inject rules into session instructions.
  - The exact injection API must be validated against `@opencode-ai/plugin`.
  - Implemented via `experimental.chat.system.transform` (no `session.created`
    hook exists in the plugin API; see `docs/plans/08-notes.md`).
- [x] 6.3 Add default `rules/constitution.md`
  - Quality bar summary.
  - Test discipline.
  - Parking-lot discipline.
- [x] 6.4 Unit tests for rules loading
  - discovers default files
  - respects explicit `rules` list
  - returns empty when profile off

## Phase 7 — Host adapter

- [x] 7.1 Implement `src/host.ts`
  - Define `HostContext` interface.
  - Implement `OpenCodeHost` adapter mapping `ctx` to `HostContext`.
  - Implemented as injectable seams instead of a HostContext class:
    `RunCommand` (command execution) and `LogFn` (logging); `ctx.directory`
    is used directly. See `docs/plans/08-notes.md`.
- [x] 7.2 Unit tests with stub host
  - Use a fake `HostContext` for all non-integration tests.
  - All lint/gate/entry tests inject stub runners and loggers.

## Phase 8 — Integration and entry point

- [x] 8.1 Implement `src/index.ts`
  - Export single default plugin function.
  - Wire all hooks based on resolved profile.
- [x] 8.2 Ensure `off` profile registers no hooks.
- [x] 8.3 Build passes without type errors.

## Phase 9 — Documentation and examples

- [x] 9.0 Create `AGENTS.md`
  - Project purpose and conventions.
  - Build/test commands.
  - Important rules for agents working on this codebase.
- [x] 9.1 Write `README.md`
  - What it does.
  - Install instructions.
  - Config reference (link to `docs/plans/03-config-spec.md`).
  - Limitations (advisory gate).
  - Disclaimer.
- [x] 9.2 Create `examples/go-service/.opencode-dev-framework.yml`
  - Go build/test/lint commands.
  - Protected paths.
  - Gate config.
- [x] 9.3 Create `examples/go-service/README.md`
  - How to use the example.
- [x] 9.4 Update top-level `README.md` to be useful, not empty.

## Phase 10 — CI and publish

- [x] 10.1 Verify CI passes on every checklist item.
  - `.github/workflows/ci.yml` (Node 22) runs format, lint, lint:md,
    typecheck, test, and build; all pass locally. `npm pack --dry-run`
    confirms the published tarball contains `dist/`, `bin/`, `rules/`,
    `templates/`, `README.md`, and `LICENSE`.
- [x] 10.2 Add npm publish workflow secrets instructions to docs.
  - Covered by `docs/plans/07-publishing.md` (OIDC trusted publishing, no
    token secret).
- [x] 10.3 Bump version to `0.1.0`.
- [x] 10.4 Tag releases (done by user: `v0.1.0`…`v0.1.7`).
- [x] 10.5 Push to GitHub. (done by user)
- [x] 10.6 npm publish succeeds (initially manual; CI publish works since 0.1.5).
- [x] 10.7 Smoke test in a real OpenCode session — done in `~/finnomena` /
  `~/animeRSS`; surfaced and fixed the closure-capture crash (see 08-notes.md).

## Phase 11 — Dev-framework parity (v0.1.7)

- [x] 11.1 Split bundled constitution into numbered rule files
  (`rules/00-activation.md` … `40-delegation.md`), loaded sorted.
- [x] 11.2 `constitution` config key overrides bundled rules; `rules` replaces
  them by default or appends when given `mode: append`.
- [x] 11.3 Project templates in `templates/` (default config, `/df-verify` +
  `/df-profile` commands, agents: test-grounder / pattern-guardian /
  style-enforcer / code-reviewer, skills: peer-review / code-review /
  ground-in-tests / match-patterns).
- [x] 11.4 `bin/df` CLI: `init` (interactive; `--skip-existing` /
  `--overwrite-existing`), `status`, `version`.
- [x] 11.5 Custom tools: `dev_framework_init`, `dev_framework_set_profile`
  (immediate in-session effect via hook-state registry in `src/registry.ts`).
- [x] 11.6 `session.stopping` gate hook (PR #44712) with
  `gate.max_blocks` synthetic keep-alive turns + `session.idle` fallback.
  **Correction (v0.2.3):** PR #44712 was never merged into core (still open;
  the earlier PR #41811 was closed unmerged), and the V2 rewrite (0.2.x)
  dropped the adapter. Post-flight enforcement is the `session.idle`
  re-prompt fallback; the plugin now registers `session.stopping`
  defensively and upgrades to a hard stop automatically on builds that
  dispatch it. See Phase 19 and `08-notes.md`.
- [x] 11.11 `session.stopping` adapter (PR #44712): shared
  `runStoppingGate` runner behind `session.stopping`
  (`{ stop: boolean; message?: string }`) contract, with tests and
  docs updated.
- [x] 11.7 Session-to-directory mapping via `experimental.chat.system.transform`.
- [x] 11.8 Tests for installer, tools, stopping hook (117/117 passing).
- [x] 11.9 README + plan docs updated.
- [x] 11.10 Bump version to `0.1.7`, tag `v0.1.7`.

## Phase 12 — Post-review fixes (v0.1.9)

- [x] 12.1 Load and append `config.rules` files in `loadConstitution`.
- [x] 12.2 Use session-directory mapping in `tool.execute.before` and
  `session.idle` hooks (instead of `activeDirectory` fallback).
- [x] 12.3 Reject conflicting `--skip-existing` / `--overwrite-existing` flags
  in `bin/df`.
- [x] 12.4 Correct README / architecture docs: plugin does not automatically
  inject formatter/permission fragments into OpenCode config.
- [x] 12.5 Bump version to `0.1.9`, tag `v0.1.9`.

## Phase 13 — `config.rules` explicit replace/append (v0.1.10)

- [x] 13.1 Change `rules` from implicit append to explicit replace/append:
  array form = replace; object form = `{ mode: "replace" | "append"; files: string[] }`.
- [x] 13.2 Update `src/types.ts`, `src/config.ts` schema/flat mapping/resolve,
  `src/rules.ts` loader, and tests.
- [x] 13.3 Update `03-config-spec.md`, `08-notes.md`, and this checklist.
- [x] 13.4 Bump version to `0.1.10` and tag.

## Phase 14 — Constitution/rules redesign (v0.1.11)

- [x] 14.1 Remove `constitution` config key from types/schema/loader.
- [x] 14.2 Auto-discover project `.opencode/opencode-dev-framework/rules/*.md`
  as a local override.
- [x] 14.3 Keep explicit `rules` config (`replace`/`append`).
- [x] 14.4 Implement `style_guide` injection.
- [x] 14.5 Add local rules directory to `templates/`.
- [x] 14.6 Update tests for local override and style guide.
- [x] 14.7 Update README, `03-config-spec.md`, `08-notes.md`, and this
  checklist.
- [x] 14.8 Bump version to `0.1.11`, tag.

## Phase 15 — Further parity additions (v0.1.12)

- [x] 15.1 Implement `df init` command auto-detection.
- [x] 15.2 Implement `df profile <profile>` CLI profile switching.
- [x] 15.3 Implement style-guide auto-discovery (`STYLE.md`,
  `docs/STYLE.md`, `CONTRIBUTING.md`, `docs/CONTRIBUTING.md`).
- [x] 15.4 Implement `precommit: auto` integration for per-file linting.
- [x] 15.5 Update `dev_framework_init` tool to write detected config.
- [x] 15.6 Update tests, README, `03-config-spec.md`, `08-notes.md`, and this
  checklist.
- [x] 15.7 Bump version to `0.1.12`, tag.

## Phase 16 — Status slash command + `dev_framework_status` tool (v0.1.14)

- [x] 16.1 Add `dev_framework_status` custom tool in `src/tools.ts`.
- [x] 16.2 Add `templates/.opencode/commands/df-status.md` slash command.
- [x] 16.3 Update README and plan docs (architecture, hook mapping, notes).
- [x] 16.4 Add tests for `dev_framework_status`.
- [x] 16.5 Bump version to `0.1.14` and tag.

## Phase 17 — Migrate slash commands to plugin-registered handlers (v0.1.15)

- [x] 17.1 Add `config` hook to register `/df-status`, `/df-profile`, and
  `/df-verify` slash commands in OpenCode's effective config.
- [x] 17.2 Add `command.execute.before` hook to handle those commands directly:
  read live in-memory state for `/df-status`, update config/state for
  `/df-profile`, run `runGate` for `/df-verify`.
- [x] 17.3 Extract `renderStatus` into `src/format-status.ts` and share it
  between the slash-command handler and `dev_framework_status` tool.
- [x] 17.4 Remove `templates/.opencode/commands/*.md` command templates.
- [x] 17.5 Update README, AGENTS.md, architecture, hook mapping, installer tests.
- [x] 17.6 Add tests for `config` and `command.execute.before` hooks.
- [x] 17.7 Bump version to `0.1.15` and tag.

## Phase 18 — Dead-code cleanup and hardening (v0.1.16)

- [x] 18.1 Fix `bin/df profile` `positional` reference-order bug.
- [x] 18.2 Remove dead `src/config-to-opencode.ts` generator code; move shared
  command parsing helpers to `src/command-utils.ts`.
- [x] 18.3 Consolidate `DEFAULT_PROTECT` constant (config.ts source of truth).
- [x] 18.4 Scrub stale `commands/` directory references from docs, README,
  checklists, and architecture snippets.
- [x] 18.5 Fix silent guardrail/gate no-ops: add `baseDirectory` fallback and
  `getStateForSession`; fail closed when hook state is missing.
- [x] 18.6 Harden `injectConstitution` to append to the last system entry and
  keep the prompt compact.
- [x] 18.7 Capture host permissions in the `config` hook and respect host-level
  denies in guardrail checks.
- [x] 18.8 Add `/df-help` slash command and unknown `/df-*` command response.
- [x] 18.9 Validate config on load; show TUI toast on parse error; add optional
  `OPENCODE_DEV_FRAMEWORK_LOG_FILE` debug logging.
- [x] 18.10 Post slash-command responses as chat messages via `src/messenger.ts`
  so they are visible in the UI.
- [x] 18.11 Abandoned the chat-message approach after discovering DCP uses a separate
  TUI plugin module (`tui.tsx`) that opens a modal, never inserting text into the
  conversation. The chat-message side channel always leaked into the model context.
- [x] 18.12 Implement `/df-status` and `/df-help` as a TUI plugin module
  (`opencode-dev-framework/tui`) that registers slash commands and opens a
  `DialogAlert` modal. `/df-profile` and `/df-verify` remain server-side.
- [x] 18.13 Run full validation suite and have the user test `/df-status` locally
  before tagging v0.1.22.

## Phase 19 — Pre/post-flight enforcement harness (v0.2.3)

Motivation: peer review never happened automatically and the gate could
silently skip (event-shape mismatch → empty tracker → `skip_unchanged`).
Ground truth established against the v2.0.12 source: `SessionHooks` has no
`stopping` veto (PR #44712 open, PR #41811 closed unmerged), so post-flight
hard stops require core support that does not yet exist; pre-flight can be a
true hard gate via `tool.execute.before`.

- [x] 19.1 `src/harness.ts`: artifact inspection (review + pre-flight),
  `git status --porcelain` changed-file fallback (`parseGitStatusPorcelain`,
  `gitChangedFiles`, `mergeChangedFiles`), `preflightBlockReason` edit-gate
  decision, and `evaluateCompletion` — one shared verdict runner (gate +
  review requirement + block counting + loud stand-down) consumed by both the
  `session.stopping` and `session.idle` call sites.
- [x] 19.2 Config: `preflight:` task list (native YAML list or multi-line
  string; flat key `preflight` for `.dev-framework.yml`), `gate.require_review`
  (flat `gate_require_review`), defaulting on for every profile except `off`.
- [x] 19.3 `src/index.ts`: register `session.stopping` defensively (capability
  probe; `stopHookSupported` flips on first dispatch and shows in
  `/df-status`); pre-flight deny/warn in `tool.execute.before` (artifact path
  itself always writable); idle handler uses the shared verdict runner;
  gate pass/skip/stand-down verdicts logged at info level.
- [x] 19.4 `src/format-status.ts` + `src/registry.ts`: status shows
  `require_review`, pre-flight tasks, and hard-stop mode.
- [x] 19.5 Tests: `tests/harness.test.ts` (artifact states, porcelain parsing,
  pre-flight gate decisions, verdict runner incl. stand-down and advisory),
  config tests for the new keys. 166 tests pass.
- [x] 19.6 Docs: README (completion gate + pre-flight bullets, profiles table,
  config example, limitations), `08-notes.md`, corrected the false 11.6/11.11
  `session.stopping` claims, AGENTS.md enforcement caveat updated.
- [x] 19.7 Bump version and tag — SUPERSEDED: releases go through
  `scripts/release.sh` + user push (v1.0.0, v1.1.0, v1.2.0 all so).

## Phase 20 — Teardown disposal + fail-open guard (issue #1, v0.2.3)

Root cause: `setup()` discarded the `Registration` handles returned by
`ctx.session.hook` / `ctx.tool.hook` / `ctx.tool.transform`, and teardown
nulled the module-level `activeState` while the `execute.before` closure
stayed registered — every subsequent tool call threw permanently
(`session_move` / plugin reload repro).

- [x] 20.1 `src/index.ts`: track every hook/transform `Registration` and
  `dispose()` them in the setup cleanup; only clear `activeState` when it is
  still this setup's state (reload-race safe).
- [x] 20.2 `src/index.ts`: `execute.before` is fail-open when state is absent
  (warn + allow) instead of throwing, so a stale hook can never brick the
  session; matches the other hooks which already no-op on missing state.
- [x] 20.3 `tests/teardown.test.ts`: teardown disposes registrations,
  stale guard allows tool calls, fresh setup after teardown guards again.
- [x] 20.4 Bump version and tag — SUPERSEDED: releases go through
  `scripts/release.sh` + user push (v1.0.0, v1.1.0, v1.2.0 all so).

## Phase 21 — Upgrade probe 2.0.11 → 2.0.26 (no behavior change)

- [x] 21.1 Branch `chore/plugin-2.0.26`, bump `@opencode/plugin`, record
  pulled `@opencode/client` / `@opencode/schema` / `effect` versions.
- [x] 21.2 `npm run typecheck` + `build` + `test`: capture breakage report.
- [x] 21.3 Diff SDK types (`session` / `permission` / `command` / `tool` /
  `storage` / `agent`, TUI `slot`/`keymap`/`dialog`); record new
  `SessionHooks` key list (does `request` replace `context`?).
- [x] 21.4 Append breakage report to `08-notes.md`; decision: upgrade or pin.
- [x] 21.5 Peer-review skill gate (see Peer-review gate below); then commit.

## Phase 22 — Type hardening + `title` hook + comment cleanup

- [x] 22.1 Type all hooks (`SessionHooks`, `ToolHooks`, `ToolEditor`); keep
  `as any` ONLY on the isolated defensive `stopping` probe with PR #44712
  comment. All other hooks fully typed.
- [x] 22.2 Add `title` hook to the constitution loop
  (`generate`/`compaction`/`title`), guard missing `system`.
- [x] 22.3 Fix `src/index.ts` header comment: drop the unimplemented
  `ctx.command.transform` claim, list the real hooks.
- [x] 22.4 Tests: `title` injection + idempotency + `off` skip; update
  `smoke`/`teardown` registration counts; `grep "as any" src/` = 1 hit.
- [x] 22.5 Peer-review skill gate; then commit.

## Phase 23 — Persist `blockCounts` + flags in `ctx.storage`

- [x] 23.1 New `src/block-store.ts` (`get`/`increment`/`clear`,
  `getStopSupported`/`setStopSupported`) over `ctx.storage` with in-memory
  fallback; keys `df:blocks:<sessionID>`, `df:stopSupported`.
- [x] 23.2 Wire into `setup()` / `evaluateCompletion` / `session.deleted`;
  load `stopHookSupported` from storage on setup.
- [x] 23.3 Tests: `tests/block-store.test.ts` (sequence, clear, fallback,
  stopSupported round-trip, persistence across two store instances).
- [x] 23.4 Peer-review skill gate (focus: key namespacing, JSON safety,
  fallback can't mask failures, no secrets in storage); then commit.

## Phase 24 — Per-edit lint via `tool.hook("execute.after")`

- [x] 24.1 Register typed `execute.after`: edit tools + `completed` status
  only → `tracker.add` + existing `lintFile` flow; `error` status tracks
  without linting; `off`/stale guards as today.
- [x] 24.2 Keep `filesystem.changed` handler for one release as fallback
  (tracker must be add-idempotent); log already-tracked hits at `debug`.
- [x] 24.3 Tests: `tests/lint-after.test.ts` (edit→lint, read→skip,
  error→track-only, off/stale no-op); update smoke/teardown counts.
- [x] 24.4 Real-session check: one lint log per edit (not zero, not two);
  then schedule filesystem-branch deletion.
  Verified 2026-10-09 on OpenCode v2.0.26 (standalone server, animeRSS):
  one `lint-ran` marker + one `lint passed` info log per edit, no
  already-tracked fallback line. Filesystem branch kept until Phase 27
  cleanup; see 08-notes.
- [x] 24.5 Peer-review skill gate (focus: no missed/double lint); commit.

## Phase 25 — `permission.hook("evaluate")` native layer

- [x] 25.1 Spike (30 min, real session): log `PermissionEvaluation`
  `{action, resources, effect}` for edit/write/bash; record real shapes —
  do NOT guess from docs. Done 2026-10-09 on v2.0.26 (standalone,
  animeRSS); shapes + firing-coverage finding in 08-notes.
- [x] 25.2 `src/protect.ts`: `toPermissionEffect()` mapper reusing glob +
  bash matchers; return `null` when unsure (engine default wins).
  Implemented as `toPermissionGuard()` adapting (action, resources) into
  the existing `checkToolCall` verdicts; deny/warn or abstain, never allow.
- [x] 25.3 Register `permission.hook("evaluate")` (preflight + guardrails);
  KEEP `execute.before` as backstop this release; log both at `debug`.
  Spike proved evaluate does NOT fire for block-worthy calls, so the
  backstop is load-bearing, not just caution — see 08-notes.
- [x] 25.4 Tests: `tests/permission-evaluate.test.ts` (deny + message,
  advisory behavior, allowed→untouched, off no-op).
- [x] 25.5 Peer-review skill gate (focus: mapper can never weaken
  enforcement); commit.
  Skill tool uninstallable in this env → skill-sanctioned inline
  3-specialist pass. First pass (main commit): no Blocking; fixed 2
  Should-fix (detached doc comment after edit repair → mapper moved to end
  of protect.ts; already-denied events now abstain so host/engine message
  wins + test). User flagged the follow-up fix as under-reviewed → full
  gate re-run over the whole Phase 25 diff: 1 more Should-fix (preflight
  advisory double-warn — same wart class, now debug like the guardrail warn
  path) + 2 Notes (shared preflight block shape accepted — different deny
  mechanisms; per-call debug line consistent with existing lint-debug
  behavior). Re-validated green after each fix.

## Phase 26 — `command.transform` + `session.interrupt` verdicts (ship or drop)

- [x] 26.1 Spike `command.transform` (server-side `df-verify`): does it
  route without a model-turn leak? Primitive DROPPED, but SPIRIT reshaped
  into a SHIPPED tool: `dev_framework_verify` (server-side
  `ctx.tool.transform`, gate summary as tool content → delivered into the
  conversation). Live-verified on the approved model; details below.
- [x] 26.2 Spike `session.interrupt` on gate-blocked running sessions;
  DROP (mechanism proven, no safe call site in this architecture) +
  documented. Evidence below.
- [x] 26.3 `08-notes.md` "Phase 26 verdict" with evidence either way.
- [x] 26.4 Peer-review skill gate on whatever ships; commit.
  Skill tool uninstallable → inline 3-specialist pass over the
  `dev_framework_verify` tool + tests: no Blocking, no Should-fix.

## Phase 27 — Docs, checklist, release prep

- [x] 27.1 `08-notes.md` phase sections; README min-version
  ("requires OpenCode 2.x, tested on 2.0.26"), enforcement table,
  `cli.json` note if applicable; examples config check.
  Done: 4 stale README claims fixed, enforcement table + verify tool +
  debugging note added, example loads clean, Phase 27 notes written.
- [x] 27.2 Full validation
  (`format:check` → `lint` → `lint:md` → `typecheck` → `test` → `build`).
- [x] 27.3 Peer-review skill gate (focus: docs accuracy); version bump + tag
  (user action, never push).
  Skill tool uninstallable → inline 3-specialist pass done BEFORE writing
  this line: every factual claim cross-checked (all 4 commands in
  `tui.tsx` keymap layer; `runPerEditLint` never throws; df-profile arg
  wired; zero `cli.json` refs in code; example loads). No Blocking, no
  Should-fix. Version NOT bumped by hand — `npm run release:minor` owns it;
  push + publish via CI are user actions.
  RELEASED 2026-10-09: user ran `npm run release:minor` (after a
  `style: apply biome formatting` fixup, `ac58c67`), then pushed:
  commit `7f84b81` "Release v0.3.0", tag `v0.3.0`, `package.json` at 0.3.0.

## Phase 29 — `experimental.stopping` dogfood (§13.6, plan 10)

Dogfood the fork's V2 pre-terminal hook (upstream PR
<https://github.com/anomalyco/opencode/pull/54487>; branch
`feat/experimental-session-stopping`, commit `d6389406a0`; contract
`01-design.md` §4): register `experimental.stopping` ALONGSIDE the legacy
`stopping` probe — same dist works on mainline builds.

- [x] 29.1 `src/index.ts`: V2 probe (§1c) reusing `runCompletion` /
  `actOnVerdict`; fail → `decision = { shouldContinue: true, text }`,
  pass/stand-down → abstain; no provider scoping; per-vote info log with
  `continuations`/`step` for upstream receipts.
- [x] 29.2 `src/block-store.ts` + `src/index.ts` + `src/registry.ts`:
  `StopHookKind` (`stopping` | `experimental.stopping`), monotonic
  upgrade, legacy `true` reads as the old level; `getStopKind` hydrated
  on setup.
- [x] 29.3 `src/format-status.ts`: four enforcement levels —
  none (config-only) → idle-fallback → legacy probe → new hook.
- [x] 29.4 Tests: `tests/experimental-stopping.test.ts` (co-registration,
  fail→grant, pass→abstain, pre-increment observed + local max_blocks
  stand-down, legacy mapping, monotonicity, status levels, store
  round-trip); smoke/title registration lists extended.
- [x] 29.5 Live validation on the fork (standalone fork server in
  `~/animeRSS`, break typecheck via untracked `dogfood-stopping/` scratch
  file): block→continue, pass→exit, 2-grant cap silence + receipts —
  done 2026-10-11, model `kimi-code-plan-global/kimi-for-coding`, full
  receipts in `docs/plans/08-notes.md` ("§13.6 dogfood receipts").
  Fork auth prerequisite: `OPENCODE_DISABLE_CHANNEL_DB=1` so the fork
  uses the shared `opencode.db` (its `channel=local` otherwise isolates
  it on an empty `opencode-local.db` with no provider connections).
- [x] 29.6 Peer-review skill gate (3 specialists, no Blocking; 1 real
  Should-fix fixed + tested, rest fixed-or-justified in `08-notes.md`);
  committed on a framework-repo branch (`feat/experimental-stopping-dogfood`).

## Phase 41 — Depth tripwire (plan 24, DONE 2026-11-14)

- [x] 41.1 `resolveSessionDepth` in `src/registry.ts` (best-effort
  `parentID`-hop count, 0 = top-level, null = unknown; visited-set
  cycle guard, never throws, stateless) + `depth` on all four
  child-gated log lines in `src/index.ts`, computed only inside
  child-positive branches so top-level paths pay zero extra lookups.
  Telemetry only — no gate, guardrail, or caching behavior changed.
- [x] 41.2 Tests: `resolveSessionDepth` unit (0, hop counts, null cases,
  cycle termination) + idle-skip integration (`"depth":2` logged, no
  continuation); updated the artifact-denial lookup-count assertion
  (2 → 4: boolean + 2 depth hops + top-level boolean) with the cost
  named. Full suite green (31 files / 488 tests).
- [x] 41.3 Docs: plan 24 records the tripwire as built, defers the rest
  until `experimental.subagent_depth` is raised above 1, refuses the
  depth cap as core's duty, and pins core claims to the verified
  revision. Rest of plan 24 stays unbuilt by design.

## Phase 40 — Child sessions never touch the parent review artifact (plan 23 phase 1, DONE 2026-11-14)

- [x] 40.1 Production logs proved the gate fired inside reviewer subagent
  sessions (blocks 1–2/3) and ordered them to write `review.md`, which the
  code-reviewer obeyed over its investigation-only role (edits +
  commit `85808cb`, content-correct, procedurally wrong). Fix is the
  castrated phase 1: gate skips `parentID != null` on both levers (debug
  log, no verdict/prompt/stamp); `execute.before` + `permission.evaluate`
  deny child writes to the artifact (warn-in-advisory); artifact targeting
  only, so ordinary edits pay zero lookups; lookup failures degrade to
  today's behavior. Single file, shared tracker, no other changes.
- [x] 40.2 `resolveIsChildSession` (cached, fail-closed) in `src/registry.ts`,
  `isReviewArtifact` in `src/harness.ts`, four wiring sites in
  `src/index.ts`; 12 new handler-level + unit tests; full suite green;
  peer-review pass before done; dogfood post-restart (both reviewer roles
  ran clean: skip in log, no blocks, tree clean); commit locally, never push.
- [x] 40.3 Reviewer findings applied (same session): shell-redirect scan
  (`extractRedirectTargets` in `src/protect.ts`, both layers),
  cache-only-on-success + `clearSessionDirectory` eviction,
  `normalize`d artifact identity, shared `childArtifactDenial()`,
  receiver-preserving lookup, every-resource edit check; pre-flight and
  constitution-text scope recorded in plan 23, not built.
- [x] 40.4 Second-round findings closed: win32 `normalize`-both-sides fix
  (code-reviewer round 2, platform-read verified); advisory warn-path
  tests added per layer (test-grounder gap); style-enforcer clean on the
  full delta; pattern-guardian round 2 clean.
- [x] 40.5 Third-round findings closed (code-reviewer post-restart re-run):
  wrapper-prefixed `tee`, `>|` noclobber, argv writers (`cp`/`mv`/
  `install`/`sed -i`) all folded into the scan with tests; child check
  moved above the guardrail verdict in `permission.evaluate`. Final
  artifact rewritten, full matrix green (483), commit locally, never push.

## Phase 39 — Template state in `/df-runtime` (plan 22, DONE 2026-11-14)

- [x] 39.1 Plan-21 silent no-ops leave no transcript trace, so the visible
  counterpart goes where turns cost nothing: snapshot gains optional
  `templates: TemplateState` (counts only), `summarizeDrift` in
  `src/update.ts`, one `stampRuntimeStatus` helper in `src/index.ts`
  (setup + every continuation dispatch, best-effort), renderer line for
  the three states + unknown-for-old-snapshots. TUI untouched (renders
  the snapshot verbatim). No toast exists server-side — recorded in
  plan 21, not revisited.
- [x] 39.2 Tests (snapshot round-trip/tolerance, renderer states,
  summarize three states); full suite green; peer-review pass before
  done; commit locally, never push.

## Phase 38 — Silent no-ops for `/df-update` + `/df-init` (plan 21, DONE 2026-11-14)

- [x] 38.1 `~/finnomena`: `/df-update` on a current tree cost a full agent
  turn for "Nothing to do". Root cause is structural: server `execute`
  returns `Promise<void>` (SDK + core protocol both), so prompt-or-nothing
  is the only lever — and both commands always prompted. Fix: pure
  predicates (`needsAgentHandoff` in `src/update.ts`, `initNeedsHandoff`
  in `src/init.ts`); `runUpdateCommand` / `runInitCommand` return whether
  they delivered; the `execute` sites log the skip. Drift / fresh /
  warnings / empty-update still prompt; clean no-ops return silent.
- [x] 38.2 Feedback channel verified before claiming: no server-side toast
  exists (`ctx.ui.toast` is TUI-process-only; `HookState.showToast` is a
  dead field). "Quiet" = nothing in the transcript beyond the invocation
  line, log line only. Recorded in plan 21.
- [x] 38.3 Tests pin both directions per command (deliver on drift/fresh/
  warnings/empty, silent on current/clean re-run, return values, stale +
  delivery-failure paths unchanged). Full suite green; peer-review pass
  before done; commit locally, never push.

## Phase 37 — Specialist file-write prohibition (plan 19 follow-up, DONE 2026-11-13)

- [x] 37.1 AnimeRSS session (2026-11-13) showed a style-enforcer subagent
  gathering evidence AND writing `review.md` despite the Phase 35
  orchestrator-scoping note — the note forbade consolidate/fix/re-run
  but never said "never write files", while session duties inject
  "write review.md" into every session including subagents. Fix: one
  explicit line in `templates/.opencode/skills/peer-review/SKILL.md`
  (only the orchestrator writes the artifact; a specialist's report
  text is its entire output, overriding the session duty). `08-notes.md`
  records the full episode (duties-injection root cause).
- [x] 37.2 Validation green; commit locally, never push. Deployments pick
  it up via `/df-update` (drift) or pristine `cp` + `diff` verify.

## Phase 36 — Startup drift mention (plan 20, DONE 2026-11-13)

- [x] 36.1 Restores the cut half of the original ask (check + mention at
  session startup; plan 19 shipped only the command). Check at first
  `context`-hook sighting per session — plugin `setup()` has no session
  to mention into. Pure `driftMentionLine` in `src/update.ts` (null
  unless installed-but-drifted; empty trees stay silent, no `/df-init`
  nag invented). Seen-set in `src/registry.ts` (in-memory, so opencode
  restart/reload re-arms; forgotten on `session.deleted` + reset).
  Best-effort: never throws into prompt assembly, never writes.
- [x] 36.2 Tests: `driftMentionLine` unit (counts, null-when-current,
  null-when-empty) + handler-level `tests/startup-mention.test.ts`
  (mention once on drift, per-session repeat, silent when current or
  empty; unique session IDs + `resetRegistry` per convention).
- [x] 36.3 Docs: plan 20, one `commands.md` line, this checklist entry.
  Peer-review pass before done; commit locally, never push.

## Phase 35 — Template updates `/df-update` (plan 19, DONE 2026-11-12)

- [x] 35.1 `src/update.ts`: `checkTemplateUpdates` (classify via
  `statusTemplates` — reuse, no new comparison), `composeUpdatePrompt`
  (empty-tree redirect to `/df-init`, current status, drift + approval
  rules with the yml exclusion), `runUpdateCommand` (liveness guard,
  delivery passthrough, recoverable delivery-failure error — same shape
  as `runInitCommand`, minus the config reload templates don't need).
- [x] 35.2 Server-side `/df-update` registration beside `/df-init`
  (defensive try/catch + race guard); help line in `renderHelp`;
  `docs/user/commands.md` entry. README commands table row added at
  release time (deviation from the plan's "README untouched" — a new
  command needs discoverability).
- [x] 35.3 Tests `tests/update.test.ts` (classification current/refresh/
  add/empty, prompt approval rules + yml exclusion, command core);
  animeRSS-incident reuse fix (`61b9772`: orchestrator scoping + reuse
  rules in the peer-review skill, fail-before proven by stash);
  peer-review pass before done; full suite green; commit locally,
  never push.

## Phase 34 — Review freshness (plan 18, DONE 2026-11-12)

- [x] 34.1 `src/review.ts`: `stale` ReviewState + `findUncoveredFiles`
  (boundary-guarded, case-sensitive, no config knobs) + plugin
  bookkeeping exclusions (review artifact, runtime snapshot).
- [x] 34.2 `src/harness.ts`: freshness in `readReviewState`,
  `coverableChangedFiles`, stale summary branch; freshness clauses in
  `configuration.md` and `hardening.md`.
- [x] 34.3 Tests (16 in `tests/review.test.ts`, 425 total at the time);
  peer-review pass before done; commit locally, never push.

## Phase 33 — Local-only improvements (plan 17, DONE 2026-11-12)

- [x] 33.1 Session duty roster (`src/roster.ts`, `renderDutyRoster` on the
  `context` hook); config-weakening detection (`src/weakening.ts`,
  `"weakened"` verdict); review substance floors (`src/review.ts`,
  200 chars / 30 words, template rejection). §4 dropped, §5 sanitization
  dropped / audit declined, §6 declined — revisit triggers in plan 17.
- [x] 33.2 Log default + rotation (`resolveDefaultLogFile`, 5MB + 1 backup)
  with troubleshooting docs; user docs for roster/weakening/substance.
- [x] 33.3 Tests (`tests/roster.test.ts` / `tests/weakening.test.ts` /
  `tests/review.test.ts`); peer-review pass before done; commit locally,
  never push.

## Phase 32 — Agent-led init wizard (plan 16, DONE 2026-11-02)

- [x] 32.1 `buildWizardBrief` / `formatWizardBrief` / `listMakefileTargets`
  in `src/installer.ts` (detection + trial + target names + shared
  enforceability verdict + questions capped at 3, wrappers first).
- [x] 32.2 `df init --wizard` + `dev_framework_init` `wizard: true`
  (brief appended to tool result for the in-session agent; single trial
  run, no double-run).
- [x] 32.3 Skill `Wizard brief` consumer section + interaction budget
  (resolve all resolvable, ≤3 user-only questions, review diff at end).
- [x] 32.4 `configuration.md` three paths (fast / wizard / thorough) +
  advertised budget.
- [x] 32.5 Peer-review skill gate (no Blocking; 2 Should-fix + 4 Notes
  all fixed) + dogfood `--wizard` on bare animeRSS copy and Go fixture
  (lowercase makefile probe works); full suite 335 green; commit
  locally, never push.

## Phase 31 — Agentic init (plan 15, DONE 2026-11-02)

- [x] 31.1 Trial-run in `writeDetectedConfig` callers (`bin/df`,
  `dev_framework_init`) per `docs/plans/15-agentic-init.md` §3.1
  (test + typecheck only, 120s bound, concurrent, report-only even
  on exceptions, tested incl. timeout passthrough + `timed out`
  suffix).
- [x] 31.2 `checkConfigEnforceable` factored from
  `checkGoalAvailability` (verbatim messages, branch order kept);
  unit tests per plan §5; existing goal tests unchanged and green.
- [x] 31.3 `project-config` skill in templates (When to use/Steps/
  Output per sibling convention) + pin test per plan §5.
- [x] 31.4 Dogfood per plan §6 (Makefile-wrapper fixture, draft
  mapped wrappers + acceptance + hardening, self-check clean;
  receipts in `08-notes.md`).
- [x] 31.5 Peer-review skill gate (pattern/style/correctness, real
  passes — Blocking bin/df import + report-only isolation fixed,
  rest fixed-or-justified in `08-notes.md`); `configuration.md`
  documents fast vs thorough paths + trust model; full suite 328
  green; commit locally, never push.

## Phase 30 — No-progress early stand-down (plan 14, DONE 2026-11-01)

- [x] 30.1 Snapshot record/compare/clear in `evaluateCompletion` per
  `docs/plans/14-stuck-detection.md` §3 (signature = sorted failed-step
  names / `"review"`; set-equal `changedFiles`; 2-repeat threshold
  hardcoded, no config key; storage-backed, cleared on pass/stand-down).
- [x] 30.2 Unit tests per plan §5 (triple-identical → stand-down,
  tree-moved/signature-changed → admitted, pass clears, advisory
  untouched, single repeat still admitted) + `StuckSnapshotStore`
  round-trip/validation tests; fail-before proven by stashing `src/`
  (22 failures without the change).
- [x] 30.3 Dogfood per plan §6 (unfixable `test: "false"` fixture,
  early stand-down on third identical evaluation with `max_blocks: 5`,
  receipts in `08-notes.md`).
- [x] 30.4 Peer-review skill gate (pattern/style/correctness, real
  passes): `session.deleted` leak + bracket notation fixed, rest
  fixed-or-justified in `08-notes.md`; `enforcement.md` +
  troubleshooting red-tree entry updated; full suite 315 green.

## Phase 28 — Effect-API rewrite (post-process, UNSCHEDULED)

- [ ] Deferred. See `08-notes.md` "Future work — Effect-API rewrite".
  Trigger only on promise-API strain, structured-concurrency need, or
  Effect API going stable. First step is always a spike (port ONLY the
  `event.subscribe` loop to an Effect fiber, compare vs
  `teardown.test.ts`) + peer-review skill gate. No full rewrite without
  spike + review.

## Phase 42 — DSH adapter, slices 1–4 (plan 25, DONE 2026-11-16)

- [x] 42.1 Slice 1: `HookState` + safeLog + config reload + verdict
  messaging + `runPerEditLint` + `runCompletion` + idle dedup helpers moved
  from `src/index.ts` to `src/core/run-hooks.ts` (pure move, in-place).
  `src/adapters/opencode/index.ts` keeps registration thin.
- [x] 42.2 Slice 2: shared `formatFile` runner in `src/core/lint.ts` mirroring
  `lintFile` (same substitution, ghost-skip, TOCTOU re-probe, skip-vs-fail,
  `summarizeFormat`) + `tests/format.test.ts`. Opencode adapter never calls
  it (core formats natively) — the DSH adapter exercises it.
- [x] 42.3 Slice 3: dogfood on a scratch adapter outside the repo
  (`/tmp/opencode/odf-dogfood/`, core imported from `dist/`, stock
  `headless` + `--patch`): pre-execute deny on both tiers, post-execute
  format-then-lint via `additionalContexts`, turn-stopping counter, real
  `loadConfig`. Exit met; gaps named as promotion requirements, not
  failures. Port log: `~/dsh-migration/odf-dogfood-log.md`.
- [x] 42.4 Slice 4: packaging (option B, in-place). `src/core/*` (24
  modules, harness-agnostic; `@opencode/plugin` import removed from core —
  `StorageLike` inlined in `block-store.ts`; `TEMPLATES_DIR` /
  `BUNDLED_CONSTITUTION_DIR` re-rooted `../..`), `src/adapters/opencode/`
  (thin registration, `../../core/` imports), `src/adapters/dsh/` (Cordis
  wiring over core: `decideFileGuard`/`decideShellGuard` verdicts + core
  reason text, format-then-lint post-execute with re-entrancy guard,
  `runCompletion`/`actOnVerdict` turn-stopping with steer/followup, core
  block-store budget, `renderStatus` slash command, `off`/`protect_off`
  kill switches, memory-only stores). `package.json` main/exports point at
  `dist/adapters/opencode/index.js`; `tui.tsx` + `bin/df` follow
  `dist/core/*`. Full suite green (521).
- [x] 42.5 Peer-review skill gate before commit; commit locally, never push.
- [x] 42.6 Contract-correction round (same session): code-reviewer +
  style findings fixed — track-before-error on `isError` post-execute
  (partial writes enter the gate), skip-noise kept out of
  `additionalContexts`, shared limiter/pre-commit/timeout on the DSH lint
  path, caller tool nouns in reasons; warn tier corrected to
  allow-with-log (`ask` denies without an approval service);
  guard errors profile-dependent (advisory/off allow, standard/strict
  deny); pre-flight enforced on DSH pre-execute (incl.
  `apply_patch`→`patch` mapping, resolved-path artifact exemption,
  `protect_off` still gated — parity with opencode); `apply()` load
  failure error-logs + no-ops (no mount throw); dead seam surface
  removed (`cancel`, `workingDirectory`). Kill-switch scope aligned:
  only profile-off skips lint/gate; `protect_off` stands down
  guardrails alone. 24 adapter tests green; full suite 533.
- [x] 42.7 Superiority round (same session): DSH takes the contracts the
  host supports beyond parity — post-execute `block` turns lint findings
  into a model-facing tool error in the same turn (opencode can only
  log a landed edit; timeouts/127/silent exits stay accept + error-log
  with the file tracked — a broken linter must not wedge edits with
  unfixable "your edit" feedback), pre-terminal `turn-stopping` +
  `steer` continues the same turn (no re-prompt round-trip; steer
  dropped when the turn already aborted, single in-try check),
  structured `info` on every denial, redirect-target guard coverage.
  Parity ceilings verified against host sources (warn→allow is the
  ceiling on headless: no `approval` provider, `ask` denies).
  29 adapter tests green (fail-before proven by stash).
- [x] 42.8 DSH shippables (same session): `./dsh` export added
  (types + import, mirrors the main entry); `docs/user/dsh.md` written
  (mount, contract table, troubleshooting — status banner honest:
  live-fire pending); README + `docs/README` map point at it.
  Live-fire staged and executed: real-artifact patch
  (`/tmp/opencode/odf-livefire.patch.yml` → `dist/adapters/dsh/`),
  model overlay, scratch project (`odf-live/`). Session one proved
  guard-deny (`.env`, `code: guard-deny`, file absent) and post-execute
  `block` (marker edit → `code: lint-block`, agent retried clean same
  turn). Session two (read-only) proved the negative: no spurious
  steer, clean turn end. Session three proved the headline: one-edit
  task said "Done", gate blocked on the missing review, turn 1
  continued 13 more steps — agent ran the review loop named by the
  steer message, wrote the artifact, turn ended. Same turn throughout,
  no re-prompt. Docs updated with the evidence (`dsh.md` rows +
  banner). The live runs needed explicit model approval — standing
  rule, not waived.
- [x] 43.1 Instruction pillar (same session): pre-step
  once-per-session constitution + roster + drift-mention prepend
  (config-identity reset on reload); weakening confirmed inherited
  via `runCompletion` baseline (audit corrected, no work). 4 new
  tests green, fail-before proven by stash.
- [x] 43.3 Commands (same session): `df-goal` (availability probe +
  pure verified-objective build + `ctx.goals.create` delegation),
  `df-verify` (`verifyGate` + tracker snapshot, text result),
  `df-profile` (`changeProfile` + validation), `df-init`/`df-update`
  (core run*Command with `followup` handoff — operator-memory
  init pattern). 7 new tests green, fail-before proven by stash.
  40 adapter tests total; full suite 549.
- [x] 43.4 Child-session guard: the host session header carries
  parentage (`origin === "subagent"` + `parentSession` — host's own
  classification), so the port is a synchronous header read, not a
  lookup clone: turn-stopping skips children, pre-execute denies
  child artifact writes (`child-artifact-deny`; advisory warns,
  parent writes pass). 4 new tests green, fail-before proven by
  stash (without `src`, the child gets steered — the plan-23 replay).

## Phase 44 — Harness-neutral framework home (DONE 2026-11-17)

- [x] 44.1 Framework-private files move `.opencode/opencode-dev-framework/`
  → `.dev-framework/` (review, preflight, runtime snapshot, local
  rules); config `.opencode-dev-framework.yml` → `.dev-framework.yml`
  (new name preferred, legacy still read). Harness-discovered dirs
  (`.opencode/agents`, `.opencode/skills`, `.dsh/skills` mirror) untouched.
- [x] 44.2 Single-owner `src/core/paths.ts` (new + legacy rels); readers
  try new first and fall back (review/preflight/rules/snapshot/config
  with native-shape sniffing + flat-key fallback); all writers use the
  new home only, so deployments converge without a migration script.
  Existing deployments never break: old config still loads, old
  artifacts still gate, old rules still inject; no shadowing duplicates
  (`df init`/`df-profile`/tools honor the established name).
- [x] 44.3 Dual-path tests per reader (new-only/legacy-only/both/neither),
  flipped-name config precedence, cross-shape config, no-shadow pins;
  templates, examples, and living docs migrated to the neutral home.
- [x] 44.4 Peer-review skill gate before commit; commit locally, never push.

## DSH message event ids — resume-shaping fix (DONE 2026-11-17)

- [x] Live TUI session would not resume: 14 ODF-injected user messages
  lacked host session-event ids (`DshUserMessage` had no `id`), and the
  host validator requires non-empty `data.id` on every message event —
  each injected message poisoned the log for the next resume.
- [x] Fix in `src/adapters/dsh/index.ts`: `id?: string` on the type
  (optional so host-owned incoming history stays id-tolerant) +
  `randomUUID()` stamp in the single `dshUserMessage()` factory, which
  covers every outbound path. Regression tests assert non-empty unique
  ids; fail-before proven by stash for both assertions. Full suite
  600/600, check/lint/typecheck/build green. Committed locally, never
  pushed.
- [x] Companion repair of the already-corrupted log (not repo work):
  the first repair attempt recompressed all events as one zstd frame,
  which the loader rejects (it requires the first frame to be exactly
  the header line). Rebuilt frame-aware: 309 original frames kept
  byte-identical, 13 touched frames recompressed from verified content
  (322 frames, first frame identical, zero id-less events). Lesson
  recorded in `08-notes.md`.

## Phase 26 — DSH specialist subagents (DONE 2026-11-17)

- [x] 26.0 Plan written (`docs/plans/26-dsh-specialists.md`): seam
  verified against installed host `0.2.2-rc.3` (`ctx.subagents`
  `startActivation`, async delivery-to-parent, `spawn`/`fork`
  providers present on headless). Interim docs fix shipped
  (`40-delegation.md` harness rule: DSH inline is primary).
- [x] 26.1 Probe `subagents` inject + `startActivation` from adapter
  ctx (throwaway patch, echo child). DONE 2026-11-17: full loop green
  (tool result `spawned child: odf-probe-echo`, notice + `PROBE-OK`
  verbatim in plan doc). Evidence: `/tmp/odf-probe26/` (never
  committed) + headless session `session-eaa96a9b` (run 1) and the
  `odf_probe_spawn` session (run 2).
- [x] 26.2 Spawn path at gate block (pattern-guardian first),
  findings folded into steer; degrade to inline when seam absent.
  DONE 2026-11-17 — see plan doc slice notes for the full evidence
  (6 behavior tests, stash-proven fail-before, 606/606 suite,
  no new lint diagnostics).
- [x] 26.3 Multi-kind dispatch + reason-gating + plugin-registered
  preset. DONE 2026-11-17 — 10 behavior tests, stash-proven
  fail-before, 610/610 suite; live-proven headless (session
  `session-de1269e0`, fixture `/tmp/odf-spec264`): review-block
  dispatched all three kinds, notices folded, real CJS-in-ESM finding
  fixed, gate PASS. Preset-selected spawn is unit-proven only; its
  live proof needs the registry (TUI, user-run — see 26.4).
- [x] 26.4 Docs half DONE 2026-11-17: `dsh.md` (specialist row,
  inject rule, seam list, agent-file role) + README matrix
  (reviewer-agents row). Test + headless-live half already covered
  by 26.1–26.3 evidence.
- [x] 26.4 TUI preset live proof DONE 2026-11-17 (user-run,
  parent session `78def5ff` = `$DSH_TUI_RESUME_SESSION`): steer named
  all three children, all three notices arrived and folded, child
  session logged `agent-preset/selected: odf-reviewer` and called
  only read/grep/glob/read_image/working_directory — no
  write/edit/bash/subagent. (`dev_framework_*` tools remain visible
  in the child roster via the shared context but were never called;
  hardening to preset-excluded is open, not blocking.)

## Post-merge hardening (DONE 2026-11-17, on main)

- [x] Child-deny on all six `dev_framework_*` tools: child sessions
  get the redirect text, never a gate evaluation (unit: deny-all +
  top-level-untouched, stash-proven fail-before).
- [x] `df init --dsh`: CLI mirrors skills into `.dsh/skills`
  (live-verified in `/tmp/odf-dfinit`, all 5 skills).
- [x] `df install-dsh --profile <name>`: one-command profile wiring
  (managed block, npm-first `--dist` fallback, preset auto-detect,
  hand-entry guard, dry-run). Unit: 12 tests (bundle modes included,
  stash-proven); live-dogfooded on dsh-tui (force-migrated hand
  entry, dump-config verified, idempotency confirmed). Backup of the
  prior hand edit kept at
  `~/.dsh/profiles/dsh-tui/cordis.patch.yml.pre-install-dsh`.
- [x] `dsh.bundle` auto-layer (repo-inspired): `package.json` declares
  `dsh.bundle.patch = ./cordis.patch.yml` (4 universal seams; preset
  seam stays installer-managed). Proven pre-release via
  `file:` install into a throwaway profile (`/tmp/odf-dshome`):
  `dsh plugin add` auto-registered the bundle AND the profile entry,
  composed dump shows the entry with zero hand-written patch; user-layer
  5-seam entry merges by same-id override (single runtime entry —
  verified in `cordis-plugin-loader`: tree store keyed by id, later
  layer wins). Mismatched-version headless loop deliberately NOT
  force-installed for the boot half of the proof (would taint it);
  boot half already covered by the matching-version live runs.

## DSH completion-block contract clarification (2026-11-18)

- [x] Pin the existing host mechanism as the intended behavioral block:
  standard/strict red verdicts enqueue next-step work, so DSH cannot end the
  turn before pass or stand-down. No second gate or new runtime algorithm.
- [x] Qualify `df-runtime`, README, DSH reference, and plan 25 wording by
  profile and stand-down; retain stock OpenCode's idle-continuation wording.
  The status assertion was red before and green after the wording fix.
- [x] Correct the DSH constitution's stale delegation rule: the adapter
  dispatches pattern/style/correctness reviewers where the seam exists;
  test-grounding remains an inline lead duty, with inline review as fallback.

## Review freshness and substance refinements (2026-11-18)

- [x] Add temporal freshness for existing covered files: a review older than
  the latest session edit is stale even when it names the same file. Equal
  timestamps pass; deleted files retain filename coverage; unknown stats
  fail stale. Add core and DSH fail-before/recovery coverage.
- [x] Narrow placeholder detection to scaffold-shaped lines, allowing
  ordinary meta-use while still rejecting field/label/bracketed templates.
- [x] Fingerprint both review artifact locations (including absence) so
  first-readable selection or legacy fallback changes invalidate pass cache.
- [x] Update configuration, hardening, plan 18, and observed-notes contracts;
  shared core delivers the behavior to DSH with no new host seam.

## Plan 27 — DSH continuity probe (SPEC ONLY, 2026-11-18)

- [x] Spec written (`docs/plans/27-dsh-continuity.md`): explicit
  unknown-state after restart via `sessionQuery` interrupted-tail read,
  `df-status` reporting, no verdict change, no new dep/config.
- [x] Watchlist scoped: #61884 marked OpenCode-only; DSH restart rule
  recorded (unknown ⇒ re-verify, passes never survive the process).
- [x] Implementation DONE 2026-11-18: per-session memoized probe in the
  DSH adapter (interrupted-tail scan via `sessionQuery.readSession`,
  `clean | resumed-interrupted | unknown`, debug-logged once), `df-status`
  continuity line, `sessionQuery` mount-seam snapshot + status row. No
  verdict change, no new dep/config, no bundle inject change (`get`
  lookup + guarded property fallback). 6 behavior tests, red-before/
  green-after; full suite green.

## Peer-review gate (mandatory after EVERY phase 21–27)

Run the **`peer-review` skill** (`templates/.opencode/skills/peer-review/SKILL.md`),
NOT a lone reviewer agent. The skill fans out to three specialists in parallel:

- **pattern-guardian** — duplication, re-invented helpers, divergent
  conventions, unjustified dependencies.
- **style-enforcer** — style guide / lint / local conventions on changed files.
- **code-reviewer** — correctness: bugs, logic, security, concurrency
  (high bar, high signal; if uninstallable, do the pass inline per the
  skill fallback).

Procedure per phase:

1. Scope: `git diff --staged` / `git diff` (or `diff main...HEAD` if clean).
2. Run the skill; consolidate to **Blocking / Should-fix / Note**.
3. Act, don't summarize: fix every Blocking + Should-fix or record why N/A.
4. Confirm: re-run affected specialist until zero Blocking.
5. Artifact: write `.opencode/opencode-dev-framework/review.md` (required —
  `gate.require_review` defaults ON, so the phase's own gate blocks without
  it). Verdict line is either the consolidated list with actions or
  "Peer review clean — no blocking issues."
6. Re-run the full validation suite, then commit with the verdict in the
  message. A phase is done only when skill = no Blocking AND suite = green.

## Phase 45 — Pi adapter (DONE 2026-11-29)

The detailed, self-contained execution contract and completed evidence matrix
live in [`29-pi-adapter.md`](29-pi-adapter.md). The Slice-0 evidence spike
approved implementation, and 45.1–45.7 below record the landed adapter, package
lifecycle, live verification, documentation, and review results.

- [x] 45.0 Baseline matrix + disposable Pi evidence spike; record stop/continue
  decision and sanitized envelopes. DONE 2026-11-29: baseline green
  (check, lint:md, typecheck, 705 tests, build); Pi 1.7.0,
  `kimi-coding/kimi-for-coding`; all seven spike seams live-proven in
  `/tmp/opencode/odf-pi-spike/` (never committed) with user-approved
  model runs; CONTINUE recorded in `29-pi-adapter.md`.
- [x] 45.1 Adapter lifecycle, constitution, duties, and state reset tests.
  DONE 2026-11-29: `src/adapters/pi/index.ts` (default extension
  factory, session_start/shutdown, before_agent_start section injection)
  and `extract.ts` (`sessionIdOf`, `buildPiSections`); 11 tests green
  (fail-before proven), full matrix green; peer-review pass completed,
  with follow-up findings applied during the phase.
- [x] 45.2 Pre-flight and protected-path/dangerous-command guardrails.
  DONE 2026-11-29: `tool_call` handler (child-artifact via nested-call
  parentage, pre-flight, `protect_off` kill-switch, shell + POSIX and
  PowerShell-cmdlet file guards, profile-dependent fail-closed errors)
  and `extractPiPaths`/`extractPiCommand`/`extractPiShellTargets`/
  `hasParentToolCall`; 20 tests green (fail-before proven on blocking
  behaviors), full matrix green, peer review clean.
- [x] 45.3 Changed-file tracking and post-edit format/lint with result preservation.
  DONE 2026-11-29: `tool_result` handler (track-before-error,
  format-then-lint under shared limiter with inflight guard, model-fault
  same-turn error, infra accept-with-tracking, field-preserving patches)
  and `lintBlockLines`; 14 new tests green (fail-before proven by
  neutering and by stash: blocking behaviors fail without the handler),
  full matrix green (752 tests), peer review clean — no blocking issues.
- [x] 45.4 `agent_before_settle` completion gate and honest Pi runtime/status.
  DONE 2026-11-29: settlement handler (off/child/abort/error skips,
  `runCompletion` + `actOnVerdict`, entry-preserving `custom_message` +
  exactly one continuation, fail-open catch), `settlement` runtime
  vocabulary in core, `isPiChildProcess` env role signal; 13 new
  adapter tests + 2 runtime-status tests green (fail-before proven: 9
  fail with the handler neutered), full matrix green (767 tests), peer
  review clean — no blocking issues.
- [x] 45.5 Native Pi tools and commands; `df-goal` remains unsupported without a
  native goal contract.
  DONE 2026-11-29: 8 human commands (notify/console display, next-turn
  handoff, error text) + 7 agent tools (child denial, shape-resolved
  ctx, live-holder + foreign-dir fallback, forced reload, model-facing
  errors); additive core render options; 17 new tests green
  (fail-before: 13 fail without the adapter), full matrix green (786),
  peer review clean — no blocking issues.
- [x] 45.6 Specialist subprocess dispatch (user-approved 2026-11-29; inline
  fallback documented instead of claimed).
  DONE: `dispatchSpecialists` (review-block gated, per-signature dedup
  with pass/stand-down reset, no-model loud fallback, timeout watchdog,
  marker-file role backup, best-effort cleanup) + read-only
  `pi --mode json` children; `isPiChildSession` + `PI_CHILD_MARKER_FILE`;
  18 new tests green (fail-before proven twice), full matrix green
  (799), peer review clean — no blocking issues. Live proof (one real
  finding + one clean review) runs in the slice-7 live matrix.
- [x] 45.7 Package lifecycle, Pi manual, current docs, live matrix, peer review,
  and full verification. DONE 2026-11-29: `pi install/list/update/remove`
  in a disposable home; new `docs/user/pi.md` + README/docs updates;
  12-item live matrix on Pi 1.7.0 (`kimi-coding/kimi-for-coding`,
  receipt in `29-pi-adapter.md`); style + correctness batteries clean
  (11 Should-fix applied); full matrix green on the final tree. Local
  commits only; no push/release without the user.

## Phase 46 — Pi verified-goal integration (COMPLETE 2026-11-30)

The candidate research and stop/go contract live in
[`30-pi-goal-integration.md`](30-pi-goal-integration.md). `@timmyjl12/pi-goal@0.3.1`
(exact-pin) is integrated as a checks-only `/df-goal` wrapper and
compatibility-proven per the Slice 0–3 + 2b evidence in plan 30 §6. Other
candidates keep their Slice 0 standing (disqualified/held) — do not add a
second provider without a new plan slice.

- [x] 46.0 Source/host-contract audit and provider stop/go decision. (GO: `@timmyjl12/pi-goal` primary, `@mrq/pi-goal` fallback; 3 disqualified, 3 held — plan 30 §3.)
- [x] 46.1 Hermetic scripted-model spike for delegation, settlement composition,
  evidence freshness, and lifecycle behavior. (Core proven 4/4 in scratch spike;
  pause/resume proven live, two-extension bus proven live in Slice 3;
  edit-invalidates proven live (Slice 2b `live6`: PASS → edit → complete
  REFUSED, re-verify honestly FAILS, complete REFUSED again); clear/abort
  resolved structurally + live (clear = deselect-only, no abort op) — plan 30 §6.)
- [x] 46.2 Explicit-model live compatibility matrix in disposable Pi state.
  (5 runs on `opencode-go/muse-spark-1.3-contributor`: cheap wrap → verify
  PASS → complete; FAIL → repair → fresh PASS; all refusal paths; pause/
  resume; settle-with-open-goal ends the session; registration + text
  dispatch + checks-attached composition on a two-extension bus. Slice 2b
  closed the leftovers: oversized refused live (>8,000), off/advisory/
  vacuous unit-proven (no live turn can add evidence), clear/reload/fork
  live (deselect-only, records persist, selection session-only),
  budget/stall structurally absent (dispatch TTL only, gate.max_blocks
  backstop). Guided/supervisor stays intentionally unused — plan 30 §6.)
- [x] 46.3 Minimal thin-wrapper implementation with fail-before regressions,
  including provider-aware command registration, help/status, and internal
  delegation/setup guidance. (Core `unavailableHint`; Pi `df-goal` with
  event-driven registration, invoke-time re-probe, supervisor warning;
  14 fail-before tests; peer-review battery clean with 1 should-fix +
  notes applied; live-proven via `-e` — plan 30.)
- [x] 46.4 Optional-install documentation, full verification, and peer review.
  (Pi provider install guide in `docs/user/verified-goals.md`; full matrix
  green — check/typecheck/test 859/build; 4-agent peer-review battery clean
  with findings applied — review artifact `.dev-framework/review.md`.)

## Notes for the implementer

- Do all tests first; use the stub host.
- Keep the plugin lightweight — avoid heavy runtime dependencies.
- If an OpenCode API is unclear, spike a minimal TypeScript file and test inside a real OpenCode session before committing to a design.
- Document any deviations from this plan in `docs/plans/08-notes.md`.

## Plan 31 — Session efficiency (plan 31, implementation DONE 2026-12-01)

- [x] 31-E1 Proposal A: review-block feedback prefill (`reviewSkeletonPrefill` on review-reason blocks; `fa378ca`).
- [x] 31-E2 Proposal B: review-first deferral (`tryReviewFirstDeferral`; blocking idles run zero gate commands while review is unmet, cache cleared; `d8e5a07`).
- [x] 31-E3 Proposal C measured and declined: 206 unchanged-source review rewrites (loose upper bound) vs 1129 non-cacheable direct reruns; retain B + full-fingerprint cache.
- [x] 31-E4 §10 observability: `gate-counters` info line per evaluated verdict (`CacheDecision` hit/stored/cleared/miss/unused); skipped/disabled stay silent.
- [x] 31-E5 §8 content-hash hardening: pass-cache key hashes file contents (SHA-256); touches/identical rewrites hit, byte changes miss; no worktree walk.
- [x] 31-E6 Peer-review battery clean per slice (pattern/style/correctness/evidence; code-reviewer Should-fix applied twice); full matrix green.

## Phase 47 — Cross-adapter hot-path remediation (plan 33, DONE 2026-12-02)

The complete evidence, invariants, work packages, and stop conditions live in
[`33-cross-adapter-hot-path-remediation.md`](33-cross-adapter-hot-path-remediation.md).
Implementation and the subsequent independent-review remediation are complete,
including the source reconciliation and final verification recorded in
[`33-independent-review.md`](33-independent-review.md).

- [x] 47.0 Consolidate all shared-core/OpenCode/DSH/Pi audit findings into one
  traceable plan, including correctness constraints, measured evidence,
  low-priority items, rejected caches, and test contracts.
- [x] 47.1 Slice 0: add fail-before correctness reproductions and content-free
  observability; confirm each defect fails for the intended reason.
- [x] 47.2 Slice 1: WP-01 ignore-cache invalidation, WP-02 final-content lint
  drain/identity, WP-03 whole-settlement Pi single-flight, and WP-04 fresh
  specialist identity foundation.
- [x] 47.3 Slice 2: direct-local-command guidance, eligibility/initialization
  early-outs, pre-commit probe single-flight, and DSH pre-abort early exits.
- [x] 47.4 Slice 3: concurrent drift coalescing, package-owned data reuse,
  latest-state runtime writes, DSH mirror/startup cleanup, and known Pi child
  stamp suppression.
- [x] 47.5 Slice 4: restricted independent multi-file lint scheduling and
  bounded completion fingerprint/stat latency, preserving every race defense.
- [x] 47.6 Slice 5: content-safe specialist reuse/prompt compaction and actual
  DSH/Pi cancellation with explicit cancelled semantics.
- [x] 47.7 Slice 6: selective logging/small cleanups; cross-session coalescing
  and lifecycle work only after their measurement/capability gates.
- [x] 47.8 Final per-slice peer review, fresh review artifacts, full validation,
  before/after measurements, and accurate plan/status updates. Local commits
  only; no push or release without the user.
- [x] 47.9 Independent-review remediation: Git/abort propagation, exact
  policy/cache restoration, newest-live Pi drain work, claim-aware runtime
  ordering/cleanup, and Pi reuse-key rollback; source-reconciled non-applicable
  citations. Fail-before/pass-after pins plus 41 files / 1058 tests, full
  matrix, and clean pattern/style/correctness review with GROUNDED evidence.

## Phase 48 — Opencode refresh: plugin 2.4.4 + cooperative-stop verify (DONE 2026-12-03)

Upstream `dev` refresh (post-v2.4.2) adopted where it touches this project;
no plan doc (ad-hoc maintenance, same precedent as Phase 21).

- [x] 48.1 Bump `@opencode/plugin` ^2.0.26 → ^2.4.4 and `@opentui/*` → ^0.9.12
  (ToolContext signal surface); full matrix green, no source breakage.
- [x] 48.2 Thread cooperative-stop through manual verify on all adapters
  (`verifyGate` optional signal; OpenCode/Pi tool endpoints, Pi/DSH command
  invocations, DSH tool envelope when the host attaches one); pre-aborted run
  reports FAIL (cancelled) without spawning gate commands.
- [x] 48.3 Adapter-level cancellation tests (one per seam), each proven
  fail-before via `git stash push -- src/`; suite 41 files / 1071 tests.
- [x] 48.4 Upstream triage, no action: subagent always-background + per-idle
  reports (DSH consumes only on literal `finished`; Pi collects on process
  exit; OpenCode dispatch is agent-led), shell schema change (own RunCommand
  unaffected), `Tool` export (not imported), model.resolve/metadata/Code Mode
  repairs (FYI only).

## Phase 49 — Trigger-is-consent template update (IN PROGRESS 2026-12-04)

User directive: an explicitly triggered upgrade should just upgrade — no
per-file approval rounds. The invocation is the consent; a single backup is
the safety net; `update.exclude` keeps self-maintained trees out.

- [x] 49.1 Core: `applyAllTemplateUpdates` (backup → apply → recheck →
  report), single backup `.dev-framework/backup/`, exclusion filter in the
  scan; removed approval machinery (`loadTemplateDiffs`, `unifiedFileDiff`,
  `composeUpdatePrompt`, `needsAgentHandoff`, per-path `applyTemplateUpdates`).
- [x] 49.2 Config: `update.exclude` (native + `update_exclude` flat key).
- [x] 49.3 All three adapters (OpenCode/DSH/Pi, not DSH-only): tools apply on
  invocation with the target dir's config; commands apply + report; startup
  mentions and runtime snapshots respect exclusion.
- [x] 49.4 Tests: apply-all/backup/exclusion/config coverage; suite green.
- [x] 49.5 Docs: apply-all wording + `update.exclude` reference (user docs, README).
- [x] 49.6 Peer-review battery (pattern/correctness/style/evidence) and final
  commit. Local commits only; no push or release without the user.

## Phase 50 — Gate trigger/verification efficiency (DONE 2026-12-11)

Week-49 production-log review (189 real sessions): standdown-refire loops and
repeated identical command suites. Plan: `docs/plans/35-gate-efficiency.md`.

- [x] 50.1 Hygiene (log-only, zero behavior change): `sessionID` in
  `gate-counters` extras (notice path shares the emitter); `test` script sets
  `OPENCODE_DEV_FRAMEWORK_LOG_FILE=""` so vitest no longer appends to the
  production user log (proven: prod log untouched across runs); dropped the
  permission-allow no-op debug line (deny/warn logs untouched).
- [x] 50.2 Finding 1 — standdown memory: content fingerprint recorded at both
  standdown paths; identical follow-up idles stay silent (max 2 consecutive
  suppressions, then forced full re-run). Old snapshots validate as
  memory-less; null fingerprints keep today's clear.
- [x] 50.3 Finding 2 — fail-cache: single shared memo slot (pass-cache
  precedent) replays identical command failures without spawning suites
  (max 2 consecutive replays; passes clear the memo); blocking path only,
  advisory/manual always run live; `replayed: true` counter marker.
- [x] 50.4 Peer-review battery (pattern/correctness/style/evidence), findings
  applied, full gate green, final commit. Local commits only.
- [x] 50.5 Tracker-only standdown follow-up: pre-fix the check key missed on
  git-silent trees and the empty-tree skip false-passed while clearing the
  memory; the check now reunites the snapshot's `files` with the rediscovery
  (no second persisted list — pattern-guardian simplification). 3 new tests,
  second battery, full gate green, committed locally.

## Phase 51 — Two-package split: core + semgrep companion (DONE 2026-12-11)

Plan: `docs/plans/42-two-package-split.md` (number predates the phase
sequence; Phase 42 in this tracker is the 2026-11-16 DSH adapter slice).

- [x] 51.1 Boot spike PROVEN: hookless stub (`registerFindingTranslator`
  module) loads standalone; SARIF/semgrep-JSON translator function
  replays against a real `semgrep --sarif` capture; live `opencode run`
  of both built packages loads with zero `failed to load`.
- [x] 51.2 Seam split: `src/scanners/*` → companion (`sarif.ts`,
  `semgrep.ts` over bare `opencode-dev-framework/dist/*` imports);
  core keeps shared helpers + open-string `format` schema (reviewer-caught
  seam violation: closed enum named companion formats); `seams.test.ts`
  pins both sides.
- [x] 51.3 Tooling: npm-workspaces monorepo, per-package tsconfigs
  extending the root base, biome scope incl. `tui.tsx` + vitest
  configs, per-package `lint:md`/`lint:dup` with explicit root config,
  `release.sh [core|semgrep]` with tag namespaces + companion floor
  policy, per-package CI gates with packed-files assertions and
  dual publish jobs, `df` smoke-tested.
- [x] 51.4 Docs re-homed: companion recipe + baseline session under
  `packages/odf-semgrep/docs/` with pointer, root README as editions
  fork, AGENTS.md layout updated; deviations recorded in the plan
  (plain `^` dep, `./dist/*` passthrough, tui.tsx scope, explicit
  lint configs, source+artifact test projects, release tag-namespace
  fixes, intentional Semgrep example retention in core docs).
- [x] 51.5 Three-agent review battery reconciled: correctness (2
  release-script bugs fixed + proven), pattern (comment fix +
  deviations recorded), style (3 blocking: tui.tsx scope with
  pre-existing violations auto-fixed, live-check-setup monorepo
  paths, root-gates claim made true; should-fix applied).
  Fail-before proven for registry unknown-format + open-schema
  YAML load. Full matrix green: check, lint:md (119 files),
  lint:dup ×2, typecheck, test (1257 core + 15 companion), build,
  bench. Committed locally; no push.

## Phase 52 — Semgrep companion capabilities (SUPERSEDED 2026-12-16)

Plan 43's own text records 52.1–52.3 DONE 2026-12-11; the boxes
below were never ticked and are now moot. The capabilities shipped:
`odf-semgrep-v0.1.0` was tagged and published as
`opencode-dev-framework-semgrep@0.1.0` (deprecated on npm), then
the companion was renamed to `opencode-dev-framework-attribution`
(commit `0974114`), now at 0.7.1 with semgrep translator + init
flows + sanitized formats + README/recipes, each release with its
own review battery. No action; plan 43 marked SUPERSEDED.

- [ ] 52.1 Span-bridge design (approval-gated, no code before sign-off)
- [x] 52.2 Worked recipe (loop↔scanner proof as session receipt)
- [ ] 52.3 Companion README + recipe polish (blocked on 52.1 for config reference)
- [ ] 52.4 Companion release (`odf-semgrep-v*`, deliberate user action)
- [ ] 52.5 Spawn review battery + lead thorough read, reconciled pre-commit

## Phase 54 — Release-policy slim-down + git-internal freshness fix (DONE 2026-12-12)

User verdict: the per-release live loop + specialist battery on
generated commits is ritual, not verification. Tiered by risk, not
ceremony.

- [x] 54.1 `.git/` excluded from review-freshness scope
  (`coverableChangedFiles` + docstring; the release session's block
  over `.git/worktrees/…/HEAD` was git's own bookkeeping, which the
  agent did not author). Fail-before proven (3 paths leak pre-fix),
  `.github/`/`.gitignore` non-regression pinned. Full battery clean
  (pattern/style/correctness/evidence).
- [x] 54.2 `docs/dev/releasing.md` tiered policy: live loop only when
  the release touches loop code, after 3 skipped releases, or on
  maintainer doubt; release commits are validation-only (no specialist
  battery); `Last live-checked` record (`v1.22.0`/`v0.3.0`, 2026-12-12).
- [x] 54.3 Checklist Phases 53 (plan-46 slice tracking) and 54
  recorded; `/df-init-eslint` listed in every command reference
  (root README table + server-side sentence, commands.md, dsh.md,
  pi.md, opencode.md).

## Phase 56 — tsc scope pinning: -p instead of bare (DONE 2026-12-12)

Dogfood lesson from Phase 55: the trial's PASS ("translator parsed
the output") said nothing about scope fit — post-elaboration-fix, a
re-run here would have wired ACTIVE with ~390 findings from files the
per-package `tsc -p` typechecks exclude. The asymmetry with the
linters: semgrep/eslint carry scope in the command; bare
`tsc --noEmit` discovers it from the cwd.

- [x] 56.1 `detectTsconfigProjects` (tsc-init.ts): root `tsconfig.json`,
  root `tsconfig.*.json` siblings, and the same per declared workspace
  package (`package.json` workspaces, array or `{ packages }` form;
  unreadable/absent means root only, never a throw). Patterns resolve
  through picomatch (the guardrail matcher) against full relative
  paths; walk depth bounded by the deepest pattern; dot-dirs and
  `node_modules` never traversed. Tsconfigs outside workspaces are
  not projects — nothing declares them a separate typecheck.
- [x] 56.2 `buildTscAttributionPlan(prefix, project)` pins `-p`
  (trial and gate run the same project by construction); precheck
  refuses multi-project trees (nothing written — no single producer
  string exists to record, so an inert block would be a trap), naming
  the projects (capped at 10) with the single-directory workaround.
  Single-project report names the pinned project. Fail-before: 16
  red on the feature surface (15 new/updated plus the refresh
  "current" test, whose fixture now expects the pinned plan), 57/57
  green after (interim; final state in 56.4).
- [x] 56.3 Docs: `commands.md` tsc paragraph carries the `-p` command
  and the refusal; multi-config notes entry gains its first concrete
  case (this repo). Full battery clean (pattern/style/correctness/
  evidence).
- [x] 56.4 Reviewer-driven hardening (code-reviewer should-fix, both
  applied verbatim): `workspacePatterns` drops empty/blank entries
  (picomatch throws on `""` — a degenerate workspaces list crashed the
  precheck with a raw `TypeError` instead of degrading to root-only);
  globstar patterns walk to `GLOBSTAR_MAX_DEPTH = 10` (bounding by the
  pattern's own segment count silently missed nested projects —
  fail-open in the exact direction the refusal guards). 3 tests:
  empty red pre-fix, globstar red pre-fix, blank as a guard pinning
  root-only degradation. Notes declined with reason — negations stay
  OR-ed (fail-closed, npm-barely-accepts); symlinks stay skipped
  (negligible, and `isDirectory` structurally rules out cycles);
  no picomatch try/catch (post-filter throws are hypothetical, and
  catch-to-empty would trade a loud crash for a wrong wiring).
  Final state: 60/60 tsc-init tests, full suite green (gate56d log).

## Phase 55 — df-init-tsc live dogfood on this repo (DONE 2026-12-12)

First live `df-init-tsc` run on this tree: deterministic refusal
(companion absent) pre-write, then translator bug on real output.

- [x] 55.1 Refusal path verified live: `df-init-tsc` with no
  companion installed aborted before any write, print claimed
  "nothing written" as the only outcome. Designed behavior, now
  live-observed.
- [x] 55.2 Turn-cost fix (75421d2): deterministic dead-ends no
  longer cost a turn. Optional `notify` (toast push) channel on the
  init command deps: clean+handoff outcomes (refusals, precheck
  failures — nothing changed, but must still be seen) notify instead
  of delivering, with the same report kept in the server log so a
  dismissed toast loses nothing. Absent `notify`, handoff goes
  through deliver exactly as before.
- [x] 55.3 tsc translator elaboration fix: indented continuation
  lines attach to the current finding (`flattenDiagnosticMessageText`
  chains), code-frame gutters (`CODE_FRAME_PATTERN`) / orphans /
  col-0 garbage still throw. Fail-before proven (2 attach tests fail
  pre-fix at `tsc.ts:48`); live proof on the full 487-line trial
  output (390 findings, 41 multi-line, zero throws). Full battery
  clean (pattern/style/correctness/evidence); reviewer's
  airtight-gutter suggestion (`^\s*\d+\s*\|`) declined as
  out-of-contract (`--pretty false` only).
- [x] 55.4 Tree verdict (advisory, no change): root tsc sees ~390
  errors, all test-file noise this repo deliberately excludes from
  typechecking — block stays inert here. `typescript@7.0.2` already
  a root devDep: "via npx" is the resolver's name for the local
  install, nothing to install. `session.header` mock drift in
  `dsh-adapter.test.ts` flagged, out of contract, unfixed.

## Phase 53 — Producer init commands + attribution UX (plan 46, DONE 2026-12-12)

Plan: `docs/plans/46-producer-init-commands.md` (thinking/direction,
APPROVED for the tsc slice; eslint approved same day in session).

- [x] 53.1 `df-init-tsc` slice: thin front end over extracted generic
  machinery (`attribution-init.ts` parameterized by producer label);
  `semgrep-init.ts` internals touched with zero behavior change
  (all existing tests pass unchanged).
- [x] 53.2 `df-init-eslint` slice (4d2012c): flat
  `eslint.config.*` preferred, legacy eslintrc / `package.json`
  `eslintConfig` accepted; trial-runs `eslint --format json .`
  through the real translator; open-question handoff when eslint
  already runs as a plain `commands.lint` step.
- [x] 53.3 Post-slice hardening, review-driven (a068247): shared
  `runProducerInitFlow` with `ProducerInitSpec` descriptor, foreign
  refresh refused, semgrep cwd probe, deps/parser-alias dedup,
  executor honesty on `outcome.clean`, pre-trial gate check.
  Peer-review battery reconciled pre-commit.
- [x] 53.4 Fix hints / rule links (0beadef): render-only
  `Finding.ruleUrl` (`sarif` `helpUri`, `semgrep-json` first
  `extra.metadata.references` entry); tsc/eslint carry no links.
  Fail-before proven per format; full battery clean.
- [x] 53.5 Fail-closed messaging (350e25a): untracked / raced /
  non-git diagnosis sections on attribution blocks, verdict
  untouched; shared `untrackedOnly` parser mode (also fixes
  pre-existing quoted-untracked wart). Coordinated fix for two
  reviewers' converging findings; full battery clean.
- [x] 53.6 Docs: eslint producer in recipe + companion README
  (496c56e), `/df-init-eslint` in root README table, commands.md,
  dsh.md, pi.md, opencode.md; troubleshooting pointer for the
  53.5 diagnosis sections. Full matrix green at each commit.

## Phase 57 — Multi-project attribution implementation (plan 49, APPROVED 2026-12-12)

Plan: `docs/plans/49-multi-project-attribution-implementation.md`
(direction: `docs/plans/47-multi-project-attribution.md`).

- [x] 57.1 Slice 1: schema + validation + normalization (zod
  map|list union, single-map normalization, per-entry validation,
  overlap/duplicate/name-collision refusals; fail-before per plan).
- [x] 57.2 Slice 2: pure scope selection (run-if-intersect, skips,
  innermost-wins, unmatched fail-closed; fail-before per §9 list).
- [x] 57.3 Slice 3: gate-time loop + outer aggregator (per-block
  intersected files, entry-namespaced keys, AND over verdicts,
  combined foreign notice; single-entry parity byte-identical).
- [x] 57.4 Slice 4: TS init/discovery list-writing (nested
  `-p` blocks, Phase-56 refusal superseded for TS, refresh
  drop/refuse; live proof 2026-12-13: tsc 7.0.2 wired in this
  repo — 4 projects trialed, legacy block converted to list,
  member steps honored by the gate, root errors 224 foreign /
  0 own; plan 49 §5).
- [x] 57.5 Slice 5: manual declaration front end — Go enumeration
  DEFERRED (user-directed 2026-12-13: Go projects carry duties in
  Makefiles; live probe: `go vet` diagnostics on stderr,
  `-C` paths module-relative — plan 49 §6 revision). The
  `/df-init-manual` command and `df init-manual` CLI on all hosts:
  operator-declared
  scope/check/producer/format, trial-validated, declared refresh
  (non-exhaustive, pre-trial ownership refusal); peer battery
  reconciled (2 blocking + 5 should-fix applied); live proof
  2026-12-13 (plan 49 §6). Go front end re-enters only via a
  Makefile-shaped producer declaration.
- [x] 57.6 Slice 6: reporting + docs + live matrix (per-block
  rows in gate output on both fold paths + `/df-status`;
  skipped blocks marked out-of-scope on their step line, never a
  bare pass; unmatched named fail-closed; Findings trailer
  unchanged. Live matrix 2026-12-13: tsc 7.0.2 nested
  disagreement + 2-entry list wiring, overlap refusal, go 1.27.5
  clean-module wiring (dirty-shape coverage = recorded
  obligation), semgrep 1.189.0 repo-wide single invocation —
  plan 49 §7).
- [x] 57.7 Peer-review battery reconciled per slice; full gate
  green; committed locally, never pushed. (Slice 6 battery:
  correctness 2 should-fix + 2 notes, pattern 1 should-fix,
  style 2 should-fix + 4 notes — all applied with regression
  tests; grounder GROUNDED.)
- [x] 57.8 Post-implementation review (efficiency/robustness/gaps):
  manual load-grammar validation + inert-scope load exemption,
  selection-before-checks (out-of-scope check never runs),
  slice-partitioned findings, check≡producer stdout threading,
  bounded fold/checks, unknown-throw full snapshot restore,
  fatal producer-exit fail-closed, `**`-exact overlap algebra,
  adapter/bin-df dedup, docs corrections — plan 49 §8.

## Phase 58 — Sanitized attribution formats (plan 50, DONE 2026-12-14)

Plan: `docs/plans/50-sanitized-attribution-formats.md`.

- [x] 58.1 Translator-side allowlist variants, opt-in and inert by
  default: `sarif-sanitized` and `semgrep-json-sanitized` share the
  existing parse cores (one flag, no duplicated parser), keep the same
  strictness (missing message still throws, suppressions still skip),
  preserve `path`/lines/columns/`ruleId` byte-for-byte, and drop the
  evidence fields — no `region.snippet`, no rule-help map/URL, no
  `extra.lines`, pointer message synthesized from identity fields
  (`[redacted: see <path>:<line> (<ruleId>)]`). Default keys unchanged.
- [x] 58.2 No wrappers, no core changes (user decision 2026-12-14): the
  allowlist lives in the companion translators; the residual risk (raw
  producer stdout still transits host process memory) is documented
  rather than claimed away. Trufflehog stays parked under plan 45.
- [x] 58.3 Tests: canary cases on both producers (secret never reaches
  findings or rendered rows), strictness-parity table for both, SARIF
  half-column/inverted-span in sanitized mode, both host entries
  (OpenCode root + DSH), evaluator control proving the default Semgrep
  path still carries message text. Red-check: 7 new tests fail without
  the change.
- [x] 58.4 Review follow-up (2026-12-14): the two per-module pointer
  strings became one definition (`scanners/evidence.ts`:
  `EvidenceMode` + `pointerMessage`/`evidenceMessage`), so the two
  producers cannot drift; the bare `sanitize` boolean became a named
  mode (a third mode joins the union, never a second boolean); the SARIF
  help-URL map is only built in `full` mode; translator-author duty (and
  the Trufflehog shape: payload is wholly evidence, sanitized sibling is
  the default there) documented in the recipe; identity-fields-trusted
  boundary stated in README and the sanitization spec.
- [x] 58.4 Real-producer smoke (semgrep 1.189.0): default `sarif` leaks
  the canary (motivation observed, not assumed); both sanitized variants
  carry zero snippets and pointer messages only.
- [x] 58.5 Docs: companion README format rows,
  `docs/user/configuration.md` opt-in note, `df-init-manual` help format
  list, plan-45 amendment pointer. Peer battery clean
  (pattern/correctness/style) + grounder GROUNDED with 4 gaps closed;
  full gate green; committed locally, never pushed.

## Phase 59 — Honest failed-step reporting (plan 51, DONE 2026-12-14)

Plan: `docs/plans/51-failed-step-diagnostics.md`.

- [x] 59.1 `CommandResult.signal` captured from `close(code, signal)`;
  `describeStepOutcome` phrases a signal death as
  `failed (killed by SIGTERM — no completed run)` instead of claiming a
  failing run via the synthesized `code ?? 1`. `timed out` / `passed` /
  `failed (exit N)` unchanged.
- [x] 59.2 `gate-output.ts`: failed steps write a bounded tail
  (last 8000 chars, plus a bounded command header) to
  `.dev-framework/gate-output/<run>/<step>-<hash>.log` with a
  step/command/verdict header; the returned report carries `outputPath` so
  the block names it. Attribution steps excluded inside the module (scanner
  stdout is evidence, governed by the sanitized formats). One run directory
  per failing evaluation (concurrent evaluations cannot delete each other's
  file; a path is immutable evidence), pruned by age; the captured report is
  a copy, never a mutation of the failure memo's steps.
- [x] 59.3 Anti-escape pin: a SIGTERM/timed-out result is still a failed
  step and still blocks (test in `gate.test.ts`), a failed write never
  throws or stamps a path, and a failing attribution step through
  `evaluateCompletion` writes nothing (`gate-output.test.ts`,
  `attribution-evaluator.test.ts`).
- [x] 59.4 Hosts report the signal where they can: DSH populates
  `CommandResult.signal` from its `done` outcome (pinned in
  `dsh-adapter.test.ts`); Pi cannot (host reports `128 + signum` only) and
  says so in a comment rather than guessing.
- [x] 59.5 Docs: `enforcement.md` step-line grammar, `troubleshooting.md`
  "Where a failed step's output goes"; no config key added.
- [x] 59.6 Companion consumer: a producer the host reports as killed by a
  signal throws `AttributionError` instead of being attributed from partial
  stdout (it lands on the synthesized exit 1, the "findings present" code);
  `producer-recipe.md` states the rule.

## Phase 60 — Content-identity review freshness (plan 52, DONE 2026-12-16)

Plan: `docs/plans/52-content-identity-review-freshness.md`.

- [x] 60.1 `harness.ts` records a fresh review's content identity
  (`reviewContentIdentity`: review artifact locations + covered file
  fingerprints) in `.dev-framework/review-freshness.json`; a matching
  record skips the mtime comparison, so a gate command rewriting
  identical bytes (Semgrep `--baseline-commit`'s clean-repo
  `git reset --hard`, a formatter) does not stale a fresh review.
  Real content edits still differ and fall back to mtime; corrupt,
  missing, or unreadable state fails safe to mtime.
- [x] 60.2 `inspectCompletion` assesses review freshness before live
  gate commands spawn (not on memo replay), capturing the pre-command
  identity; the post-command assessment matches the record. The
  freshness record is excluded from review coverage
  (`coverableChangedFiles`) and from gate changed files/fingerprints
  (`filterGateIgnored`), so Git visibility cannot trip stability;
  aborted assessments write no record.
- [x] 60.3 `/df-init-semgrep` stops wiring `--baseline-commit`: no
  release-tag detection/prompt, plan takes only `rulesSource`; refresh
  strips a previously wired baseline. Docs (`producer-recipe.md`,
  companion README, `configuration.md`, `custom-checks.md`,
  `enforcement.md`, `troubleshooting.md`, worked baseline session
  header) explain why blame handles legacy findings and document
  Semgrep's worktree-reset and staged-only traps.
- [x] 60.4 Tests: `review.test.ts` (gate touch, cross-evaluation
  touch, content-change during gate, content-change invalidation,
  corrupt record, failed record write, aborted assessment) and
  `harness.test.ts` (pass-cache touch path, record excluded from
  coverage and gate filtering, visible record cannot trip stability);
  red-check confirmed the new freshness assertions fail without the
  core change.
- [x] 60.5 `.vcc-brain/specs/review-artifact.md` updated to the
  content-identity contract; brain guide
  `guides/semgrep-baseline-commit.md` records the Semgrep 1.189.0
  behavior.
- [x] 60.6 Baseline-removal follow-up (2026-12-16): refresh names the
  removal — `droppedBaselineScope` in shared init flow appends an
  explicit note when the rewrite drops a wired `--baseline-commit`
  scope, on both the legacy single-map branch and the list re-sync
  (`refreshAttributionBlocks` threads a `baselineDropped` flag;
  failed-trial pins can never read as a strip since matched plans are
  effective plans). Supersedes plan 46 §5's "no changes to
  `df-init-semgrep`" for baseline wiring only; frozen plan text
  untouched. Stale tag/baseline references swept from live docs
  (`commands.md`, `opencode.md`, `custom-checks.md`, `bin/df` help)
  and code comments (`types.ts`, `gate.ts`, `config.ts` `{files}`
  error); frozen plans and worked-session receipts keep their
  history. Tests: strip tests assert the note (single-map YAML/JSON/
  inert plus wired-list), no-strip refreshes assert its absence,
  red-check confirmed the list test fails without the list-branch
  fix. Review battery: pattern-guardian clean (plus a doc-comment
  duplication it caught, fixed); code-reviewer found the list-branch
  gap, fixed and re-verified.

## Phase 61 — Order-independent init registration (plan 53, DONE 2026-12-16)

Plan: `docs/plans/53-order-independent-init-registration.md`.

- [x] 61.1 Incident: `~/tvmRSS` served `df-goal, df-init,
  df-update` with none of `df-init-semgrep/tsc/eslint/manual` while
  `/api/plugin` showed both packages active; host log (`run=d04ce579`)
  showed core completing load before the companion. Root cause: the
  old setup-time `getInitFlow()` gate skipped registration when core's
  setup ran before the companion's import side effect fired.
- [x] 61.2 Fix (`1ed4ddc`): all four `df-init-*` commands register
  unconditionally on all three adapters and resolve the flow with an
  invoke-time `getInitFlow()` read; absent flow yields the core miss
  refusal (`runMissingInitFlowCommand`: "no init flow is registered …
  Nothing written") through the normal handoff. No
  subscription/late-flush machinery (considered, rejected).
- [x] 61.3 Tests: `tests/init-commands-conditional.test.ts` replaced
  with `tests/init-commands-registration.test.ts` (unconditional
  registration with empty registry; late-registered flow runs at
  invoke; miss path refuses and writes nothing). Red-check: all 9
  fail on old code (`command not registered: df-init-*`). DSH/Pi
  adapter `df-init-semgrep` cases needed no changes (never pinned the
  conditional path).
- [x] 61.4 Stale load-order premise swept from code comments (three
  adapters, four companion init flows, companion entry) and live docs
  (`commands.md` incl. a pre-existing "three" → "four" count fix,
  `opencode.md`, `dsh.md`, `pi.md`, companion README + recipe,
  `architecture.md`); `.vcc-brain/specs/plugin-load-diagnostics.md`
  marks the race fixed. Frozen plans/receipts keep their history.
- [x] 61.5 Review battery: pattern-guardian clean; code-reviewer clean
  (2 non-blocking notes accepted as-is: DSH/Pi registration isolation
  is pre-existing shape, DSH miss double-prefix matches the wired-path
  catch); style-enforcer's 2 blocking + 2 should-fix + 1 note all
  applied; test-grounder GROUNDED (9/9 red-without/green-with, 1507
  suite). Live confirmation: after a backend restart re-rolled the
  load order, `/api/command` returns all four `df-init-*` in all
  three locations including tvmRSS — the race signature.

## Phase 62 — Init brief evidence (plan 44 slice 1, DONE 2026-12-16)

User-approved thin slice of plan 44 move #1 (brief carries evidence,
not pointers); moves #4–5 (batched UI × hosts) stay parked as the
nightmare half. No plan-44 status change (direction still PROPOSAL).

- [x] 62.1 `detect.ts` carries verbatim string-valued `package.json`
  scripts (`DetectionResult.scripts`; non-strings dropped, `{}` without
  package.json). Reuses the already-parsed object — no second read.
- [x] 62.2 `installer.ts` brief evidence (all report-only, unreadable
  reads as absent): `collectCiEvidence` (verbatim `run:` lines from
  `.github/workflows/*`, capped at 10, 120-char truncation; CI systems
  by presence), `collectMakefileRecipes` (target line + recipe lines,
  up to 8 targets × 5 lines; same file precedence as
  `listMakefileTargets`, which keeps its names-only contract),
  `collectPresence` (lockfiles + lint configs by filename). Wired into
  `buildWizardBrief` via `Promise.all`, rendered by four small
  formatters in `formatWizardBrief`.
- [x] 62.3 Tests: `detect.test.ts` scripts contract; `installer.test.ts`
  five new content contracts (verbatim scripts, CI extraction, malformed
  workflow reads as absent-with-system, recipe caps, presence line) plus two
  boundary contracts (CI 10-step cap + 120-char truncation, 8-target
  recipe cap);
  two goldens re-blessed after deliberate review (`brief-live.txt`,
  `brief-unenforceable.txt`). Red-check: the 6 new content contracts fail
  without the change (full-file run showed the 4 implementation failures
  plus the 2 golden diffs; grounder's stash experiment confirmed 8
  failures — the 6 contracts plus both goldens — with src stashed).
- [x] 62.4 Caught mid-pass: `step.get("run")` resolves to the value, not
  the node — `isScalar` check silently skipped every step (empty
  `ciRuns`, fixed to `typeof run === "string"`); recipe lines kept
  leading tabs until trimmed. Both pinned by the new tests.
- [x] 62.5 Review battery below; full ladder green (check, lint:md,
  lint:dup 0 clones, typecheck, 310 + 1513 tests, build + verify-dist).

## Phase 63 — Wrapper-first machine rule (plan 44 move #3 as precedence, DONE 2026-12-16)

User decision: the Makefile-wrapper question is not trial-compare
(machine judgment hiding in code) but fixed precedence — machine rule,
agent override on the record, human merge. `detect.ts` checks `test`
(`make`, else `just`) and `typecheck` (`make`) targets before any
language rung, mirroring `df_detect_test` order; trials validate
executability, so detection stays side-effect free (no binary probes).

- [x] 63.1 `detect.ts`: `parseMakefileTargetLine` (shared grammar),
  `makefileDefinesTarget` (GNUmakefile/makefile/Makefile precedence),
  `justfileDefinesRecipe` (justfile/Justfile/.justfile; `@`, deps count,
  `testing:`-prefixes don't); language branches set test/typecheck only
  when the wrapper rung left them empty; format/lint untouched (no
  wrapper rung in the original either).
- [x] 63.2 `installer.ts`: `listMakefileTargets` +
  `collectMakefileRecipes` reuse the shared parser (behavior-identical);
  wrapper question skipped when the test guess is already a
  `make`/`just` invocation (answered by the machine, nothing to ask).
- [x] 63.3 Tests: five new `detect.test.ts` contracts (make-wins,
  just-wins, make-beats-just, typecheck-wrapper-keeps-siblings,
  lookalike negatives incl. multi-target match); brief test rewritten to
  the new contract + still-asks control; live golden re-blessed after
  deliberate diff review (guess `make test`, trial PASS, question gone).
  Red-check: all new contracts fail with src stashed (still-asks
  control passes on both trees, as designed).
- [x] 63.4 Review battery below; full ladder green.

## Phase 64 — Move #2 verification (plan 44, DONE 2026-12-16)

No code: move #2 (trials count as verified-by-running) shipped in
Phases 31–32, five weeks before plan 44 named it. Verified pinned on
the current tree: `trialRunDetectedCommands` stamps `ranAt` (bounded
by test), `formatTrialRun` renders age + "do not re-run the identical
command" (golden `trial-pass.txt` + `installer.test.ts` contract),
single trial call in `buildWizardBrief` (no double-run), skill
don't-re-run + verify-semantics-by-reading contract live in all three
skill copies (templates source, `.opencode`, `.dsh`). Suite green
(72 installer tests), `lint:md` clean. Drift detection stays parked
until a real stale-config incident writes its spec.

## Phase 65 — Ladder tail ports (original parity, DONE 2026-12-16)

New project-level rows only; existing rows untouched. `detect.ts`:
`mix.exs` → elixir (`mix test`, `mix format`), `build.sbt` → scala
(`sbt test`), `Package.swift` → swift (`swift test`), `pubspec.yaml`
→ dart (`flutter test` when the pubspec mentions flutter, else `dart
test`; `dart format`), `*.sln`/`*.csproj` → dotnet (`dotnet test`),
`deno.json`/`deno.jsonc` → deno (`deno test`); Ruby refined to
`bundle exec rspec` when `spec/` exists, else `bundle exec rake test` (mirrors the
original; no test previously pinned the default). Marker-only guesses
per ODF convention — executability stays the trial's job. Four new
`detect.test.ts` contracts, all red-proven by stash; per-file
formatter/linter-binary rows (ktlint, tflint, stylua…) deliberately
out of scope — that is per-extension territory, not project detection.

## Phase 66 — Temp directory leak fixes (DONE 2026-12-23)

User report of ~4M leaked test dirs (`odf-*`, `df-*`, `df-child-log-*`,
`odf-pi-child-*` and `pi-sessions`) filling `/tmp` and the system disk.
Root causes verified against source and Pi v1.11.0/v1.8.0 sources;
`semgrep-*` files confirmed to be Semgrep 1.189.0's own `tempfile.NamedTemporaryFile`
cleanup on normal exit (left behind only when SIGKILLed mid-scan — out
of ODF scope per user).

- [x] 66.1 Pi specialist sessions in memory (`adapters/pi/index.ts`):
  dispatch passes `--no-session` instead of `--session-dir <scratch>`
  plus a marker file and `cleanupChildDir` (`finally` was skipped on SIGKILL, and
  tests that don't invoke disposal left dirs too). Child identity now
  comes from `--session-id` with `PI_CHILD_SESSION_PREFIX` (canonical
  UUID stays under 36 chars); `PI_CHILD_MARKER_FILE` fallback retained
  for non-empty session dirs only. Verified against Pi 1.11.0 `d9f5a45b3`
  and v1.8.0 sources (`--no-session` creates in-memory session manager,
  writes no session files); live Pi dispatch run still owed (noted in
  `docs/user/pi.md` and `docs/plans/08-notes.md`).
- [x] 66.2 Snapshot write never resurrects a deleted project root
  (`core/runtime-status.ts`): `writeRuntimeStatusInner` `stat`s the
  directory before `mkdir(..., { recursive: true })` and skips when the
  root is gone or not a directory. Closed the narrow race where a
  fire-and-forget `stampRuntimeStatus` passed the async `stat` check,
  then test cleanup `rmSync`ed the dir, then `mkdir(recursive)` recreated
  it with a `.dev-framework/` child after `afterEach`.
- [x] 66.3 DSH dispose drains runtime status writes (`adapters/dsh/index.ts`):
  `apply()` dispose returns `Promise<void>` (including broken-config
  early return), runs synchronous section/ownership cleanup first, then
  awaits `drainRuntimeStatusWrites` — matching OpenCode dispose and Pi
  `session_shutdown`.
- [x] 66.4 Test cleanups and regression tests: every temp-dir `afterEach`
  and `try/finally` that previously `rmSync`ed without draining now
  awaits `drainRuntimeStatusWrites()` first (`pi-adapter`, `dsh-adapter`
  incl. `odf-child-guard` `afterAll` and `try/finally` dispose, `child-sessions`
  `logDir` cleanup, `constitution-title`, `teardown`, `run-hooks`,
  `runtime-status`); `init-commands-registration` drains via dynamic
  import after `vi.resetModules()` so it hits the module instance the
  adapters used, and `await`s DSH disposers; `install-dsh` tracks all
  `mkdtemp` homes in `tempHomes` cleaned in `afterEach`. New fail-before
  tests: 2 non-resurrection cases in `runtime-status.test.ts`, Pi
  `--no-session` / zero `odf-pi-child-*` across all 5 dispatch outcomes,
  deterministic DSH dispose-drain test (using `trackSnapshotTask` and
  `setImmediate`). Failure-cascade guards in held-gate tests (`release()`
  and `allSettled` in `finally`, plus `bounded` waits). Full `npm run test`
  (1,869 tests) leaves 0 new `odf-*`/`df-*` names in `/tmp`. Four-reviewer
  battery clean (`pattern-guardian`, `style-enforcer`, `code-reviewer`
  final GROUNDED, `test-grounder` GROUNDED).

## Phase 67 — Manual verify write-through pass cache (plan 55, DONE 2026-12-28)

Plan: `docs/plans/55-verify-cache-write-through.md` (B′ option from plan 54 §4).

- [x] 67.1 `InspectionDeps.passCacheWriteOnly` skips only the idle cache-hit
  fast path in `inspectCompletion` while keeping fingerprint computation,
  post-run revalidation, and clean-pass store/clear rules.
- [x] 67.2 `verifyGate` optional 7th arg `sessionCache` (+ `sessionVerifyCache`
  helper): manual verify always runs gate commands live and never replays
  `passCache`; banks only a stable clean live pass for `evaluateCompletion`
  to reuse, clears on live failure per existing rules, and restores prior
  `passCache` on abort/cancel. Wired on DSH command + tool, OpenCode tool,
  and Pi command + tool when a live session holder matches; `tui.tsx` and
  unflagged callers unchanged.
- [x] 67.3 Tests in `tests/harness.test.ts` (`describe("passCache")`): 7 cases
  (5 red before implementation; 2 negative-control guards — edit invalidation
  and profile weakening — with an explicit non-null banked-key assertion on
  the weakening case so it proves a populated cache entry was refused).

## Phase 68 — Ignore shell-variable tokens in changed-file tracker (2026-12-28)

- [x] 68.1 `createChangedFileTracker().add` (`src/core/gate.ts`) rejects
  normalized leading unexpanded shell-variable paths (`$T/...`, `${T}.log`,
  `./$T/x` after normalization, `$1`, `$$`, `$?`) with no generation bump;
  `extractRedirectTargets` / `decideShellGuard` unchanged.
- [x] 68.2 Two regression tests in `tests/gate.test.ts` (both red before fix,
  covering direct `add` and `extractRedirectTargets` → `add` pipe).

## Phase 69 — DSH synchronous review fold and single-battery ownership (plan 56, 2026-12-28)

- [x] 69.0 Profile `sync-vcc-preset.mjs` `tool-subagent` override persists
  `allowedAgentPresets: ['odf-reviewer']` (with `agentPreset` unset) and
  regenerated `cordis.patch.yml` (script wrote timestamped backups).
  (Profile wiring superseded by Phase 72 / plan 58; historical record.)
- [x] 69.1 DSH review-blocks spawn the 3 specialists concurrently with
  `delivery: "caller"`, await `receipt.result` (10 min shared budget) inside
  `turn-stopping`, and fold findings into that single review-block steer.
  Reuse key pins only clean 3/3 rounds on live stable identities; incomplete,
  timed-out, silent, or missing-result kinds steer explicit inline-review
  lines; abort disposes children and steers nothing. Removed
  `SPECIALIST_NOTICE_RE`, pre-step notice scraping, `specialistFindings`,
  `dispatchedSpecialists`, `pendingSpecialist`, `trackSpecialist`, and
  `enteringMessageText`.
- [x] 69.2 `40-delegation.md` three-host harness rule (OpenCode subagent
  cadence unchanged; DSH manual `agent_preset: "odf-reviewer"` + `wait_agent`
  or ODF auto-dispatch as alternatives, never sequential on one diff; Pi
  synchronous settlement battery ownership; Pi never mentions `agent_preset`)
  and `peer-review` skill template host-branched step 2.
- [x] 69.3 Tests: 6 new synchronous-fold tests red before implementation;
  `dsh-adapter.test.ts` and `rules.test.ts` suites updated/green; full
  verification matrix run on final tree.

## Phase 70 — Live `dsh-tui` verification of plan 56 + per-kind fallback fix (DONE 2026-12-28)

- [x] 70.1 Profile `sync-vcc-preset.mjs` + regenerated `cordis.patch.yml`
  verified live on `dsh-tui` (`0.4.0-rc.1`, `kimi-coding/k3.2-flash` low):
  `subagent` schema `agent_preset` enum `["odf-reviewer"]` in `request/header`;
  root `bf385322` spawned child `4928e967` with header
  `agentPreset: "odf-reviewer"` via `agent_preset` call and got `CHILD_OK`.
  (Allowlist wiring source superseded by Phase 72 / plan 58; parameter proof stands.)
- [x] 70.2 Synchronous caller-delivery fold verified live: Probe 2b root
  `56f59609-ff45-4716-a4c2-ad1746e1abf2` received one block 1 steer 55 ms after
  the last child `turn/end` with three distinct role bodies and `(session ...)`
  tags, 0 `subagent-settled` notices, wrote `review.md` with real child UUIDs,
  and completed `turn/end` cleanly.
- [x] 70.3 Fixed pre-existing plan-26 single-pattern-guardian fallback brief
  (`SPECIALIST_FALLBACK_BRIEFS[kind]` map) and added `(session <childId>)` on
  clean folded lines; two tests red before fix and green after. Full matrix on
  final tree: `check`/`lint:md`/`lint:dup`/`typecheck`/`test`/`build`/`bench` all
  exit 0 (`test`: 1,578 core + 312 attribution). `code-reviewer` pass clean
  (see `.dev-framework/review.md`).

## Phase 71 — OpenCode `/btw` side-thread duty boundary (plan 57, APPROVED 2026-12-31)

- [x] 71.1 Plan 57 promoted PROPOSAL → APPROVED with user sign-off after
  OpenCode v2.7.0 (`12b55fa5d9`) shipped `Session.createSide` (`7fafc0befc`).
  Ladder 1 absent on `SessionDomain`; ladder 3 rejected (verbatim fork copy of
  notice + compaction bounding). Ladder 2 REST route verified read-only, but
  my initial loopback HTTP + `service*.json` password transport was an
  **unapproved deviation**: user rejected plugin self-HTTP (2026-12-31) and
  chose **in-process `context`-hook `handoff` tool-marker detection** (same
  SQLite `store.sideParent` flag, zero HTTP/files/passwords). HTTP code
  removed.
- [x] 71.2 `core/registry.ts`: purely additive synchronous
  `primeChildSessionDutyExempt(sessionID)` — bumps `childSessionWalkGen` and
  writes `{ isChild: true, depth: 1 }` into `childSessionCache` (no-op for
  empty ID or already-`isChild` entries). Never joins `childSessionInFlight`,
  overwrites pre-priming cached negatives, and blocks straggler pre-priming
  walks from committing over the primed entry via the existing gen check.
  `SessionParentInfo`, `walkChildSession`, and `resolveChildSession` are
  byte-identical to HEAD (earlier `dutyExempt`/`cacheable` hints removed
  after blind review found the in-flight join race and the uncached
  manual-fork walk cost of `cacheable: false`).
- [x] 71.3 `adapters/opencode/side-session.ts` exports pure zero-I/O
  `hasSideThreadToolsMarker(messages)` matching system `Message.tools`
  `tools.add` array entries named `handoff` (core synthesizes that message
  per primary step when `store.sideParent` is non-null AND policy does not
  deny `handoff`; never persisted so never fork-copied; re-emitted at
  `ownStart` = 0 after compaction). Existing `context` hook in
  `adapters/opencode/index.ts` (after `off` early return) calls
  `primeChildSessionDutyExempt` synchronously on positive marker (zero
  `await`/`session.get`/`fetch`). `childSessionGetter` and all 4
  `resolveChildSession` sites are byte-identical to HEAD; manual forks keep
  1 `session.get` per lifetime. Guardrails/constitution/pre-flight unchanged;
  `@opencode/plugin` pin and `package-lock.json` unchanged. Known v2.7.0
  limitation documented and pinned: when permission policy denies `handoff`
  (`handoff: "deny"`, `tools.handoff: false`, wildcard-deny rules) or a
  `tool.transform` removes it, no marker is emitted and those side threads
  stay duty-bound for life rather than risking manual-fork exemption.
- [x] 71.4 Tests red before / green after + mutation audit on final minimal
  tests (Node v24.22.3, vitest 4.1.10, 2026-12-31; scratch under
  `/tmp/opencode/final-verify/`): unmutated control exit 0 (72/72 across 4
  files). Unmodified HEAD `registry.ts` + `index.ts` exit 1 with 19 failed /
  53 passed of 72: `btw-side-duty` 13 failed / 6 passed (12 `AssertionError`
  plus 1 bounded `waitFor` timeout on idle-net skip log; 6 passes are new
  non-regression guards), `child-sessions` 6 failed / 32 passed (6 new
  `primeChildSessionDutyExempt` unit tests failing by `TypeError` on missing
  HEAD export, 32 pre-existing all pass), `side-session` 12/12 pass with
  new pure file on disk, `registry.test` 3/3 pass. 12/12 targeted mutants
  killed with real test failures (blind-grounding M1–M5 and M10 plus
  gen-bump, cache-overwrite, constant-false, notice-metadata, eviction, and
  early-return mutants); M6–M9 targeted reverted code that no longer
  exists. Hermetic `host` runner and `afterEach` global `fetch` guard
  asserted never called — zero real tools or models.
- [x] 71.5 Review batteries + full verification matrix complete
  (2026-12-31): blind review round (3 fresh sessions blind to `review.md`
  and plan rationale — robustness 0 Blocking / 2 Should-fix, efficiency 1
  hot-path Should-fix, grounding NOT GROUNDED) drove the minimal
  `primeChildSessionDutyExempt` redesign and policy-deny docs/tests.
  Post-fix battery on frozen tree: blind robustness follow-up 0 Blocking /
  0 Should-fix (independent Bun repros), blind efficiency follow-up CLEAN
  (manual forks 1 `session.get` lifetime in `off` and `standard`, priming
  0 B steady-state), blind grounding re-audit GROUNDED (HEAD 12
  `AssertionError` + 1 `waitFor` Error + 6 `TypeError`; P3 gen-bump mutant
  killed by both P3 tests; `session.deleted` post-eviction D1 proven),
  `pattern-guardian` 0 product findings (brain-index line fixed),
  `style-enforcer` TS/lint clean (2 doc line refs fixed). Final 7-point
  matrix `/tmp/opencode/final-matrix-*.log` (after raising `duringPerm` race
  ceiling to 2,000 ms and fixing doc line refs) all exit 0 (`test`: 1,616
  core + 312 attribution, `lint:md`: 0 issues). Final fresh review artifact
  and `dev_framework_verify` run after these memory/plan updates.

## Phase 72 — `df install-dsh` owns DSH reviewer allowlist (plan 58, 2027-01-01)

- [x] 72.1 `install-dsh.ts`: default-on `withReviewerAllowlist` (opt-out
  `--no-reviewer-allowlist` / `withReviewerAllowlist: false`) emits 3
  `preset-patch` rows for `standard`/`ptc`/`cordis` inside the managed `- insert:`
  list on `dsh-tui` profiles with `agentPresets`; wholesale-safe stock config
  merge + deduplicated `allowedAgentPresets` union; `agentPreset` never added
  (skip+warn if user config sets it); `yaml` `!!js` custom tag with
  `logLevel: "silent"` (no parse warnings); `buildManagedBlock` 2-arg output
  byte-identical; normal and `bundleMode` branches use the same entry builder.
- [x] 72.2 10 new tests in `tests/install-dsh.test.ts` (4 red on pre-change code
  plus 4 review-driven regression tests red before hardening; 22/22 green after);
  hardened to ignore ODF's own `odf-subagent-preset-*` rows on rerun and disabled
  rows, merge only clean `exitCode === 0` stdout (skip rows + loud warning on
  `dsh-tui` parse/exit failure rather than stock-only clobber), skip+warn on
  non-array `allowedAgentPresets`, and round-trip `!!js` via `parseDocument` +
  custom `identify`/`stringify` tag. Full matrix green on Node v24.22.3 (`check`,
  `lint:md`, `lint:dup`, `typecheck`, `test` = 1,678 core + 312 attribution,
  `build`, `bench --no-build`). Review battery: pattern-guardian and
  style-enforcer clean (1 doc notation fixed); code-reviewer 1 Blocking +
  3 Should-fix findings all fixed and covered by the new tests.
- [x] 72.3 Docs updated: plan 58, plan 56 Part 0, plan 54 status/table,
  `docs/user/dsh.md`, brain spec `specs/dsh-reviewer-allowlist.md`.
- [x] 72.4 Live `dsh-tui` migration verified on DSH `0.4.0-rc.2` / `dsh-tui`
  `0.22.2` (2027-01-01): backup taken, `installDshProfile` applied with unchanged
  local `distFile` entry, legacy `subagent-odf-preset-*` rows removed after
  composition check, fresh PTY session `ee97b22e-99bd-4299-a425-29dad764c9c4`
  exposed `agent_preset` enum `["odf-reviewer"]` and spawned child
  `d856d9f7-b98c-49a7-a28c-1ed440e14943` with `agentPreset: "odf-reviewer"`
  (`.dev-framework/live-tui-probe/probe-allowlist-report.json`); rerun returned
  `changed: false`.

## Phase 73 — DSH post-execute pass reports ride inline on tool result content (2027-01-01)

- [x] 73.1 User-approved Option 1 (after session `ba7ae73c-98e1-402e-a5f2-dcb66de3abf2`
  showed DSH batches `additionalContexts` into end-of-step bursts of duplicate
  `source.kind: user` `[odf post-execute]` user messages/bubbles): replaced the
  routine-report `additionalContexts` branch in `adapters/dsh/index.ts` with pure
  `appendPostExecuteReports` (appends `[odf post-execute]\n...` to trailing text
  block or a new text block on `decision.content ?? result.content`; leaves
  downstream `value`/`block` decisions and `additionalContexts` untouched; never
  mutates frozen result blocks). Lint `block` feedback path unchanged. Types
  `DshContentBlock` + optional `DshToolResult.content` + typed accept `content`.
- [x] 73.2 Tests: 12 red on pre-change code (`/tmp/opencode/fail-before.log`:
  12 failed, 154 passed, `npm error code 1`; one title still pre-rename in log
  header, assertion bodies/line numbers match new tests), 166/166 green after
  initial change, then 168/168 green after adding 2 review-suggested
  micro-branch tests (`/tmp/opencode/final-postexec-2/test.log`,
  `tests/dsh-adapter.test.ts`). Added regression coverage for non-mutation of
  `Object.freeze` content blocks, non-text trailing block fallback, downstream
  `content` replacement base (incl. empty `content: []` not falling back to
  `result.content`), empty `reports` pass-through by reference (still tracks),
  tracking assertion on format-then-lint test, downstream `value` decisions
  (incl. own `value: undefined`) untouched (no `content`+`value` TypeError),
  downstream `block` decisions untouched, and `additionalContexts` omitted on
  all pass/advisory/infra/drain report paths. Independent `test-grounder`
  non-destructive vitest mutations killed 6/6 mutants (drop `value` guard,
  mutate frozen block/array in place, revert to `additionalContexts` — same 12
  red, ignore `decision.content` base, never merge trailing text).
- [x] 73.3 Live `dsh-tui` probe on DSH `0.4.0-rc.2` (2027-01-01, model
  `kimi-coding/k3.2-flash` `reasoningEffort: low`): root session
  `955cfd06-5fbe-40f2-be7c-c75a9bf1cc7e` in `/tmp/odf-postexec-ws-1798797975` —
  two parallel `write` calls each carried their own file's inline
  `format passed` + `lint passed` in `tool/result` `message.content` (seqs 21, 23),
  **0** `[odf post-execute]` `user/message` events (verified directly on
  `zstd -dc` session log by `test-grounder`: only seqs 21 and 23 in the entire
  30-event log contain `[odf post-execute]`), `turn/end` `completed`
  (receipt `.dev-framework/live-tui-probe/probe-postexec-inline-report.json`).
- [x] 73.4 Full verification matrix on final post-review tree, Node v24.22.3,
  run sequentially with exit codes recorded in
  `/tmp/opencode/final-postexec-2/exit-codes.txt` — all 8 = 0:
  `check:fix`, `check` (4 pre-existing warnings in untouched files, none in
  changed files), `lint:md` (165 files, 0 issues), `lint:dup` (0 clones in both
  packages), `typecheck`, `test` (1,684 core + 312 attribution), `build`
  (`swapped in a verified dist/` + `verify:dist` import-clean), `bench --no-build`
  (only S7 alert-only wall warning). Note: `test-grounder`'s own concurrent
  `npm run test` hit 19 timeout/cleanup flakes under external host load
  (`vcc-brain-helper` indexing, load >11) and its clean solo re-run exited 0
  (1,682 + 312 at that time, before the 2 review tests landed). Brain specs
  (`specs/dsh-post-execute-reports.md`, `specs/dsh-completion-gate.md`, catalog,
  index) and docs (`docs/user/dsh.md`, `docs/plans/08-notes.md`, plan 54) updated
  before `review.md`.
- [x] 73.5 OpenCode review battery performed via subagents on this diff and all
  findings resolved before final matrix re-run and `review.md`:
  `pattern-guardian` (`ses_d2f4325afffew8sxXl1xye8xZ7`: 1 Should-fix — spec
  present-tense old rule — fixed; otherwise pattern-consistent),
  `style-enforcer` (`ses_d2f4325a9ffeyA5forWLR8cO3i`: 0 blocking/should-fix,
  1 Note — missing tracking assertion — applied),
  `code-reviewer` (`ses_d2f4325a8ffep12pvGRwYtJrSa`: 0 issues; 2 micro-branch
  test suggestions applied), `test-grounder` (`ses_d2f4325a7ffeQxmSHyQqTxmsUd`:
  GROUNDED; 4 minor doc wording imprecisions — bench alert set, historical exit
  codes, fail-before title note, `additionalContexts` splice timing — all
  corrected above/in `08-notes.md`).
