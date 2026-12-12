# Plan 47 — Multi-project attribution

Kind: thinking/direction plan. Status: PROPOSAL (2026-12-12).

Promotes the "monorepo / multi-config attribution" notes entry
(`docs/plans/08-notes.md`, 2026-12-12, uncommitted) into a designed
direction covering every ecosystem and layout this session surveyed.
Nothing here is gospel yet; implementation needs an APPROVED detailed
plan first.

## 1. Demand (the gate condition, met)

The notes entry demand-gated on "a concrete monorepo user asking for
it" — requested in-session 2026-12-12 ("can I use TSC here?", "should
the core have something like that?"). Reference trees, all live:

| Tree | Layout | Shape needed |
|------|--------|--------------|
| This repo | 4 tsconfig projects, canonical names | List (refusal observed live, session 9) |
| operator-memory | 8 tsconfig projects, `tsconfig.check.json` names | List + declared discovery (custom names match as siblings; undeclared dirs stay invisible, extends-bases over-count) |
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
| TS monorepo, canonical names | N blocks, auto-discovered |
| TS monorepo, custom names | N blocks, user-declared (discovery proposes, never guesses) |
| Python uv workspace | **Mixed list**: 1 root ruff block + N mypy blocks |
| PHP composer monorepo | N PHPStan blocks (raw `file:line:message` ≈ tsc-shaped translator) |
| Rust workspace | 1 block (tool fans out; `--message-format=json` spans) |
| Go single-module | 1 block (`go vet ./...`; the §4 normalization in practice) |
| Go multi-module | N blocks, scope = module directory |
| Java Gradle multi-module | N blocks (per-module checks; Checkstyle/SpotBugs repo-wide where configured as shape 1) |
| C# solution | 1 block (`dotnet build`/`test` on the `.sln` fans out internally — shape 3 alongside Cargo) |
| Polyglot (TS + Go, etc.) | Mixed list across translators |

The Python row is the versatility proof: entries are independent
`scope`/`check`/`producer`/`format` triples and mix freely in one
list. Unlisted languages map to the same three shapes (e.g. Gradle
modules are shape 2); the matrix grows by row, never by mechanism.
Tool output formats above are claimed dispositions — §9 requires live
proof per row before any init front end is built.

## 4. Shape

```yaml
gate:
  attribution:
    - scope: "packages/odf-core"
      check: "npx tsc --noEmit --pretty false -p packages/odf-core/tsconfig.json"
      producer: "npx tsc --noEmit --pretty false -p packages/odf-core/tsconfig.json"
      format: tsc
```

Scope is a directory prefix compiling through the shared glob matcher
(`compileGlobMatchers`) — prefix is shorthand, not a second matcher.
The `format`/translator choice already implies the language, so no
language key. Back-compat: a single map normalizes to a one-entry list
scoped at root — the `normalizeCommandMap` single→structured idiom
applied to attribution. Byte-identical behavior, opt-in and inert.
Migration surface (for the detailed plan): a zod union (map | list) at
the attribution schema, per-entry validation generalized out of the
single-block `assertAttributionConfig`, and the read/write/refresh
paths generalized from mapping to sequence. Flat-shape configs carry
no attribution keys and stay refused, as today.

## 5. Scope semantics

- **Run-if-intersect.** A block runs only when the session's changed
  files intersect its scope. An untouched scope *skips* — it never
  passes, since a skipped scope claims nothing.
- **Skips report.** Gate output names which blocks ran and which were
  out of scope. Green with skipped blocks must not read as full
  coverage.
- **AND fail-closed.** Any block fails → gate fails. The
  check→producer→translator→blame→verdict pipeline is reused untouched,
  run N times.
- **Same-translator overlap refuses at init.** Two blocks with the
  same `format` claiming the same file would double-blame one finding.
  Intersecting scopes (realpath-resolved) within one translator refuse
  to wire — the current multi-project refusal, one level down.
  Cross-translator overlap is allowed: findings are namespaced by
  producer, so ruff and mypy blame *different findings* on the same
  file, never the same finding twice (this is what §3's Python row
  wires).
- **Unmatched files are reported unattributed.** Changed files matching
  no scope appear in gate output as unattributed — the gap named, not
  silent. Whether that fails closed or passes with the gap named is a
  detailed-plan decision; the report must make green-with-gaps
  unmistakable either way.

