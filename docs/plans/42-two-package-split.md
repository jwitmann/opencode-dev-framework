# Plan 42 — Two-package split (odf-core + odf-semgrep)

Kind: detailed implementation plan (APPROVED 2026-12-11 — user
sign-off on the family-name recommendation; items 1–5 all decided).
Direction ordered by user 2026-12-11
(plan 36, Phase 2 packaging note): the two-package layout lands now;
new semgrep work (recipes polish, companion README, span bridge)
stays parked. Details what moves, what stays generic, and the
tooling migration. Plan 41 stays the implementation reference for
the attribution behavior itself — this plan only re-homes it.
Reviewed 2026-12-11 (pattern-guardian + code-reviewer, reconciled)
plus lead thorough read. Gospel for implementation.

## Status

APPROVED 2026-12-11. Implementation order: load spike first
(falsifiable), then the moves, then tooling, then verification.

## Goal

`packages/odf-core` (pure ODF, published as `opencode-dev-framework`,
version unchanged) and `packages/odf-semgrep` (published as
`opencode-dev-framework-semgrep`, new) from one npm-workspaces tree.
The seam: core owns the attribution ports — the translator
registry (empty by default), the `Finding` shape, the split rule,
the blame runner — and never names a scanner; every semgrep-related
artifact lives on the companion side. Users who want finding
enforcement install and list both plugins; everyone else sees no change.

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
  `src/core/attribution.ts`) → companion alongside it, INCLUDING the
  deletion of the `registerFindingTranslator(SARIF_FORMAT, …)` call
  (core line 136 — moving the function without deleting the
  registration would leave `sarif` built in by accident, silently
  voiding the empty-registry contract) and rewording the line-38
  comment to "empty by default; companions register." Rationale
  (user, 2026-12-11): core carries no parser its base config never
  uses — the registry ships empty, translators are all
  companion-provided. SARIF is generic, but its only consumer is
  scanner-side; if a second scanner arrives, its home gets
  revisited then, not now.
- Runner placement, reconciled with plan 41 (reviewer-caught
  divergence): plan 41's "translators and runners live in
  `src/scanners/`" is SUPERSEDED — only translators move; the git
  blame runner stays core (it is generic git, like the existing
  `gitChangedFileTracker`, not scanner knowledge). The port
  interfaces stay declared in `src/core/attribution.ts` as 41 specifies.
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
  `docs/user/sessions/semgrep-baseline-gate.md` (plus updating the
  `docs/user/sessions/README.md` index link to a companion pointer,
  not a dangling entry) and the Semgrep recipe section of
  `docs/user/custom-checks.md`. The recipe section SPLITS on the
  move: the `#### Attribution` subsection's generic interchange
  bullets (registry/format mechanism, fail-closed rules) stay in
  core docs; the semgrep example commands and recipe move. Wherever
  the moved text lands, the "`sarif` (built in)" wording is updated
  to "companion-provided (core registry ships empty)" — the move
  must not ship a false default. `custom-checks.md` keeps a one-line
  pointer to the companion. The tier/positioning notes stay in core
  docs (they describe the fork, not the tool).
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
  plus `./scanners/semgrep.js` for registration side effects,
  default-exports a minimal hookless OpenCode plugin definition.
  (Path is `./scanners/semgrep.js`, not `./semgrep.js` — the moved
  tree mirrors `src/index.ts` + `src/scanners/semgrep.ts`.)
- FIRST STEP of implementation is a load spike, and it is
  falsifiable. PASS is defined as: real `opencode` boot lists both
  plugins in its plugin log AND an end-to-end attribution check
  with `findings: true` (scratch repo, semgrep producer) resolves
  the `semgrep-json` translator through the real harness — a bare
  import proving nothing about plugin loading does not count.
  Registration is import-order-dependent side effects, so the plan
  states the convention explicitly: list the companion after core
  (spike-verified co-loading; the fail-closed design carries the
  rest — the gate runs at idle, long after boot, so runtime order
  is nearly irrelevant and no host ordering semantic is asserted).
  A gate attribution step running before the companion evaluates
  fails closed ("unknown findings format"), which is safe but must
  be documented, not discovered. Fallback, recorded
  now: if a hookless stub does not load cleanly, the companion
  documents a one-line re-export the user adds to their own
  opencode plugin list instead of a standalone entry. The forbidden
  variant, named so it stays forbidden: core dynamically importing
  the companion (lazy `import()` / `require()` by format name) —
  that reintroduces core→companion coupling through the back door.
  Both allowed variants keep registration outside core (user
  composition root → companion → core registry), with "no core
  change" holding either way.
