# Plan 47 — Multi-project attribution

Kind: thinking/direction plan. Status: SUPERSEDED (2026-12-16) —
direction fulfilled via plan 48 (IMPLEMENTED 2026-12-12) and plan
49 (implementation); multi-project attribution shipped. This doc
remains the design record, not an open proposal.

Promotes the "monorepo / multi-config attribution" notes entry
(`docs/plans/08-notes.md`, 2026-12-12, uncommitted) into a designed
direction covering every ecosystem and layout this session surveyed.
Nothing here is gospel yet; implementation needs an APPROVED detailed
plan first. Revised after a final-pass review (2026-12-12) that found
the first draft unsquared on overlap, identity, normalization,
triggering, aggregation, and completeness — all addressed below with
no new config machinery beyond one optional field.

## 1. Demand (the gate condition, met)

The notes entry demand-gated on "a concrete monorepo user asking for
it" — requested in-session 2026-12-12 ("can I use TSC here?", "should
the core have something like that?"). Reference trees, all live:

| Tree | Layout | Shape needed |
|------|--------|--------------|
| This repo | Root + per-package tsconfig projects | Nested list (root scope contains member scopes; §5 innermost-wins) |
| operator-memory | 8 tsconfig projects, `tsconfig.check.json` names | List + declared discovery (custom names match as siblings; undeclared dirs stay invisible) |
| finnomena, animeRSS, tvmRSS | Single-module Go ×3 | Single block each (normalization target, not demand) |

## 2. The three shapes (everything maps to one)

Surveyed: TS, Python (uv workspaces), PHP (composer monorepos), Rust
(cargo workspaces), Go (single/multi-module), Java (Gradle modules),
C# (solutions). Every checker in every ecosystem is one of:

1. **Repo-wide scanner.** One invocation covers the tree: semgrep,
   eslint (flat), ruff (discovers nested configs itself), `go vet
   ./...` in a single module. → One root-scoped block.
2. **Project-scoped checker.** One invocation covers one project:
   `tsc -p`, per-package mypy, per-neon PHPStan, multi-module `go vet`.
   → One block per project, scope = project directory.
3. **Tool-internal fan-out.** One invocation, the tool iterates members:
   `cargo clippy --workspace` / `cargo test --workspace`, one JSON
   diagnostics stream. → One block; the producer fans out itself.

Shell fan-out (`a && b` in one producer string) is not a fourth shape:
`splitCommand` is argv-only by design, and a shell would drag in the
dangerous-command surface the plugin avoids. Multi-project means
multi-block — or a tool that already iterates.

## 3. Coverage matrix

| Layout | Disposition |
|--------|-------------|
| TS single-project | 1 block, `-p` pinned (today, `e0ced40`) |
| TS monorepo, root + members | Nested list, innermost scope wins (§5) |
| TS monorepo, custom names | N blocks, user-declared (discovery proposes, never guesses) |
| Python uv workspace | **Mixed list**: 1 root ruff block + N mypy blocks |
| PHP composer monorepo | N PHPStan blocks (raw `file:line:message` ≈ tsc-shaped translator); Psalm deferred — signal only, no translator, manual wiring refused until one exists |
| Rust workspace | 1 block (tool fans out; `--message-format=json` spans) |
| Go single-module | 1 block (`go vet ./...`; the §4 normalization in practice) |
| Go multi-module | N blocks, scope = module directory |
| Java Gradle multi-module | N blocks, manual declaration only (auto-discovery deferred) |
| C# solution | 1 block, manual declaration only (shape 3 alongside Cargo; auto-discovery deferred) |
| Polyglot (TS + Go, etc.) | Mixed list across translators |

The Python row is the versatility proof: entries are independent
`scope`/`check`/`producer`/`format` triples and mix freely in one
list. Unlisted languages map to the same three shapes; the matrix
grows by row, never by mechanism. Tool output formats above are
claimed dispositions — §9 requires live proof per row before any init
front end is built. Rows marked manual/deferred need that proof plus
a discovery rule before init supports them.

