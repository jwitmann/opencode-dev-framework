# Plan 42 — Two-package split (odf-core + odf-semgrep)

Kind: detailed implementation plan (DRAFT — awaiting user approval;
not gospel until approved). Direction ordered by user 2026-12-11
(plan 36, Phase 2 packaging note): the two-package layout lands now;
new semgrep work (recipes polish, companion README, span bridge)
stays parked. Details what moves, what stays generic, and the
tooling migration. Plan 41 stays the implementation reference for
the attribution behavior itself — this plan only re-homes it.

## Status

DRAFT 2026-12-11. No implementation until sign-off.

## Goal

`packages/odf-core` (pure ODF, published as `opencode-dev-framework`,
version unchanged) and `packages/odf-semgrep` (published as
`opencode-dev-framework-semgrep`, new) from one npm-workspaces tree.
The seam: core owns attribution ports + SARIF + split + blame and
never names a scanner; every semgrep-related artifact lives on the
companion side. Users who want finding enforcement install and list
both plugins; everyone else sees no change.

## Non-goals

- No behavior change: the split is relocation + packaging. All
  1263 tests keep passing, per package.
- No companion README beyond the npm-required minimum (parked with
  the rest of the semgrep communication work).
- No release, no version bumps (release/tagging stays a deliberate
  user action per repo rules).
- No new features, no span bridge, no recipe changes beyond moving
  semgrep-specific docs to the companion side.

## What moves to the companion (everything semgrep)

- `src/scanners/` (whole directory) →
  `packages/odf-semgrep/src/scanners/`. The only scanner code in the
  tree today is semgrep; the companion is the scanner side, full stop.
- The SARIF translator (`parseSarif` + `SARIF_FORMAT` in
  `src/core/attribution.ts`) → companion alongside it. Rationale
  (user, 2026-12-11): core carries no parser its base config never
  uses — the registry ships empty, translators are all
  companion-provided. SARIF is generic, but its only consumer is
  scanner-side; if a second scanner arrives, its home gets
  revisited then, not now.
- Semgrep + SARIF translator unit tests → companion suite (split out
  of `tests/attribution.test.ts`; core keeps registry mechanics
  tests — register/unknown-format/empty — plus split, blame, and
  harness integration tests, which stub SARIF-shaped input through
  a test-registered translator, never the moved one).
- The three adapter side-effect imports (`../../scanners/semgrep.js`)
  are DELETED from core adapter entries. Registration moves to the
  companion entry point (below) — core adapter entries must not name
  the companion, mirroring the core-must-not-name-scanners rule in
  the other direction.
- Semgrep-specific docs move to the companion side:
  `docs/user/sessions/semgrep-baseline-gate.md` and the Semgrep
  recipe section of `docs/user/custom-checks.md` (custom-checks
  keeps a one-line pointer to the companion). The tier/positioning
  notes stay in core docs (they describe the fork, not the tool).
- The worked session's scratch fixture stays `/tmp`-only (nothing
  to move; already uncommitted by design).

## What stays generic in core

- `src/core/attribution.ts`: the translator *registry* (empty by
  default — no built-in formats), the `Finding` shape, the split
  rule, the git blame runner, the notice builder. Plus the harness
  attribution block, the gate `attribution` check step,
  `gate.attribution` config (producer/format are tool-agnostic —
  keys, not values), `sessionStartedAt` plumbing,
  `ATTRIBUTION_STEP_NAME`.
- `df baseline` (Feature A) stays core — decided 2026-12-11, not
  revisited: it operates on gate check identities (lint/test), not
  scanner findings, and its primary use (lint debt) needs no
  scanner installed. Moving it companion-side would strip a loop
  feature from pure ODF. Same family as the foreign-dirty notice
  and standdown memory: it answers "should this failure block?"
  without interpreting what the failure means.
- Core behavior without the companion is unchanged and complete:
  with no translators registered every format fails closed
  ("unknown findings format" → block on the gate's original
  merits), which is the documented degraded posture — and pure ODF
  never enables the feature at all, so nothing is carried for
  nothing.

## Companion entry (plugin loading — verify first)

- `packages/odf-semgrep/src/index.ts`: imports the core registry
  plus `./semgrep.js` for registration side effects, default-exports
  a minimal hookless OpenCode plugin definition.
- FIRST STEP of implementation is a load spike: prove the hookless
  companion loads under OpenCode (dev install, `opencode` boot log
  shows both plugins, `semgrep-json` resolves). Fallback, recorded
  now: if a hookless stub does not load cleanly, the companion
  documents a one-line re-export the user adds to their own
  opencode plugin list instead of a standalone entry — same seam,
  no core change either way.

## Tooling migration

- Root `package.json`: `private: true`, `workspaces: ["packages/*"]`;
  root scripts become aggregators (`npm --workspaces` / `--workspace`).
- `packages/odf-core/package.json`: keeps name
  `opencode-dev-framework`, version `1.19.0`, description,
  keywords, `files`, `bin`, `dsh`/`pi` blocks, all current
  dependencies; scripts unchanged (build/typecheck/test/lint…).
- `packages/odf-semgrep/package.json`: name
  `opencode-dev-framework-semgrep`, version `0.1.0`, dependency on
  `opencode-dev-framework: "workspace:^1.19.0"` (+ `@opencode/plugin`
  peer if the stub needs it — spike decides); minimal test/build
  scripts mirroring core.
- `tsconfig`: per-package configs extending a root base; companion
  tests alias core to source (vitest `alias`), production resolves
  the built core via the workspace symlink (core `dist` built first —
  companion `pretest`/`prebuild` depends on it, same pattern as
  today's root `pretest`).
- `biome.json`, `markdownlint`, `jscpd`: scope extended to
  `packages/*` (dup gate keeps its zero-tolerance on core; companion
  inherits the same bar).
- `tests/seams.test.ts` → rewritten per package: core suite asserts
  no `scanners` imports anywhere in core `src`; companion suite
  asserts its `src` imports only core/node/relative. Adapter
  registration assertions move to the companion side (its entry is
  the registration point).
- CI workflows + `scripts/release.sh`: run per-package gates
  (`test`, `check`, `typecheck`, `build` in each workspace);
  release script gains a package argument, defaulting to core.
  `bin/df`, `tui.tsx`, `templates/`, `rules/`, installer stay core.
- Root `README.md`: becomes the editions fork (pure ODF vs ODF
  with Semgrep — the communication shape from plan 36), linking to
  per-package READMEs. Core README keeps today's content minus the
  scanner recipe (replaced by the companion pointer).

## Verification before done

Per-package `npm run check`, `lint:md`, `lint:dup`, `typecheck`,
`test`, `build`, all green; root aggregator green; load spike
evidence (boot log showing both plugins + `semgrep-json` resolution);
fresh `.dev-framework/review.md`; reviewer battery on the moved
diff (pattern-guardian: seam intact across the move; code-reviewer:
no behavior drift in moved code; style-enforcer: conventions hold
in new layout). Translator/harness tests must pass unmodified in
behavior — moves only, except the seams-test rewrite and import
path updates.

## Open items for sign-off

1. Companion package name `opencode-dev-framework-semgrep` —
   confirm or rename.
2. Companion version `0.1.0` (new product line) vs `1.19.0`
   (lockstep) — confirm.
3. Docs placement: semgrep recipe + worked session move to
   companion docs now, vs stay in core docs with pointers until
   the companion README lands — confirm the move.
4. Root README as editions fork in this change, vs core README
   untouched until release — confirm.