## 6. Discovery (per ecosystem, one rule each)

| Signal | Projects are | Discovery |
|--------|--------------|-----------|
| `tsconfig*.json` files | Each config (canonical or custom name) | Enumerate root + declared-workspace configs; custom names proposed, user confirms each project's entry; extends-only bases excluded (not projects — counting them false-refuses single-project trees) |
| `pyproject.toml` (uv `[tool.uv.workspace]`) | Workspace members | Manifest cross-check: members without discovered config warn |
| `composer.json` + `phpstan.neon`/`psalm.xml` | Each analysis config | Enumerate configs, scope = containing directory |
| `Cargo.toml` `[workspace]` | Members | Manifest cross-check; collapses to §2 shape 3 by default (one block), per-member blocks only if the user declares scopes |
| `go.mod` files | Each module | Enumerate; single `go.mod` = single block, no list needed |

**Zero-found is loud, everywhere.** Nothing enumerated but the tree
signals the language (sources present, binary runnable, manifest
exists): warn what was looked for and stop. Never wire a root guess,
never stay silent. Absence handling follows the one existing rule —
never guess from absence (the single-project flow already reads broken
config as absent and refuses the same way); the detailed plan states
both as a single absence behavior. The operator-memory case (custom
names outside declared workspaces stay invisible; extends-bases count
as projects they aren't) is the standing example of why.

**Partial failure is per-block.** A trial that fails on one project
wires the projects that passed and reports the failure loudly — one
broken package must not hold the other seven hostage. Gate-time,
established behavior holds per block: a crashing producer fails its
block, failing the gate.

## 7. Init, refresh, reporting

- Per-block trial through the real translator (the Phase 56 contract —
  trial ≡ gate scope — applied per block), then one list write.
- `--refresh` re-discovers and re-trials, full re-sync by default. A
  newly found project is reported; a lost project drops loudly when
  its directory is gone (removal is real, config converges) and
  refuses the write when the directory persists but is undiscoverable
  (discovery is broken, fail closed).
- Single-project trees keep today's exact behavior and messages — a
  one-entry list keeps the bare `attribution` step name; suffixed
  identities apply only when N > 1.
- Per-block rows in gate output and `/df-status` (scope, verdict or
  skipped-as-out-of-scope, counts). The Findings trailer (Plan 40)
  renders per blocking reason across blocks unchanged.
- **Step identity follows the suffixed-name precedent.** N blocks under
  one config key need distinct gate-step identities: adopt the
  `acceptance:<name>` pattern (`gate.ts`, `AcceptanceCheck[]`) rather
  than running N steps under one bare `"attribution"` name, which would
  collide in step summaries.

## 8. Baselines × N

Coupled to the stale-baseline notes entry, multiplied: each block with
a baseline needs its own tag resolution and staleness signal. Lands
with selection and init or not at all.

## 9. Verification obligations (what "solid" enforces)

Future implementers inherit the evidence bar, generalized from Phase
56:

- No translator without a live-output proof on a real tree
  (precedent: 487 lines → 390 findings, 41 multi-line, zero throws).
- No matrix row without running that ecosystem's producer on that
  layout and recording version + date + evidence location.
- No scope semantic without a fail-before test (refusal paths
  included: same-translator overlap, zero-found,
  present-but-undiscoverable).

## 10. Open questions

None standing. Closed:

- Scope key form — directory prefix compiling through
  `compileGlobMatchers`, no second matcher.
- Baselines are per-block-optional, not a second system — each block
  declares its own baseline or none (tags grandfather, blame
  attributes; green blocks need no baseline). No separate plan.
- No kill-switch question — `findings` governs arming, scope governs
  selection; the list replicates both.
- Lost-project on refresh — drop-if-gone (directory no longer exists:
  removal is real, drop loudly, config converges), refuse-if-present
  (directory exists but undiscoverable: discovery is broken, fail
  closed).

## 11. Relation to prior work

- Plan 46 (producer init commands): the per-producer front ends this
  reuses per block.
- Phase 56 (`-p` pinning + refusal, `e0ced40`): the single-project
  mechanism and the refusal this generalizes.
- Worked session 9: the dogfood record the reference trees extend.
- Plan 40 (Findings trailer): renders across blocks unchanged.
- Stale-baseline notes entry: the ×N coupling.
