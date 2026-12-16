# 52 — Content-identity review freshness (gate commands that touch files)

**Kind:** detailed implementation plan. **Status:** IMPLEMENTED (2026-12-16).
Behaviour change: review freshness only, no config key, no verdict change.

## Incident

`tvmRSS` OpenCode v2 session `ses_d82c7f2a1ffebOThiswuWRl6vf` hit
`max_blocks: 3` with "Gate: blocked by a deterministic environment loop".
The project's gate attribution check/producer carried Semgrep
`--baseline-commit v0.1.0`. Semgrep 1.189.0 on a clean repo uses
`git reset --hard <merge-base>` → scan → `git reset --hard HEAD`
(`semgrep/git.py`, strategy 2), so every gate evaluation rewrote
changed files with identical bytes and fresh mtimes. The harness ran
the gate before reading the review artifact; `reviewPredatesChanges`
(pure mtime comparison) then called the just-written review stale on
every verify. Each run took ~22s; the reflog pairs matched the verify
timestamps to the second.

The previous agent's diagnosis blamed the host formatter; that was
wrong (`Formatter.file` runs only synchronously from write/patch
tools, and the project configures no HTML formatter).

## What

- `harness.ts` review freshness is now content-identity based:
  - `reviewContentIdentity` hashes the review artifact candidates
    (including absence and selection) plus every covered changed file
    with the existing `fingerprintPath` content hashes.
  - A fresh assessment records that identity in
    `.dev-framework/review-freshness.json` (`paths.ts`
    `REVIEW_FRESHNESS_REL`, versioned JSON). A later assessment with
    the same identity skips the mtime comparison: byte-identical
    content is not a new edit.
  - When the identity matches no fresh record, the existing mtime
    fallback runs unchanged. A real covered content edit changes the
    identity and falls back to mtime; same-file content edits still
    stale the review. Corrupt/missing/unreadable records fall back
    to mtime (fail-safe), and a record write failure never changes a
    verdict.
  - `inspectCompletion` takes a pre-command assessment for live gate
    runs when review is required (not memo replays), so a fresh
    review's identity is recorded before gate commands can touch the
    tree. The post-command assessment then matches the record. This
    also keeps deferral and later evaluations honest after a
    previous command's touch.
  - `coverableChangedFiles` excludes the freshness record as plugin
    bookkeeping (like the review artifact and runtime snapshot).
  - `filterGateIgnored` also always drops the freshness record, so a
    project without `.dev-framework/.gitignore` cannot turn the
    framework's own record write into a changed-file or pass-cache
    stability block. Aborted assessments skip the record write
    (plan 33 cancellation contract).
- `/df-init-semgrep` no longer wires `--baseline-commit` (release-tag
  detection and the tag prompt are removed; `buildSemgrepAttributionPlan`
  takes only `rulesSource`). Refresh strips a previously wired
  baseline. Blame attribution already reports pre-session findings as
  notices, so the baseline is redundant for grandfathering, while its
  two traps remain: clean-repo worktree reset and staged-only visibility
  (unstaged edits scan zero files and exit 0).
- Docs: companion recipe (legacy-findings section), companion README,
  `docs/user/configuration.md`, `docs/user/custom-checks.md`,
  `docs/user/enforcement.md`, `docs/user/troubleshooting.md`, and the
  worked baseline session header; `docs/user/team-setup.md` and
  `docs/user/lifecycle.md` list the freshness record as local state;
  `.vcc-brain/specs/review-artifact.md` plus a brain guide recording
  the Semgrep behavior.

## Invariants

- **The record never makes a stale review fresh.** A record only
  matches when the review artifact content/selection, the covered file
  set, and every covered file's bytes are identical to a state that
  was already proven fresh. Any covered content change or review edit
  misses the record and falls back to mtime.
- **Unknown fails safe.** Unreadable inputs, corrupt/missing/unknown
  record versions, and failed record writes never prove freshness; the
  mtime rule decides.
- **Real edits still stale during the gate.** If a command changes a
  covered file's content, the post-command identity differs from the
  pre-command record; the mtime check then sees the edit and stales
  the review (and the pass-cache stability step rejects the run when
  wired).
- **No new config key.** Content identity is a framework contract, not
  a knob; every harness inherits it through shared core.
- **No mtime mutation.** The framework never rewrites file mtimes or
  reverts command side effects; it records what it proved fresh.
- **The record never destabilizes its own gate.** Even when Git sees
  the freshness record (no dir-local gitignore), the record is dropped
  from gate changed files and the pass-cache fingerprint, so writing it
  cannot trip the tree-stability check.

## Tests

- `review.test.ts`: a fresh review survives a gate command that touches
  a covered file with identical bytes (verify path); survives an
  identical-content touch between evaluations; a command that changes
  content still stales it; a recorded fresh review is invalidated by a
  covered content change; a corrupt record falls back to mtime stale;
  a failed record write never changes the verdict; an aborted
  assessment writes no record.
- `harness.test.ts`: pass-cache path keeps a fresh review when the
  gate command only touches the covered file; the freshness record is
  excluded from `coverableChangedFiles` and `filterGateIgnored`; a
  visible freshness record cannot trip the tree-stability check.
- Red-check: reverting only the core source changes (`harness.ts`,
  `paths.ts`) fails the new freshness assertions in `review.test.ts`
  and `harness.test.ts` (e.g. `stale` received where `present`
  expected), while the preservation tests keep passing; restoring the
  fix turns the suite green.

## Deliberate non-goals

- No snapshot hook on review-artifact writes: the identity is recorded
  at the first fresh assessment (which the pre-command capture
  guarantees before any gate command). A same-content touch occurring
  before that first assessment still falls back to mtime; the record
  cannot know content it never observed.
- No semgrep command rewriting/restoration inside the framework: the
  init/docs fix removes the recommended trap; users who keep a manual
  baseline still own its worktree side effects.

## Verification

Observed 2026-12-16 on `opencode-dev-framework@1.25.2` /
`opencode-dev-framework-attribution@0.6.1`; full run log `/tmp/full-gate.log`:

- `npm run check` → exit 0 (Biome clean)
- `npm run lint:md` → exit 0
- `npm run lint:dup` → exit 0 (no duplicates)
- `npm run typecheck` → exit 0
- `npm run test` → exit 0 (58 files, 1504 tests passed)
- `npm run build` → exit 0 (`verify-dist`: both packages import cleanly)

Red-check (independent worktree run before restoring the fix): 9 failed
tests on the pre-change tree across `review.test.ts`, `harness.test.ts`,
and `semgrep-init.test.ts`; the new stability test also fails without
the `filterGateIgnored` exclusion (`expected false to be true`).