## 4. Shape

```yaml
gate:
  attribution:
    - name: "odf-core"          # optional; defaults to scope. Namespaces keys (below)
      scope: "packages/odf-core" # directory + descendants; absent = unconditional (legacy)
      findings: true             # per-entry arming, replicated from today
      check: "npx tsc --noEmit --pretty false -p packages/odf-core/tsconfig.json"
      producer: "npx tsc --noEmit --pretty false -p packages/odf-core/tsconfig.json"
      format: tsc                # translator key only — not language, not identity
```

Scope is a directory prefix compiling through the shared glob matcher
(`compileGlobMatchers`) — `scope: dir` expands to `dir` and
descendants, prefix is shorthand, not a second matcher. No language
key: nothing in the mechanism needs it. Back-compat: a single map
normalizes to a one-entry list with **no scope** — absent scope means
unconditional, preserving today's behavior exactly (including running
on an empty changed set when `skip_unchanged` is false).
Byte-identical, opt-in, inert; the `normalizeCommandMap`
single→structured idiom applied to attribution. Migration surface
(for the detailed plan): a zod union (map | list) at the attribution
schema, per-entry validation generalized out of the single-block
`assertAttributionConfig`, and the read/write/refresh paths
generalized from mapping to sequence. Flat-shape configs carry no
attribution keys and stay refused, as today.

## 5. Scope semantics

- **Run-if-intersect.** A scoped block runs only when the session's
  changed files intersect its scope. An unscoped block (legacy
  normalization) runs unconditionally, as today. An untouched scoped
  block *skips* — it never passes, since a skipped scope claims
  nothing.
- **Innermost wins.** Nested same-format scopes resolve to the most
  specific match (the nested-config precedent: eslint, ruff). A file
  belongs to exactly one block per translator — the most authoritative
  program for that file. This repo's root-plus-members wires as nested
  blocks, not as a refusal.
- **Partial overlap refuses at init.** Scopes that intersect without
  nesting, within one translator, would double-report the intersection
  — refuse to wire, loud. The current multi-project refusal, one level
  down. Exact duplicates (same scope, format, and producer) refuse the
  same way.
- **Entry-namespaced keys.** Finding, race, and notice keys gain the
  entry name, so cross-entry findings never collide and
  same-file/different-producer findings blame independently. `format`
  stays a translator key; entry `name` (default: scope) is the
  identity. No runtime dedup engine, no coverage-aware validation —
  init-time checks only.
- **Outer aggregator (new), inner reuse (untouched).** Translation,
  blame, and split run per block unchanged; the all-foreign
  early-return and single notice key do not survive N blocks as-is.
  The detailed plan specifies one outer aggregator: evaluate every
  armed block, AND over post-attribution block verdicts, one combined
  foreign notice only when no session-attributed or unattributable
  failure remains. The trigger generalizes with it: the harness arms
  on entry identity (step-name prefix), not bare-name equality.
- **Skips report.** Gate output names which blocks ran, which were out
  of scope, and which entries are unscoped-always-run. Green with
  skipped blocks must not read as full coverage.
- **Unmatched files are reported unattributed.** Changed files matching
  no scope appear in gate output as unattributed — the gap named, not
  silent. Whether that fails closed or passes with the gap named is a
  standing detailed-plan decision either way.

No dependency-graph fan-out: selection is scope-only. A change in A
that breaks dependent B is B's own session to catch; manifest edits
match the scope containing the manifest file itself. Dependency
tracking is a build system's job — explicitly out.

## 6. Discovery (per ecosystem, one rule each)

