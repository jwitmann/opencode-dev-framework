# Plan 49 — Multi-project attribution: implementation

Kind: detailed implementation plan. Status: APPROVED (2026-12-12) —
gospel. The direction's §10 leans (unmatched fail-closed, baseline
state session-local) are hereby decisions.

Implements the direction in `47-multi-project-attribution.md` (which
stays the research record: demand, shapes, matrix, scope semantics).
Read it first — this doc states only the how, in slices. Slice 0 is
done (direction §12: GO). Assumes plan 48 landed: the companion owns
flows + evaluator, core owns registries, guard, and verdict fold.

## 1. Non-goals

- No stale-baseline detector. Stale detection is an uncommitted
  direction (`08-notes.md`); this plan builds no tag/threshold/surface
  machinery and no staleness verdicts.
- No failure-baseline ×N work. Plan-38 acceptance pairs are
  (check × file) — file paths already scope them, so the single
  committed file composes across blocks unchanged. When stale
  detection is ever proposed, its per-entry tag/commit state lives
  session-local per the recorded lean — not in the committed file.
- No new translators (Psalm stays signal-only), no shell fan-out
  (`splitCommand` stays argv-only), no dependency-graph fan-out
  (selection is scope-only, direction §5).
- No behavior change for single-project trees: byte-identical
  verdicts, messages, and step names (bare `attribution` name,
  unconditional run). Anything less is a slice failure, not a diff
  to explain away.
- No auto-discovery beyond TS in slice 4. Go enumeration and
  manual declaration land in slice 5; all other matrix rows
  wire by manual declaration until their §9 live proof plus a
  discovery rule exist.

## 2. Slice 1 — schema + validation + normalization (core `config.ts`)

Zod union (`map | list`) at `gate.attribution`, per direction §4:

- Single map normalizes to a one-entry list with **no scope** —
  absent scope means unconditional, preserving today's behavior
  exactly (including the `skip_unchanged: false` + empty-changed-set
  run). Flat-shape configs carry no attribution keys and stay
  refused, as today.
- Per-entry validation generalized out of `assertAttributionConfig`:
  `findings: true` requires `check` + `producer`; `{files}` rejected
  per entry. Entry `name` defaults to `scope`; duplicate names
  refused at load (the name is the key namespace — a collision
  would merge two blocks' keys silently).
- Overlap validation at load, within one translator: partial
  intersection without containment → throw (refuse to wire, loud —
  it would double-report the intersection); exact duplicate
  (scope + format + producer) → throw. Containment (nesting) passes —
  runtime innermost-wins resolves it (slices 2–3), not a load error.
  Structural refusals cover armed entries only (`findings: true`) —
  an inert block never runs, so retaining one must not brick load.
  Scope grammar at load: literal segments plus `*`/`**`/`?` per
  segment; absolute scopes, `..`, and character-class/brace syntax
  refuse loudly. Containment is conservative (identity, full-segment
  wildcard, or literal inner matched by the outer pattern) — it
  fails loud, never silently passes an overlap.

Fail-before: single map deep-equals normalized one-entry list;
missing `check`/`producer` throws per entry; `{files}` throws per
entry; partial overlap throws; exact duplicate throws; nested
scopes pass; duplicate names throw.

## 3. Slice 2 — scope selection (core, pure)

The pure selection module seeded in slice 1
(`attribution-selection.ts`: scope normalization/algebra) gains the
runtime selection: given the normalized entries and the session's
changed files,

- `scope: dir` compiles through the shared glob matcher and
  matches `dir` plus descendants (prefix shorthand, not a second
  matcher). Unscoped entries run unconditionally.
- Run-if-intersect: a scoped block runs only when changed files
  intersect its scope. An untouched scoped block **skips** — it
  never passes, since a skipped scope claims nothing.
- Innermost-wins: a file under nested scopes belongs to exactly
  one block per translator — the most specific scope (prefix
  containment on normalized scope paths).
- Unmatched files (changed, matching no scope) are reported
  unattributed. Verdict: **fail-closed**, confirming the recorded
  lean — the single-block precedent (`labelFinding` is fail-closed:
  "unattributed proves nothing"; own + unattributable form the
  blocking session set). The gap is always named; fail-closed
  additionally flips the verdict.

Fail-before (§9 scope semantics): innermost-wins nesting,
zero-found (no intersect → all scoped skip), descendant expansion
(nested files, dotfiles), normalized-root unconditional run,
present-but-undiscoverable (scope listed, files absent from tree —
skips loud, never silent), unmatched-file fail-closed with the gap
named. Overlap/duplicate refusals are slice-1 tests, cited here.

## 4. Slice 3 — gate-time loop + outer aggregator (core fold, companion evaluator)

Core harness, per armed entry: selection (slice 2) → skip
(recorded) or evaluate. Per-block evaluator input carries the
entry's **intersected** files (trial ≡ gate scope per Phase 56 —
the block is tried on exactly what the gate runs). Guard,
evaluator lookup, and per-block analysis stay as today; what
changes is the fold:

