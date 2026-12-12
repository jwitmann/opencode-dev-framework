# Plan 47 — Multi-project attribution

Kind: thinking/direction plan. Status: PROPOSAL (2026-12-12).

Promotes the "monorepo / multi-config attribution" notes entry
(`docs/plans/08-notes.md`, 2026-12-12, uncommitted) into a designed
direction. Nothing here is gospel yet; implementation needs an APPROVED
detailed plan first.

## 1. Demand (the gate condition, met twice)

The notes entry demand-gated on "a concrete monorepo user asking for
it." Two cases, both live:

- **This repo.** 4 tsconfig projects (root, odf-core, tui,
  attribution). `/df-init-tsc` refuses live — "no single `-p` covers
  it. Nothing written." (Worked session 9.)
- **operator-memory (vcc-brain).** 8 tsconfig projects (root + 7
  packages) under **non-canonical filenames** (`tsconfig.check.json`).
  A filename-exact enumerator finds zero projects there and misreports
  the tree as having no tsc — a silent miss, worse than a refusal.

A TS monorepo with per-package projects is the default layout, not the
edge. The demand condition is met.

## 2. Goals

- **Versatility.** The shape serves every producer, not tsc-only:
  per-package tsc, per-directory semgrep (the 12k-file scan story —
  scoping the scan to changed packages), per-dir eslint, polyglot trees
  (TS next to Go). One mechanism, no per-producer forks.
- **Robustness.** Every failure mode fails closed: discovery that finds
  nothing where TS signals exist warns instead of wiring; overlapping
  scopes refuse at init instead of double-blaming; skipped scopes report
  instead of passing silently. Budgets bound effort, never verdicts.
- **Flexibility.** Auto-discovery where filenames are canonical,
  explicit declaration where they are not (`tsconfig.check.json` cannot
  be guessed); per-block refresh; old single-block configs keep working
  untouched.

## 3. Non-goals

- No per-finding severity axis (rejected ground — the gate answers
  *whose*, not *how bad*).
- No shell fan-out (`a && b` in one producer string): `splitCommand` is
  argv-only by design, and routing producers through a shell would drag
  in the dangerous-command surface the plugin avoids. Multi-project
  means multi-block, not a clever string.
- No nested-config merging (one project, one config file stands).

## 4. Shape

`gate.attribution` becomes a list. Each entry carries its own scope plus
its own `check`/`producer` (and `format`, hence translator):

```yaml
gate:
  attribution:
    - scope: "packages/odf-core"
      check: "npx tsc --noEmit --pretty false -p packages/odf-core/tsconfig.json"
      producer: "npx tsc --noEmit --pretty false -p packages/odf-core/tsconfig.json"
      format: tsc
```

Scope is a directory prefix; the translator/format choice already
implies the language, so no separate language key. Back-compat: a
single map normalizes to a one-entry list scoped at root — old configs
behave byte-identically, the list shape is opt-in and inert.

## 5. Scope semantics

- **Run-if-intersect.** A block runs only when the session's changed
  files intersect its scope. An untouched scope *skips* — it never
  passes, since a skipped scope claims nothing.
- **Skips report.** Gate output names which blocks ran and which were
  out of scope. A green gate with three skipped blocks must not read as
  full coverage.
- **AND fail-closed.** Any block fails → gate fails. The
  check→producer→translator→blame→verdict pipeline is reused untouched,
  run N times; calibration from the notes entry stands (wide but
  shallow).
- **Overlap refuses at init.** Two blocks claiming the same file would
  double-blame it. The wizard detects intersecting scopes and refuses
  instead of wiring — the same honesty as the current multi-project
  refusal, one level down.

## 6. Discovery (the operator-memory lesson)

- Canonical layout (`tsconfig.json` per project): enumerate, propose,
  trial each, wire all.
- Non-canonical layout (`tsconfig.check.json`, custom names): the
  wizard proposes candidates but the user declares which config is each
  project's typecheck entry. Discovery never guesses.
- **Zero-found is loud.** Enumerator finds nothing but the tree signals
  TS (package.json types, `.ts` files, tsc binary): warn that no
  projects were discovered and stop — never wire a root guess, never
  stay silent. The current refusal path extends to cover this.

## 7. Init wiring

- Per-block trial through the real translator (the Phase 56 contract:
  trial ≡ gate scope, now per block), then one list write.
- `--refresh` re-discovers and re-trials: per-block granularity where
  cheap, full re-sync as the default. Refresh that finds a new project
  says so; one that loses a project refuses to silently drop it.
- Single-project trees keep today's exact behavior (one-entry list,
  same messages).

## 8. Reporting

Per-block rows in gate output and `/df-status`: scope, verdict or
skipped-as-out-of-scope, finding counts. The Findings trailer (Plan 40)
renders per blocking reason across blocks unchanged — reasons already
carry their origin.

## 9. Baselines × N

Coupled to the stale-baseline notes entry, multiplied: each block with
a baseline needs its own tag resolution and staleness signal. Lands
with selection and init or not at all (the "cannot be sliced
painlessly" constraint stands).

## 10. Open questions

1. Scope key form: bare directory prefix, or allow glob lists per
   block? (Prefix covers both reference trees; globs add expressiveness
   at matcher-complexity cost.)
2. `--refresh` default granularity: full re-sync always, or per-block
   with an explicit `--all`?
3. Lost-project handling on refresh: refuse the write, or drop with a
   loud warning plus a re-add path?
4. Cross-block overlap through symlinks/workspaces: resolve realpaths
   at init, or document the limitation?
5. Per-block `findings:` kill-switch, or is scope-intersection enough
   control?

## 11. Relation to prior work

- Plan 46 (producer init commands): the per-producer front ends this
  reuses per block.
- Phase 56 (`-p` pinning + refusal, `e0ced40`): the single-project
  mechanism and the refusal this generalizes.
- Worked session 9: the dogfood record both reference trees extend.
- Plan 40 (Findings trailer): renders across blocks unchanged.
- Stale-baseline notes entry: the ×N coupling.