| Signal | Projects are | Discovery |
|--------|--------------|-----------|
| `tsconfig.json` + `tsconfig.*.json` siblings | Each config (canonical or custom name) | Enumerate root + declared-workspace configs; custom names proposed, user confirms each project's entry; extended-by-another non-plain configs treated as shared bases (an inference, not an observable — the detector does not inspect `include`/`files`); plain `tsconfig.json` never demoted |
| `pyproject.toml` (uv `[tool.uv.workspace]`) | Workspace members | Manifest cross-check: members without discovered config warn |
| `composer.json` + `phpstan.neon` | Each analysis config | Enumerate configs, scope = containing directory |
| `psalm.xml` | — | Signal only until a translator exists (see §3) |
| `Cargo.toml` `[workspace]` | Members | Manifest cross-check; collapses to §2 shape 3 by default (one block), per-member blocks only if the user declares scopes |
| `go.mod` files | Each module | Enumerate; single `go.mod` = single block, no list needed |
| Gradle modules, `.sln` | — | Manual declaration only (see §3) |

**Zero-found is loud, everywhere.** Nothing enumerated but the tree
signals the language (sources present, binary runnable, manifest
exists): warn what was looked for and stop. Never wire a root guess,
never stay silent. Absence handling follows the one existing rule —
never guess from absence; the detailed plan states the single-project
and multi-project absence behaviors as one rule. Historical note: the
extends-base over-count cited in earlier drafts was fixed in
`721b155` (extended-by-another exclusion); the remaining invisible
cases are undeclared workspace dirs and strict-JSON-unparseable
(JSONC, unreadable) configs, which keep their votes and degrade to
loud refusal.