- Entry-namespaced keys: finding, race, and notice keys gain the
  entry name, so cross-entry findings never collide and
  same-file/different-producer findings blame independently.
- Outer aggregator: evaluate every armed block, AND over
  post-attribution block verdicts. The all-foreign early-return
  and single notice key do not survive N blocks — one combined
  foreign notice fires only when no session-attributed or
  unattributable failure remains across all blocks. Unmatched
  files fail the gate per slice 2.
- Absence/failure paths unchanged: evaluator absent mid-gate →
  block on the check's original merits (today's
  unregistered-format path, `harness.ts:2357-2367`); evaluator
  throws `AttributionError` → fail-closed; empty analysis →
  block on merits (proves nothing).

Parity (the slice's proof): a normalized single-entry list
produces byte-identical verdicts and output to today's single
map on the same fixture — the existing suites passing unchanged
plus map-vs-1-list parity tests. Any verdict difference fails
the slice. Adapters (×3 hosts) need no changes — same seam —
proven by their existing gate tests staying green.

## 5. Slice 4 — TS init/discovery list-writing (companion flows)

First vertical milestone: tsc works in this repo. Shared init
machinery extended to write lists; per-block trial through the
real translator (Phase-56 trial ≡ gate, per block), then one
list write:

- TS: reuse Phase-56 `detectTsconfigProjects` (root + members,
  custom names user-confirmed, never guessed) → nested blocks,
  `-p` pinned per project. The Phase-56 multi-project precheck
  refusal is superseded for TS: wire a list instead of refusing.
- Single-project trees keep today's exact behavior and messages —
  one unscoped entry, bare step name; suffixed identities only
  when N > 1.
- `--refresh` re-discovers and re-trials, full re-sync: directory
  gone → loud drop (removal is real, config converges);
  directory persists but undiscoverable → refuse the write
  (discovery is broken, fail closed).

Fail-before: TS nested fixture wires N `-p` blocks; refresh
drop/refuse paths; single-project output byte-identical to
today. Live proof at close: tsc wired in this repo end to end
(trial → block → gate honors it), version + date + evidence
recorded — "working" means wired and honored (pre-existing
errors attribute foreign), not green.

Live proof (2026-12-13, `tsc` 7.0.2 via `npx --no-install`;
raw logs `/tmp/opencode/49s4-live/`, numbers durable here):
`runTscInit` refresh against this repo discovered 4 projects
(root + odf-attribution + odf-core + odf-core/tsconfig.tui),
all trials PASS through the real translator (root: 428
findings), and converted the legacy inert single block into
the 4-entry list in place (root entry re-pinned `-p
tsconfig.json`, findings preserved inert; 3 member blocks
added active). `runGate` then honored the wiring: three
namespaced member steps (`attribution:<project>`) ran clean.
The companion evaluator over the root producer split its
pre-existing errors 0 own / 224 foreign / 204 unattributable
(the unattributable share is uncommitted working-tree state
blaming no commit) — pre-existing errors attribute foreign,
as required. Root stays inert by the operator-owned refresh
rule until flipped.

In-repo re-test (2026-12-13, same session, built dist):
`df init-tsc --refresh .` against this repo is idempotent
(zero diff; live trials: root 427 findings through the
translator, 3 members 0). A deliberate type error in the odf-attribution
member made the real `verifyGate` (/df-verify path) FAIL with
`attribution:packages/odf-attribution/tsconfig.json: failed`
while the other member steps passed (root block unarmed,
`findings: false`); reverting it returned PASS with all
three namespaced steps green. Probe fully reverted.

## 6. Slice 5 — Go + manual declaration (companion flows)

- Go: enumerate `go.mod` files → one block per module (scope =
  module directory); single `go.mod` keeps today's single block.
- Every other matrix row: manual declaration only (scope + check +
  producer + format, trial-validated at write time) until its §9
  proof plus a discovery rule exist. Refresh re-sync extends to
  these entries unchanged.

Fail-before: Go multi-module fixture wires N blocks;
manual-declaration path trial-validates.

Revision (user-directed, 2026-12-13): the Go front end is deferred.
Operator Go projects carry their duties in a Makefile (`make check`
→ golangci-lint/vet/format-check), so the build system already owns
the verdict surface and a dedicated `go vet` producer front end
buys nothing there. Live probing also showed `go vet` diagnostics
land on stderr while every translator consumes stdout, and `-C`
module runs return module-relative paths blame cannot resolve from
the root — a Go front end would need a new translator plus
stream/path plumbing, none of which a Makefile-carried project
needs. Go projects wire through manual declaration instead
(check = the make target, producer = whatever emits findings in a
registered format). The enumeration row stays a recorded §9
obligation if a non-Makefile Go tree ever appears. Slice 5
therefore ships the manual-declaration front end only:
`/df-init-manual` (+ `df init-manual`) on all three hosts,
trial-validated through the real translator, refresh re-sync from
the re-declared quadruple.

Live proof (2026-12-13, `node` v22, built dist, temp tree):
`df init-manual --check "make check" --producer "sh producer.sh" --format tsc --scope sub`
trialed PASS (1 finding through the real tsc translator) and wired
the scoped block active; an unparseable producer wired inert with
the reason as a comment; missing required flags refused exit 1
writing nothing.

## 7. Slice 6 — reporting + docs + live matrix

- Gate output: per-block rows (entry, scope, verdict or
  skipped-as-out-of-scope, counts); skips named; unmatched files
  named. Green with skipped blocks must not read as full
  coverage. Findings trailer (plan 40) renders unchanged.
- `/df-status`: per-block rows (entry, scope, verdict or
  skipped, counts).
- User docs: multi-block wiring in the command reference +
  companion README flow surface; troubleshooting for the
  unmatched fail-closed and the overlap refusal.
- Live matrix (§9 evidence bar, version + date + evidence
  location per row): TS nested disagreement + root overlap on
  live trees, Go single-module `go vet` clean, repo-wide
  semgrep single-invocation — re-run live at implementation
  time (slice-0 numbers do not carry forward). Unavailable rows
  stay recorded obligations, not claims.
- Full gate green (check, lint:md, lint:dup, typecheck, test,
  build), peer-review battery reconciled, committed locally.

### Slice 6 reporting + live matrix — RESULT (2026-12-13)

Reporting shipped: per-block rows (entry, scope, verdict or
skipped-out-of-scope, counts) in gate output on both fold paths
(foreign pass note and blocking appendix) whenever several blocks
are armed or any block skipped — a lone unconditional block stays
byte-identical; skipped blocks carry the note on their step line
(`passed — out-of-scope (no changed files in scope)`) so a green
gate never reads as full coverage; unmatched files remain named
fail-closed. `/df-status` renders the last evaluation's rows.
Unit-pinned in `attribution-loop.test.ts` (6 slice-6 tests) and
`format-status.test.ts` (2 tests).

Live matrix (re-run 2026-12-13; raw logs `/tmp/opencode/s6-matrix/`
— session-scoped, numbers here are the durable record):

| Row | Producer + version | Result |
|-----|--------------------|--------|
| TS nested disagreement | `tsc` 7.0.2 (repo `node_modules`) | Synthetic monorepo: root `-p` (strict:false) exit 0 over `packages/a/src/bad.ts`; member `-p` (strict:true) exit 1, `TS2322` same file — innermost-wins load-bearing. `df init-tsc` wired the 2-entry list live (member block scoped `packages/a`, trial PASS 1 finding; root block PASS 0 findings) |
| TS root overlap refusal | core config load (built dist) | `packages/*/src` vs `packages/odf-core/*` (format `tsc`) → REFUSED "partially overlaps … Nest one scope inside the other or make them disjoint" |
| Go single-module clean | `go` 1.27.5 (`go vet`) | Clean module: vet exit 0; `df init-manual --format tsc` trial PASS (0 findings), block active. Dirty variant recorded as obligation: vet diagnostic shape (`main.go:6:14: …`) is unparseable by the tsc translator → inert write; Go findings need their own translator shape before any Go detection row can claim coverage |
| Repo-wide semgrep single invocation | `semgrep` 1.189.0 | `semgrep scan --sarif --quiet --config <probe-rule.yaml> packages/odf-core/src packages/odf-attribution/src <fixture-dir>` (one invocation): repo srcs clean (0 results), 2 fixture findings translated through the real `sarif` translator, zero throws |

## 8. Post-implementation review addendum (2026-12-13)

An efficiency/robustness/gaps review of slices 1–6 (three-reviewer
battery; evidence GROUNDED under independent reproduction) landed
five fix batches. Recorded here because two change slice contracts:

- **A — load-grammar at the manual boundary (contract fix).**
  `normalizeAttributionScope` ran for inert entries too, so a
  hand-edited or manual-written inert block with a malformed scope
  bricked every later load — against §2 ("an inert block never
  runs, so retaining one must not brick load"). Inert entries now
  keep their raw scope at load (arming re-runs the refusal), and
  `/df-init-manual` validates scope grammar + `{files}` in its
  precheck before any trial/write, writing the canonical scope.
  Refresh identity compares canonical scopes, so a
  differently-spelled equal scope re-syncs instead of appending a
  duplicate that bricks on the duplicate-name refusal. Drive-relative
  scopes (`C:foo`) refuse as absolute; effective step identity
  (name ?? scope ?? `#index`) is validated unique among armed
  entries at load.
- **B — selection before checks (spec change).** Scope selection
  now runs before attribution checks launch: a scoped block owning
  no changed file is skipped *without running its check*. Previously
  its failed check blocked the gate forever (producer never ran, so
  blame could never waive it) and every idle paid the wasted run.
  The skip stays loud (step line + row). The slice-6 test codifying
  "skipped + check failed blocks" was rewritten to the new contract.
- **C — efficiency.** The companion evaluator partitions findings
  to the entry's slice before blame (a root entry no longer
  double-reports a member's findings); a completed gate check
  threads its stdout into the evaluator when producer ≡ check
  (identical command no longer runs twice per failed entry — the
  failure-memo replay path still re-runs, having no stdout to
  thread); the gate computes selection once and reuses it for its
  rows; scope normalization is memoized; the harness fold maps
  entries through bounded concurrency (4) like the gate checks
  (which are now bounded the same way); breakdown-diagnosis git
  reads run once per evaluation.
- **D — robustness.** Unknown evaluator errors now restore the
  full pre-evaluation snapshot (rows + pass cache + failure memo)
  before propagating, so repeated throws cannot burn memo reuses.
  Producer exit codes above 1 fail closed (fatal/partial output is
  never attributed). The overlap algebra handles variable-depth
  `**` intersection/containment exactly; case/symlink scope
  aliasing is a documented lexical limitation. Tests pin:
  per-entry unknown-throw restore, equal-specificity tie-break,
  abort during the producer run, fatal-exit fail-closed.
- **E — pattern/docs.** OpenCode and DSH init dispatch factored to
  one registrar per adapter (Pi's plan-48 shape); `bin/df`
  detection commands table-driven with one outcome printer and the
  companion-exported manual flag set; stale companion README tsc
  section and "merges the block" wording corrected; shared
  `attributionScopeLabel`/`attributionEntryLabel` derivations.

Verification: full ladder green on the final tree (check, dup,
typecheck, test, build, lint:md); battery in the review artifact.

## 9. Tracker

Checklist Phase 57: 57.1 schema (slice 1),
57.2 selection (slice 2), 57.3 gate loop (slice 3), 57.4 TS
lists (slice 4), 57.5 Go + manual (slice 5), 57.6 reporting +
matrix (slice 6), 57.7 battery and commit.