- Spike results, harness half PROVEN 2026-12-11 (scratch
  /tmp/odf-spike, driver drives the built dist harness with
  real semgrep 1.189.0 + real git blame): with-companion gives
  pass + foreign-finding note naming the blaming commit;
  without-companion gives blocked on the gate's merits (unknown
  findings format, fail-closed). The seam holds both directions.
  Two driver bugs, both spike-harness not product: the producer
  must be ONE shell-less command (runCommand spawns without a
  shell, so chained commands fail - companion README must say
  this); the producer flag must match the translator.
  Parked risk the spike exposed: core parseSarif is still tested
  only against assumed-shape fixtures - real sarif output DOES
  carry ruleId (verified against 1.189.0), but the translator has
  never ingested real output. Companion-side SARIF tests must use
  captured real output, not hand-made fixtures.
- Spike results, boot half PROVEN 2026-12-11: live run in the
  scratch dir (explicit model, trivial prompt) loads BOTH plugins
  - server log shows loading plugin for core and for the hookless
  stub, no failed-to-load warnings, model replied ok; plugin
  entries must be DIRECTORY paths (file paths warn "configured
  plugin path must be a directory" and never load). plugin list
  alone does NOT prove load (it resolves without executing - the
  stub showed ID - there). Load constraint the spike found: the
  stub first failed with an absolute-path import of the plugin SDK
  (host rejects it - plugins must use the host's effect and
  @opencode/plugin modules). Companion build rule: its dist must
  import the bare @opencode/plugin specifier, never bundle or
  absolute-path the SDK. Re-verified post-move 2026-12-11 against
  the real built packages (packages/odf-core +
  packages/odf-semgrep as directory entries): both loading
  plugin lines present with correct entrypoints
  (dist/adapters/opencode/index.js, dist/index.js), watcher
  subscriptions on both scanner dist files, zero failed to load,
  model replied ok.

## Tooling migration

- Root `package.json`: `private: true`, `workspaces: ["packages/*"]`;
  root scripts become aggregators (`npm --workspaces` / `--workspace`).
- Physical moves into `packages/odf-core/` (required, not optional —
  every path below is package-root-relative today): `src/`,
  `tests/`, `bin/`, `templates/`, `rules/`, `tui.tsx`,
  `tsconfig.tui.json`, `cordis.patch.yml`, `bench/` (stays under the
  core biome scope). `bin/df` reads `../package.json` for its version
  and `TEMPLATES_DIR` resolves `../../templates` from `dist/` — both
  keep working only if the whole surrounding tree moves together.
- `packages/odf-core/package.json`: keeps name
  `opencode-dev-framework`, version `1.19.0`, description,
  keywords, `files`, `bin`, `dsh`/`pi` blocks, all current
  dependencies; scripts unchanged (build/typecheck/test/lint…).
  (Directory name and published name are independent in npm
  workspaces — `packages/odf-core` publishes as
  `opencode-dev-framework`, no alias mechanism involved. Existing
  installs, plugin resolution, and the `df` bin name all key on
  the package name, never the repo path, so consumers see no
  change.)
- `packages/odf-semgrep/package.json`: name
  `opencode-dev-framework-semgrep`, version `0.1.0`, dependency on
  `opencode-dev-framework: "^1.19.0"` (plain range, not `workspace:` —
  this environment's npm rejects the protocol; see deviations)
  (+ `@opencode/plugin` peer if the stub needs it — spike decides); `main`/`exports`
  point at the plugin entry `dist/index.js`; `files` covers
  `dist/` + README; minimal test/build scripts mirroring core.
- Core schema generalization (reviewer-caught seam violation):
  today's `z.enum(["sarif", "semgrep-json"])` names a companion
  format in core's schema, default, and public type — a
  core→companion semantic dependency that would force a core
  release for every new scanner. The split changes core `format`
  to an open string (`z.string()`, `format?: string`), keeps the
  `"sarif"` default with explicit rationale (it documents the
  interchange convention; an unregistered value fails closed
  regardless of what it is), and moves the closed enum to the
  companion side as its registration contract. `types.ts`
  `format?: string` follows. (This modifies landed plan-41 code —
  intended; the split is the moment.)
- `tsconfig`: per-package configs extending a root base; companion
  unit tests alias core to source (vitest `alias`), production
  resolves the built core via the workspace symlink (core `dist`
  built first — companion `pretest`/`prebuild` depends on it, same
  pattern as today's root `pretest`). PLUS a build-artifact smoke
  test (reviewer-required): after building both packages, import
  the BUILT companion `dist` end-to-end and resolve `semgrep-json`
  through the real registry — unit tests exercise source, only the
  smoke test proves the published artifact resolves. CI adds a
  packed-files assertion (`npm pack --dry-run`) per package so a
  green suite can never ship an uninstallable tarball.
- `biome.json`, `markdownlint`, `jscpd`: scope extended to
  `packages/*` — concretely: `biome.json` `files.include` gains
  `packages/*/src` + `packages/*/tests`; `lint:dup` becomes
  `jscpd packages/odf-core/src` (plus a second invocation for the
  companion — zero-tolerance on both, same bar); markdownlint
  already globs `**/*.md`. TUI build (`build:tui`, `./tui` export)
  re-homes with `tui.tsx` + `tsconfig.tui.json` into core; root
  aggregator wires `build` across workspaces in dependency order.
  Test-churn inventory (beyond seams rewrite + import paths):
  installer path-resolution tests, `smoke`/`teardown` wiring, and
  `dev:clean` all assume the single-package layout and move with
  their subjects. Stay-root, stated so nobody improvises:
  `examples/` (four services), `scripts/` beyond `release.sh`
  (`changelog.sh`, `live-check-setup.sh`, `mutation-check.sh`),
  `docs/plans/` (frozen history), `.dev-framework/` (gitignored
  runtime state).
- `tests/seams.test.ts` → rewritten per package: core suite asserts
  no `scanners` imports anywhere in core `src`; companion suite
  asserts its `src` imports only the core package, node builtins,
  or relative paths (the bare `opencode-dev-framework` specifier
  is explicitly allowed — production resolves it via the workspace
  symlink). Adapter registration assertions move to the companion
  side (its entry is the registration point).
- CI workflows + `scripts/release.sh`: run per-package gates
  (`test`, `check`, `typecheck`, `build` in each workspace).
  Publishing (reviewer-caught gap — gating is not publishing):
  root `private: true` breaks bare `npm publish`, so CI gains
  per-workspace publish steps on release tags; tag namespace is
  `v*` for core (unchanged) and `odf-semgrep-v*` for the companion;
  the companion's `workspace:^x.y.z` range is translated by npm at
  publish time to a registry range, and the release script updates
  the dependent range on every core release (policy: companion
  minor bumps track core minor releases; otherwise the range goes
  stale on core 1.20.0). Release script gains a package argument
  defaulting to core; publishing both tarballs is an explicit
  two-tag operation, never an accident.
- Root `README.md`: becomes the editions fork (pure ODF vs ODF
  with Semgrep — the communication shape from plan 36), linking to
  per-package READMEs. README moves, stated exactly (no implied
  locations): today's root content moves to
  `packages/odf-core/README.md` (minus the scanner recipe, replaced
  by the companion pointer); `packages/odf-semgrep/README.md` is
  created minimal (npm-required minimum only); root `README.md` is
  rewritten as the fork. `docs/` is not shipped in any tarball
  (verified against the `files` list), so companion docs are pure
  repo layout: `packages/odf-semgrep/docs/` receives the moved
  recipe + worked session, and the `docs/user/sessions/README.md`
  index link points there.

## Verification before done

Per-package `npm run check`, `lint:md`, `lint:dup` (per-package
invocations per above), `typecheck`, `test`, `build`, all green;
root aggregator green; build-artifact smoke test green (built
companion `dist` resolves `semgrep-json` through the real registry);
packed-files assertions green in CI; load spike evidence (boot log
showing both plugins co-loaded in listed order + end-to-end `semgrep-json`
resolution through the real harness); fresh
`.dev-framework/review.md`; reviewer battery on the moved diff
(pattern-guardian: seam intact across the move, no scanner naming
in core schema; code-reviewer: no behavior drift in moved code,
publish flow coherent; style-enforcer: conventions hold in new
layout). Translator/harness tests must pass unmodified in
behavior — moves only, except the seams-test rewrite and import
path updates.

## Open items for sign-off

Supersedes (plan 41 sections that die on landing — annotated here
so 41's text is never followed to moved files): module paths
(`src/core/attribution.ts` split, `src/scanners/` relocation),
the `format` closed enum (generalized to string), the adapter
side-effect imports (deleted), the `#### Attribution` docs split.
Plan 41 remains the behavior reference; this list is the
re-homing delta.

1. Companion package name — OPEN (user torn, 2026-12-11).
   Recommendation: keep the family (`opencode-dev-framework`
   core, `opencode-dev-framework-semgrep` companion). The
   misnomer is real (dsh/pi already ship under it) but predates
   the split; renaming the published package breaks every
   existing install and splits npm history, and a rebrand
   deserves its own decision with a deprecation path — not to be
   smuggled into the split. Decide before build (tag namespace
   and package files key on it).
2. Companion version `0.1.0` — DECIDED (new product line).
3. Docs placement: move now (generic interchange bullets stay
   core) — DECIDED.
4. Root README fork in this change — DECIDED.
5. Core `format` generalization — DECIDED.

## Implementation deviations (recorded 2026-12-11, none change behavior)

- Companion dep is plain `^1.19.0`, not `workspace:^1.19.0`: this
  environment's npm (11.19.1) rejects the `workspace:` protocol
  outright (minimal repro confirmed), while the plain range links
  the local workspace identically and is already publish-ready —
  the "translated at publish time" step is unnecessary.
- Core `exports` gains a `"./dist/*"` passthrough (not in the
  plan): without it, the companion's bare deep import
  (`opencode-dev-framework/dist/core/attribution.js`) fails
  NodeNext resolution through the workspace symlink (a `"./core/*"`
  pattern double-appends the `.js` extension). Verified by build.
- `biome.json` includes also gain `packages/*/vitest.config.ts`:
  the new companion config would otherwise sit outside the lint
  scope the repo rules require for new files.
- Per-package `lint:md` / `lint:dup` name the root config
  explicitly (`--config ../../.markdownlint-cli2.jsonc`,
  `--config ../../.jscpd.json`): both tools discover config
  cwd-relative, so bare invocations from package dirs silently
  used defaults (markdownlint flagged settled rules; jscpd
  reported default-threshold clones the root gate does not see).
- Companion `vitest.config.ts` uses `test.projects` (source +
  artifact): a single alias would also rewrite the smoke test's
  imports to source, voiding its proof. The artifact project has
  no alias — proven falsifiable (fails with core `dist` hidden,
  passes restored).
- `scripts/release.sh` pins the companion dependency floor to the
  exact new core version (`^$NEW_VERSION`), and its core-path
  `git describe` is `--match 'v[0-9]*'` so a companion tag never
  becomes the changelog base; `scripts/changelog.sh` skips
  `Release odf-semgrep-v*` commits (correctness-reviewer-caught:
  unfiltered describe crosses the tag namespaces; bare-bump
  default-to-core path also binds `DIR`, which the first draft
  left unset under `set -u`).
- Core `docs/user/custom-checks.md` keeps one Semgrep
  `check:`/`producer:` YAML example, explicitly hedged as one
  baseline-capable producer among many (pattern-reviewer-flagged
  retention: intentional — the recipe itself lives
  companion-side).
