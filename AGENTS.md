# AGENTS.md — opencode-dev-framework

Context file for AI agents working on the `opencode-dev-framework` project.

## Project purpose

`opencode-dev-framework` is an OpenCode plugin that enforces project-specific quality gates during AI coding sessions. It is inspired by `anticomputer/dev-framework` but is an independent, OpenCode-native implementation.

The plugin provides:

- Constitution / rule injection per model request (`session.hook("context")`), with local override and
  style-guide auto-discovery.
- Protected-path guardrails and dangerous-command blocking (`tool.hook("execute.before")`).
- Per-edit lint feedback on `tool.hook("execute.after")` (covering `edit`/`write`/`patch`, with optional `pre-commit` delegation; OpenCode `filesystem.changed` is only a narrow best-effort fallback).
- Review freshness by content identity (`readReviewAssessment` records a fresh review's content with its covered files in `.dev-framework/review-freshness.json`; metadata-only touches by gate commands do not stale it).
- A completion gate (tests / type-check / lint) that runs at the would-go-idle
  boundary (`session.hook("experimental.idle")`, same execution via
  `session.synthetic`; defers while the session's own `background` subagent/
  codemode jobs run) with an `event.subscribe` net on real `session.execution.succeeded`
  for settled boundaries where the hook admitted nothing — on failure inside
  `gate.max_blocks`, admits a continuation (`synthetic` in the hook; `synthetic`
  then `prompt` fallback in the net).

There is no synchronous pre-stop veto — the gate continues the turn via
`synthetic` at the idle boundary (same execution), with the event net as
fallback for settled completions the hook left unstamped. User interruption
(`session.execution.interrupted`) aborts an in-flight gate and never re-prompts.
`gate.max_blocks` is plugin-owned (no core 3-cap).
See `docs/plans/12-idle-hook-cutover.md` and `docs/plans/04-hook-mapping.md`.

## Tech stack

- **Language:** TypeScript
- **Runtime target:** Bun (OpenCode uses Bun to load plugins; V2 `tui.tsx` via Solid)
- **Development runtime:** Node.js v22 + npm (Bun is not installed on this box)
- **Package manager:** npm for development; npm publishing
- **Build output:** `dist/`
- **Test runner:** vitest
- **Formatter & Linter:** Biome (dev dependency)
- **Markdown linter:** markdownlint-cli2
- **Plugin API:** `@opencode/plugin` `^2` (`@opencode/plugin/tui` for TUI, `solid-js` peer)

## Linting and formatting

We enforce code style automatically. The exact tools are configured in `package.json`, but the interface is:

```bash
# Check formatting, lint, and import organization (all three in one).
# The switch from `lint` to `check` is what enforces organization —
# `organizeImports` is pinned explicitly on in biome.json but Biome
# defaults it on already.
npm run check

# Fix all of the above where auto-fixable
npm run check:fix

# Check formatting only
npm run format:check

# Fix formatting
npm run format:fix

# Check TypeScript lint only
npm run lint

# Fix TypeScript lint where auto-fixable
npm run lint:fix

# Check Markdown lint
npm run lint:md

# Check for code duplication (jscpd, min 150 tokens, zero tolerance on src/)
npm run lint:dup
```

Before finishing any change:

1. Run `npm run check`. If it fails, run `npm run check:fix`.
2. Run `npm run lint:md` on any Markdown files you changed.
3. Re-run `npm run check` and `npm run lint:md` to confirm everything is clean.
4. Verify efficiently: iterate with the narrowest scoped command (single test
   file); one full gate run per finished change batch, saved to a log and
   reused for every view (`check > /tmp/gate.log`, then `grep` the log).
   Docs-only batches (`*.md` only per `git status --short`) need `lint:md`
   only. A re-run is owed only after a further product edit — never for a new
   view of the same unchanged tree. Inspect with `grep`/`read`, not `bash`
   `grep -n`/`sed -n` pipelines; `bash` runs scripts, it does not read files.
5. Do not suppress lint warnings without a comment explaining why.
6. Read exit codes from the command itself, never downstream of a pipe
   (`cmd 2>&1 | tail; echo $?` measures `tail`, which is always 0 —
   this exact mistake once reported a failing check as green).
   Redirect to a file or use `set -o pipefail` when truncating output.

If you add a new file, make sure it is covered by the `biome.json` `files.includes` glob.

## Build / test / validate

Run these before finishing any change:

```bash
npm install
npm run check
npm run lint:md
npm run lint:dup
npm run typecheck
npm run test
npm run build
npm run bench --workspace opencode-dev-framework -- --no-build
```

OpenCode loads the plugin via Bun at runtime, but all development and CI on this box use npm/Node. Keep the code Bun-compatible: avoid Node-only APIs and prefer standard ESM imports.

## Conventions

- Keep the plugin lightweight. Avoid heavy runtime dependencies.
- Prefer explicit types. Use Zod for config validation.
- Use a stubbed `HostContext` in unit tests; do not shell out to real tools in tests.
- Match behavior across profiles (`off`, `advisory`, `standard`, `strict`) consistently.
- When in doubt, document the limitation in `docs/plans/08-notes.md`.

## Important rules

### Do

- Update `.vcc-brain/` (index, catalog, specs), `docs/plans/05-implementation-checklist.md`, and other memory/plan notes **before** writing `.dev-framework/review.md` and running the final review battery or `dev_framework_verify`. After `review.md` is written, do not touch tracked memory files, so content-identity freshness does not stale a fresh review. (`.vcc-brain/**` is also in `gate.ignore` locally; this ordering keeps `review.md` accurate for non-ignored notes too.)
- Run `npm run test` after any code change.
- Run `npm run build` and verify `dist/` is produced.
- Update tests when adding or changing behavior.
- Update `docs/plans/05-implementation-checklist.md` when a task is done.
- Keep `README.md` accurate with install/config instructions.
- Keep `AGENTS.md` and the plan docs in `docs/plans/` accurate as the project
  evolves.
- Prefer real YAML/JSON for `.dev-framework.yml`; the legacy `.opencode-dev-framework.yml` name is still read as a fallback.

### Don't

- Don't rewrite `opencode.json` automatically from the plugin.
- Don't ship domain rules or impose opinions about the user's code. The
  plugin enforces the project's declared duties and holds opinions only
  about loop integrity: a feature that needs judgment about what user
  code should look like does not belong here.
- Don't change default behavior: every addition is opt-in and inert
  unless configured. Standalone use with default config behaves exactly
  as today — adoption is a single setting, never new required setup.
- Don't let budgets manufacture passes: correctness prevails over effort
  limits. A check that cannot complete in budget (timeout, exhausted
  retries, killed command) fails closed — block or stand down loudly,
  never silent green. Budgets bound effort; they never decide verdicts.
- Don't claim the completion gate can hard-block OpenCode from finishing.
  The gate continues the turn via `synthetic` at the idle boundary (same
  execution), bounded by `gate.max_blocks` (plugin-owned, no core 3-cap) —
  it is a **bounded continuation**, not a veto, and the user can still close
  the session. The `event.subscribe` net listens on real `session.execution.succeeded`
  (OpenCode v2 never publishes `session.idle`/`session.status` on its bus) for settled
  boundaries the hook left unstamped, never after user interruption (see `/df-status`
  `Continuation (idle)`). The
  **pre-flight** gate, by contrast, genuinely hard-blocks: it denies edit
  tools in `tool.execute.before` before the edit lands.
- Don't add heavy dependencies without discussing.
- Don't commit `dist/`, `node_modules/`, or lockfiles unless intentionally releasing.
- **Never engage `anomalyco/opencode` upstream.** Do not open issues, open
  or update PRs (from any fork), post comments/replies, request reopens,
  add reactions, or cross-link from anywhere that pings them (user decision
  2026-12-24). Do not revive `experimental.stopping` (#60461 / #54487).
  Reading public issues/PRs/source for diagnosis is fine; never write to
  them. Only an explicit instruction from the user in chat overrides this.
- **Never push to remote.** Commit changes locally only. Pushing releases or changes is a deliberate user action, not an agent action.

## Project layout

```text
opencode-dev-framework/          # npm-workspaces monorepo (plan 42)
├── packages/odf-core/          # Pure ODF (published as `opencode-dev-framework`)
│   ├── src/
│   │   ├── core/               # Harness-agnostic shared core (no host imports)
│   │   │   ├── block-store.ts  # Persistent gate block counts (StorageLike inlined)
│   │   │   ├── command-utils.ts# Shared command parsing helpers
│   │   │   ├── config.ts       # Config loader
│   │   │   ├── detect.ts       # Project language/tooling auto-detection
│   │   │   ├── edit-drain.ts   # Final-content trailing lint drain
│   │   │   ├── format-status.ts# Shared status renderer
│   │   │   ├── gate.ts         # Completion gate
│   │   │   ├── harness.ts      # Pre/post-flight harness (verdict runner)
│   │   │   ├── host.ts         # RunCommand abstraction
│   │   │   ├── lint.ts         # Per-edit lint + format runners
│   │   │   ├── runtime-status.ts# Ordered runtime snapshots + stale-write cleanup
│   │   │   ├── protect.ts      # Guardrail logic (+ `decideFileGuard`/`decideShellGuard` seam)
│   │   │   ├── run-hooks.ts    # Shared HookState + per-edit/gate flows
│   │   │   └── …               # commands, rules, registry, logger, types, …
│   │   ├── adapters/
│   │   │   ├── opencode/       # OpenCode registration (Plugin.define, thin)
│   │   │   │   ├── index.ts    # Plugin entry point (package main)
│   │   │   │   └── location-state.ts # Per-Location HookState + project-root resolution
│   │   │   ├── dsh/            # DSH Cordis wiring over core (plan 25)
│   │   │       ├── index.ts    # apply(ctx): pre/post-execute, turn-stopping
│   │   │       └── extract.ts  # DSH envelope → core guard inputs (pure)
│   │   │   └── pi/             # Pi extension factory over core (plan 29)
│   │   │       ├── index.ts    # default extension factory + Pi registration
│   │   │       └── extract.ts  # Pi-envelope → core guard inputs (pure)
│   │   ├── tui.tsx             # TUI plugin (Plugin.define via @opencode/plugin/tui, slot+keymap.layer)
│   │   ├── bin/df              # df init / profile / status / doctor / version / install-dsh CLI
│   │   ├── templates/          # Project scaffolding templates (.opencode/ inside)
│   │   ├── rules/              # Bundled constitution (numbered, loaded sorted)
│   │   └── tests/              # Core unit tests
│   └── package.json            # name `opencode-dev-framework` (version lives in package.json and v* tags)
├── packages/odf-attribution/      # Attribution companion (published as `opencode-dev-framework-attribution`)
│   ├── src/
│   │   ├── index.ts            # Hookless plugin entry (registers translators)
│   │   ├── register.ts         # Translator + evaluator + init-flow registration
│   │   ├── evaluator.ts        # Gate-time attribution evaluator (producer → blame → split)
│   │   ├── scanners/           # sarif / semgrep-json / eslint-json / tsc translators (+ formats.ts keys, incl. sanitized variants)
│   │   ├── adapters/           # Host registration adapters (dsh, pi)
│   │   └── init/               # Producer init flows (semgrep/tsc/eslint/manual) + shared skeleton
│   ├── tests/                  # Translator + seam + build-artifact smoke tests
│   ├── docs/                   # Producer recipe + Semgrep gate and error-enforcement docs
│   └── package.json            # name `opencode-dev-framework-attribution` (version lives in package.json and odf-attribution-v* tags)
├── examples/               # Example project configs (repo root, not shipped)
│   ├── go-service/
│   ├── node-service/
│   ├── python-service/
│   └── hardening/
├── docs/plans/             # Numbered implementation plans (00–57) and living notes
│   ├── 00-restart-brief.md
│   ├── 01-master-plan.md
│   ├── 02-architecture.md
│   ├── 03-config-spec.md
│   ├── 04-hook-mapping.md
│   ├── 05-implementation-checklist.md
│   ├── 06-testing-strategy.md
│   ├── 07-publishing.md
│   ├── 08-notes.md         # Living notes and incident log
│   └── …                   # Plans 09–57
├── package.json
├── tsconfig.base.json
└── README.md
```

## Committing

- Commit work locally when a logical unit is complete and all validation passes.
- **Never push to remote.** The user controls when and if anything is published.
- Use clear, concise commit messages. Prefer present tense and describe what the change does.

Example:

```bash
git add packages/odf-core/src/core/config.ts packages/odf-core/tests/config.test.ts
git commit -m "feat: add config loader with .dev-framework.yml fallback"
```

## Planning docs

The authoritative plan lives in `docs/plans/`. Start any new session with `docs/plans/00-restart-brief.md`, then read the relevant detailed doc for the area you are changing.

Plans come in two kinds — mark the kind and status (`PROPOSAL`,
`APPROVED`, `SUPERSEDED`) at the top of the doc. A thinking/direction
plan explores options, open questions, and parked candidates; it evolves
freely. A detailed implementation plan, once approved, is gospel: follow
it exactly, justify any deviation in the review artifact, and confirm
material deviations with the user before proceeding.

## Restart brief

If you are resuming work:

1. Read `docs/plans/00-restart-brief.md`.
2. Read `docs/plans/05-implementation-checklist.md` to see what is done.
3. Pick the next unchecked item.
4. Run `npm run test` frequently.
