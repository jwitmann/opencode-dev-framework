# Restart Brief

Use this file to get back up to speed in a new session.

## Project identity

- **Name:** `opencode-dev-framework`
- **Local path:** `~/opencode-dev-framework`
- **GitHub repo:** `github.com/jwitmann/opencode-dev-framework` (push the local repo when ready)
- **npm package:** `opencode-dev-framework`
- **License:** MIT
- **Inspiration:** `anticomputer/dev-framework` (command-hook engine for Copilot CLI, Claude Code, and Codex CLI). This is an independent implementation supporting OpenCode and DSH, with Pi as the active in-process adapter candidate.

## What this project does

It is an AI-agent enforcement framework with one shared core and adapters for
OpenCode and DSH; the Pi adapter is planned in `29-pi-adapter.md`:

- Injects constitution/rules into context (bundled, local override, or explicit `rules`).
- Guards protected paths and dangerous commands.
- Formats and lints edited files, with optional `pre-commit` delegation.
- Runs a completion gate (tests / type-check / lint) when the session goes idle.
- Wraps whole tasks as verified goals (`/df-goal`) with a tool-result
  evidence contract.

On OpenCode the gate continues the turn via `synthetic` at the would-go-idle
boundary (`session.hook("experimental.idle")`, same execution) up to
`gate.max_blocks` times, with an `event.subscribe` idle net for skipped
boundaries. On DSH the same verdict blocks termination pre-terminal and steers
required work into the same turn. Both are bounded continuations, not vetoes.
Deleted tracked files never fail it (lint skips ghosts, typecheck still
runs — a deletion can break dependents).

## Key decisions already made

1. One shared core supports OpenCode and DSH; Pi is the active in-process candidate under plan 29. Command-hook hosts route to `anticomputer/dev-framework`.
2. Primary config: `.dev-framework.yml`; legacy `.opencode-dev-framework.yml` remains a read fallback.
3. Framework-private home: `.dev-framework/`; legacy `.opencode/opencode-dev-framework/` remains a read fallback.
4. The npm package exposes host adapters through `package.json` exports and host-specific manifests; Pi will use `pi.extensions` if plan 29 succeeds.
5. No upstream assumption for `anticomputer/dev-framework`; useful ODF policy/evidence features may be ported there instead of adding command-hook hosts to ODF.

## Where to start next session

The implementation plan is complete through the existing OpenCode/DSH work;
`v1.13.2` is on npm. The active next unit is the **Pi adapter evidence spike and
implementation plan** in [`29-pi-adapter.md`](29-pi-adapter.md):

1. Read that plan first, then `05-implementation-checklist.md` for its current
   execution state and `08-notes.md` for existing tripwires.
2. Begin with the baseline matrix and Slice 0. Do not write product code before
   the spike proves Pi's tool and settlement seams.
3. `01-master-plan.md`, `03-config-spec.md`, and `02-architecture.md` remain
   historical background; current user behavior lives in `docs/user/`.

## Mandatory validation before any commit

- `npm run check` (fix with `check:fix`), `npm run lint:md`,
  `npm run typecheck`, `npm run test`, and `npm run build` with `dist/`
  produced — or the release script's matrix when the user deliberately cuts a
  release.

## Mandatory validation before any release

- `npm test` passes.
- `npm run lint` passes.
- `npm run build` produces `dist/`.
- GitHub Actions CI passes on the PR.
- npm OIDC trusted publishing is configured for the repo (no token secret).

## Contacts / references

- OpenCode plugin docs: <https://opencode.ai/docs/plugins>
- Pi extension docs: <https://pi.dev/docs/latest/extensions>
- Pi package docs: <https://pi.dev/docs/latest/packages>
- OpenCode permissions docs: <https://opencode.ai/docs/permissions>
- OpenCode formatters docs: <https://opencode.ai/docs/formatters>
- Original inspiration: <https://github.com/anticomputer/dev-framework>