**Partial failure is per-block.** A trial that fails on one project
wires the projects that passed as active and writes the failed ones
inert with the reason (today's failed-trial behavior, per entry) —
one broken package must not hold the other seven hostage, and a
failed trial must not disarm silently either. Gate-time, established
behavior holds per block: a crashing producer fails its block,
failing the gate.

## 7. Init, refresh, reporting

- Per-block trial through the real translator (the Phase 56 contract —
  trial ≡ gate scope — applied per block), then one list write.
- `--refresh` re-discovers and re-trials, full re-sync by default. A
  newly found project is reported; a lost project drops loudly when
  its directory is gone (removal is real, config converges) and
  refuses the write when the directory persists but is undiscoverable
  (discovery is broken, fail closed).
- Single-project trees keep today's exact behavior and messages — a
  one-entry list keeps the bare `attribution` step name and
  unconditional run; suffixed identities apply only when N > 1.
  Fresh init on a single-project tree writes one unscoped entry;
  scopes are written only when N > 1, so a later second project
  arrives via refresh re-discovery, not via a behavior-changing
  first write.
- Per-block rows in gate output and `/df-status` (entry, scope,
  verdict or skipped-as-out-of-scope, counts). The Findings trailer
  (Plan 40) renders per blocking reason across blocks unchanged.

## 8. Baselines × N

Per-block-optional, not a second system: each block declares its own
baseline or none (tags grandfather, blame attributes; green blocks
need no baseline). No separate plan. What the detailed plan still
decides: the per-block tag/threshold/reporting-surface parameters
inherited from the stale-baseline notes entry, and the state home for
tag/resolved-commit per entry (current block state carries only
config path, flag, and findings/check/producer/format).

## 9. Verification obligations (what "solid" enforces)

Future implementers inherit the evidence bar, generalized from Phase
56:

- No translator without a live-output proof on a real tree
  (precedent: 487 lines → 390 findings, 41 multi-line, zero throws).
- No matrix row without running that ecosystem's producer on that
  layout and recording version + date + evidence location.
- No scope semantic without a fail-before test: innermost-wins
  nesting, partial-overlap refusal, exact-duplicate refusal,
  zero-found, present-but-undiscoverable, normalized-root
  unconditional run (`skip_unchanged: false`, empty changed set),
  descendant expansion (nested files, dotfiles), entry-namespaced
  keys, nested-program disagreement (root `-p` vs member `-p` on a
  member file — most-authoritative-wins confronted with live output),
  and the outer aggregator (all-foreign across blocks,
  combined notice).

## 10. Open questions

Standing detailed-plan decisions (not direction-level questions —
the direction is settled):

- Unmatched-file verdict: lean fail-closed, following the single-block
  precedent — `labelFinding` (`attribution.ts`) is fail-closed
  ("unattributed proves nothing"), own + unattributable form the
  blocking session set, and absent session tracking fails closed
  (`harness.ts`: unattributable findings block). Pass-with-gap-named
  stays the rejected alternative for the detailed plan to confirm.
- Baseline parameters per entry: tag/threshold/reporting surface
  still open; state home leans session-local/private (a resolved
  commit is per-member refresh-time state, not committed data — cf.
  runtime snapshots, block-store) for the detailed plan to confirm.
- The rest is closed: scope form (prefix via shared matcher);
  baselines per-block-optional; no kill-switch question (`findings`
  governs arming, scope governs selection); refresh drop-if-gone /
  refuse-if-present.

## 11. Relation to prior work

## 12. Slice 0 spike — RESULT: GO (2026-12-12, live, read-only, no product edits)

Scope per user choice 2026-12-12: nested proof + matrix sweep over
available trees/toolchains. Raw logs: `/tmp/odf-47-slice0/`
(session-scoped); the numbers below are the durable record.

| Matrix row | Producer + version | Tree | Result |
|------------|--------------------|------|--------|
| TS monorepo, nested disagreement | `tsc` 7.0.2 (this repo's `node_modules`) | Synthetic `/tmp` pair: root `strict: false` incl. `pkg/**`, member `strict: true` | Root `-p` exit 0, member `-p` exit 1 (`TS2322` on the same file) — same file, different verdict per program; innermost-wins is load-bearing, not academic |
| TS monorepo, root + members | `tsc` 7.0.2 `--listFilesOnly` | This repo (root + 3 member configs) | 37/37 member-program files also in the root program — every member file sits under two programs, all resolved by §5 |
| TS monorepo, custom names | `tsc` 7.0.2 `--listFilesOnly` | operator-memory (root + 7 `tsconfig.check.json`, 8 projects enumerated live) | 47/48 helper-program files also in the root program; the 1 member-only file is `packages/helper/scripts/build.ts` (root-excluded script, still exactly-one-program — no overlap) |
| Go single-module | `go vet` go1.27.5 | finnomena (module `thaifa`, go 1.26.4), animeRSS (module `animeRSS`, go 1.25.0) | `go vet ./...` exit 0 on both, clean |
| Repo-wide scanner (shape 1) | `semgrep` 1.189.0 | This repo `packages/` (53 TS paths, local probe rule, offline) | One invocation covers the tree, exit 0, 0 findings |

Unavailable — recorded, not failed (no local tree and/or toolchain):
multi-module Go; Python uv workspace (`uv`/`ruff`/`mypy` absent, no
`pyproject.toml` trees found); PHP composer (no `composer.json`
trees, no phpstan); Rust/cargo, Gradle, C#/dotnet, eslint (toolchains
absent).

Go/no-go: GO for commissioning the detailed plan. No spike result
contradicts the direction; the unavailable rows stay §9 obligations
for implementers (or later spikes), not commission blockers.

- Plan 46 (producer init commands): the per-producer front ends this
  reuses per block (inner).
- Plan 48 (attribution ownership, APPROVED): prerequisite track —
  flows and evaluator live in the companion when 47 builds; list
  semantics extend them in place. 47 assumes 48 slices 0–3 landed.
- Phase 56 (`-p` pinning + refusal, `e0ced40`; base exclusion,
  `721b155`): the single-project mechanism and the refusal this
  generalizes.
- Worked session 9: the dogfood record the reference trees extend.
- Plan 40 (Findings trailer): renders across blocks unchanged.
- Stale-baseline notes entry: the ×N parameters.
