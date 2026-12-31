# Releasing

Releases are deliberate maintainer actions: version bump, local commit, local
tag, then an explicit push when the release is ready. CI publishes to npm after
the tag is pushed.

## Routine release

```bash
./scripts/release.sh [core|attribution] minor   # or: patch | major (all default: patch)
```

The package argument defaults to `core`. The script runs the target
package's full validation suite (`check`, `lint:md`, `lint:dup`,
`typecheck`, `test`, `build`, plus `bench` for core) plus the root gates,
bumps the package version via `npm version --workspace`, and commits and
tags — but does **not** push. Tag namespaces are `v*` for core
(`opencode-dev-framework`) and `odf-attribution-v*` for the companion
(`opencode-dev-framework-attribution`); CI publishes from each namespace
in its own job. A core release also moves the companion's
`opencode-dev-framework` dependency floor to the new core version, so
the range never goes stale. The published core README and CHANGELOG are
the repo-root files: `prepack` copies them into `packages/odf-core/` at
pack time (gitignored — never commit package-level copies). Review the generated changelog, release
commit, and tag. When the release is ready, publish it with:

```bash
git push origin main --tags
```

## Release notes (generated, published twice — per package)

Each package has its own generated changelog, the single source for its
release notes: root `CHANGELOG.md` for core, and
`packages/odf-attribution/CHANGELOG.md` for the companion (scoped to
commits touching `packages/odf-attribution/`). Both are generated from
conventional commits by `scripts/changelog.sh` (invoked by `release.sh`),
shipped in the repo and the npm tarball (`files` includes `CHANGELOG.md`;
core's is copied in by `prepack`). On tag push, CI extracts the version's
section from the tag namespace's file and attaches it as the GitHub
release body (falling back to auto-generated notes if the section is
missing), so the file and the release page never diverge. To regenerate
history (idempotent, tag-driven — a section whose tag is absent is
refused rather than silently deleted):

```bash
./scripts/changelog.sh --backfill
./scripts/changelog.sh --backfill --file packages/odf-attribution/CHANGELOG.md \
  --path packages/odf-attribution --tag-regex '^odf-attribution-v'
```

Backfill rebuilds the file from `git tag` alone, so it refuses to run
when a section has no matching tag — `v1.5.1` was released without one,
and a silent rebuild would have deleted its notes — and an
`## [Unreleased]` section counts as one, since these generated files
carry none. It also refuses an empty tag list (a too-narrow
`--tag-regex`, a shallow clone) and an invalid regex, naming which.

A tag is a release record: a version is tagged because it was released,
never the other way round, and never to satisfy this script. So the
refusal is the honest outcome when the file claims a release the tags
do not record — the release owner restores the missing record or the
section is dropped as a deliberate edit. Then re-run with the same
`--path` / `--tag-regex` the release flow used: without them a section
is rebuilt from the wrong commit set.

## Choosing the bump

- `patch` — bug fixes, no user-visible behavior change.
- `minor` — user-visible improvements (faster gate, new errors that fail
  loud instead of silent, stricter validation of configs that could never
  pass). Backward compatible.
- `major` — breaking contract change.

Post-`1.0.0` doc-only commits ride the next version; no patch release for
docs alone.

## Release-commit review (validation-only, no specialist battery)

Release commits (version bumps, generated changelog, lockfile) are
exempt from the peer-review specialist battery — `release.sh`
validation *is* their check. The review artifact for a release session
records scope (the release commits), the script's validation result,
and live-check status (or why it was skipped); that is the entire
cadence. Genuine leftover working-tree changes in a release session get
the normal cadence. Git-internal noise (`.git/` paths from worktree
admin and the like) is excluded from review-freshness scope and is
never a finding.

## Live loop check (conditional, not per release)

Releases prove units, not the loop — and the product *is* an agent loop.
But re-proving the loop on a release that cannot have broken it is
ritual, not verification. Run the scripted live session before tagging
only when one of these holds:

- the release touches loop code since the last live check (`gate.ts`,
  `harness.ts`, `run-hooks.ts`, `protect.ts`, `block-store.ts`,
  `runtime-status.ts`, or the adapters' completion wiring — check with
  `git log --oneline <last-live-tag>..HEAD -- <paths>`);
- three or more releases have skipped it (hygiene cadence);
- maintainer doubt (if you are unsure, run it).

Otherwise skip it and say so in the review artifact. Manual by design;
automation is explicitly deferred (slow,
model-dependent, flaky).

Pinned model (reproducibility): `kimi-code-plan-global/kimi-for-coding`,
always passed as an explicit `--model` flag — never the backend default.

```bash
./scripts/live-check-setup.sh   # prints the exact session command
```

1. Build the plugin (`npm run build` — the scratch worktree has no
   `dist/`, so the setup wires the built checkout in). Then run the setup
   script. It creates a scratch detached worktree of this repo at
   `/tmp/odf-live-check` (override with `LIVE_CHECK_ROOT`) with a
   generated red condition (standard profile, test command `false`, no
   review artifact) and prints the pinned `opencode run` command. Commit
   first: the worktree pins HEAD, so uncommitted changes are not validated.
2. Run the printed command from inside the worktree, exactly as printed
   — including `--standalone`. Without it, plain `opencode run` attaches
   to the background service, whose plugin instance is bound to that
   service's startup project: the scratch project's plugins never load,
   no gate evaluation ever fires, and the session exits 0 having proven
   nothing (diagnosed 2026-12-13 with sync probes at setup and both idle
   levers: absent without the flag, firing with it). The command also
   pins a build-capable agent: a plan-mode session cannot edit, fix, or
   verify, and burns the block budget doing nothing.
3. Expect the typical loop milestones (an agent that reorders steps may
   skip one; the pass at the end must not vary): first attempt BLOCKS on
   the missing review artifact (repository commands deferred); after the
   review is written the gate BLOCKS on the failing test; after the fix
   the gate BLOCKS once more on the now-stale review (refresh it to cover
   the fix); then the gate PASSES with a fresh artifact.
4. Verify the loop evidence: `gate-counters` log lines show the
   block → block → block → pass sequence, and `.dev-framework/review.md`
   in the worktree names the session's changes and postdates its edits.
   An agent that gates itself with `dev_framework_verify` instead of
   attempting to stop never idles red, so `gate-counters` records the
   final `pass` alone. The verdicts such a run did hit are still
   evidence the gate engine works (FAIL on the missing review, FAIL on
   the red test, PASS on the fixed tree), but the idle continuation and
   any milestone it skipped are not re-proven — say so in the artifact,
   and treat it as sufficient only when the release does not touch
   continuation wiring.
5. Clean up with the printed `git worktree remove --force` command. The
   tag is the record: a pushed tag means the loop passed — there is no
   receipts file to maintain.

Last live-checked: `v1.32.0` candidate tree `f2083c1` (product-identical to
the release tree, which only adds the docs record, version/lock/changelog/floor
files; run 2026-12-31, OpenCode `v2.7.0`). Trigger: loop code changed since
`v1.31.0`. The pinned `kimi-code-plan-global/kimi-for-coding` was
quota-exhausted (`5-hour usage limit`), so the maintainer approved an explicit
substitution: `opencode-go/deepseek-v4.1-flash`. Ran the printed command with
`--standalone --model opencode-go/deepseek-v4.1-flash --agent build` in
`/tmp/odf-live-check` (`opencode` exit 0; full transcript
`/tmp/opencode/live-check-v1.32.0.log`, worktree removed with
`git worktree remove --force` afterwards). The gate exercised idle
continuation at both block points: `gate-counters` recorded `blocked`
review-missing (`blockCount:1`) and then `blocked` test-failed
(`blockCount:2`), each followed by `completion gate continued session … via
idle hook`; the agent fixed the red test, refreshed the stale review, and
finished with `dev_framework_verify` PASS (`test: passed`, 62 files / 1,668
tests; final `gate-counters` `pass`, `review: present`).

Previous recorded checks:

- `v1.31.0` candidate tree `41bb0ee` (product-identical to tag commit
  `dfc2ad7`, which only adds version/lock/changelog/floor files; run
  2026-12-28, OpenCode `v2.6.7`, pinned
  `kimi-code-plan-global/kimi-for-coding`, no substitution). Trigger: loop
  code changed since `v1.30.2` (`harness.ts` and DSH adapter completion
  wiring). Ran the exact printed command in `/tmp/odf-live-check` (`opencode`
  exit 0; transcript `/tmp/opencode/live-check-v1.31.0.log`). The agent
  gated itself with `dev_framework_verify` and reported review+test FAIL →
  test + review-scope FAIL → PASS (`test: passed`, 58 files / 1,578 tests,
  plus `markdownlint-cli2` 0 issues). `gate-counters` caveat: no entries for
  this run in the default log when searched, so no `gate-counters` line is
  claimed; the receipt is the transcript and reported verify verdicts.
  Idle continuation milestones were not re-proven (self-gated run, per step 4
  above); OpenCode idle continuation wiring was unchanged since `v1.30.2`.

- `v1.30.2` candidate `d15b88c` (2026-12-23 — OpenCode `v2.6.7`, pinned
  `kimi-code-plan-global/kimi-for-coding`; self-gated `dev_framework_verify`
  review+test FAIL → test FAIL → PASS, `gate-counters` final `pass` recorded).

- `v1.30.0` candidate `05cfb26` (2026-12-22 — pinned
  `kimi-code-plan-global/kimi-for-coding`, no substitution; release
  touched `protect.ts`/`harness.ts`, so the check was due. Agent gated
  itself with `dev_framework_verify` and observed review/test FAIL →
  FAIL → PASS (`--standalone` required); its only change was repairing
  the generated red `.dev-framework.yml`).
- `v1.25.0` / `odf-attribution-v0.6.0` candidate (2026-12-14 — pinned
  `kimi-code-plan-global/kimi-for-coding`, no substitution; agent gated
  itself with `dev_framework_verify`, milestones review-FAIL → test-FAIL
  → PASS, `gate-counters` recorded the final `pass` only (`13:42:59`
  local log entry, `outcome: pass`, `review: present`). Continuation
  wiring unchanged by that release (`git log v1.24.0..HEAD --` on
  `packages/odf-core/src/adapters/opencode/` and
  `packages/odf-core/src/core/run-hooks.ts` is empty).
- `v1.23.0` (2026-12-13): the previous full block sequence was proven
  with `opencode-go/muse-ember-1.1-free` substituted for the
  quota-blocked pinned model (`--standalone` required).

The next live check is due when loop code changes or after three skipped
releases, whichever comes first.

A run that does not complete the loop fails the release: fix the product
first, then re-run the check. A red condition the agent cannot satisfy
(e.g. the setup itself is broken) fails the check tooling, not the
release — fix the script and re-run.

## Scoped mutation check (opt-in, plan 36)

The unit suite proves the tests pass, not that they would fail. Mutation
is opt-in, not a default pre-tag step: a full-scope run takes tens of
minutes and is disproportionate for docs, scaffolding, or comment-only
changes. Run it when the release touches high-risk logic
(gate/harness/guards/attribution) or when you want the signal:
`./scripts/mutation-check.sh` (default base: latest tag) mutates `src`
files changed since the base ref and runs the suite per mutant from a
`/tmp` sandbox — zero repo footprint, nothing added to `package.json`.

Triage the survivors by hand: branch/condition gaps are tests to write
(the calibration spike on `baseline.ts` found 15 in a well-tested
module); message-text and equivalent mutants (spreads, sorts of unique
keys) are noise. There is no gate threshold — report-only, human decides.
A run with no changed `src` files since the base exits clean immediately.

## One-time npm setup

Trusted publishing (OIDC, no token), the `ci.yml` publish job, and the
troubleshooting for `ENEEDAUTH`/provenance live in
[`../plans/07-publishing.md`](../plans/07-publishing.md) — consulted when
setting up publishing, not on every release.
