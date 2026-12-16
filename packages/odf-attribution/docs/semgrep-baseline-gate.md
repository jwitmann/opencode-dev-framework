# Worked session: Semgrep new-findings-only as a gate check

> **Not recommended for gate wiring (2026-12-16).** `/df-init-semgrep`
> no longer wires `--baseline-commit`: attribution blame already reports
> pre-session findings as notices, while Semgrep 1.189.0's baseline
> rewrites the worktree on a clean repo (`git reset --hard` to merge-base
> and back, bumping mtimes) and skips unstaged edits (caveat 2 below).
> See [producer-recipe.md](producer-recipe.md#legacy-findings-blame-not---baseline-commit).
> The session below records the observed behavior of the flag itself.

Semgrep's `--baseline-commit` used as a framework gate command on a
disposable repo (`/tmp`, not this repo): one legacy finding, one
agent turn adding a new violation plus a pure file move. Semgrep
1.189.0, local rule (`eval(...)` → ERROR), real output trimmed.

## Setup

```bash
git init demo && cd demo
# rules.yml: one rule, id no-eval, pattern eval(...), severity ERROR
# legacy.py (committed): def old_path(x): return eval(x)
# app.py (committed):     def double(x): return x * 2
git add -A && git commit -m baseline   # 604a86c
```

Gate wiring (the enforcement half — block wording, `Rerun:` line, and
the `--error` footgun — was already proven headlessly 2026-12-10 and
is not re-run here):

```yaml
# .dev-framework.yml
commands:
  test: "git add -A && semgrep scan --error --baseline-commit <base> --config rules.yml"
```

`git add -A` is load-bearing, not hygiene — see caveat 2 below. Use a
fixed `<base>` (release tag), not a moving ref.

## What happened

The agent turn commits two things: a new `eval` in `app.py`, and a
pure `git mv legacy.py moved/legacy.py` (content untouched). The
baseline scan then reports exactly one finding and exits 1:

```text
app.py
 ❯❯❱ no-eval
        ❰❰ Blocking ❱❱
        eval() is banned here

          5┆ return eval(x)

exit=1
```

The full matrix, each row observed:

| Working tree vs baseline | Scan scope | Result |
|---|---|---|
| New `eval` in `app.py`, committed | whole changed-file set | 1 finding (`app.py:5`), exit 1 — blocks |
| Legacy `eval`, untouched | — | silent — grandfathered, correctly |
| Pure `git mv`, content identical, committed | — | silent — moves are not findings |
| New `eval`, **unstaged**, file otherwise untouched | 0 files scanned | **exit 0 — invisible** |
| Same change **staged** (`git add`), uncommitted | 1 file scanned | 1 finding, exit 1 — blocks |

JSON (`--json`) confirms the machine surface: `results[].path`,
`start.line`, `check_id`. SARIF (`--sarif`) carries the span the
Phase 2 bridge will consume:

```json
{ "ruleId": "no-eval", "uri": "app.py",
  "region": { "startLine": 5, "startColumn": 12,
              "endLine": 5, "endColumn": 19,
              "snippet": { "text": "    return eval(x)" } },
  "message": "eval() is banned here" }
```

## Two caveats, both load-bearing

1. **Moves are free; edits are not.** A pure move never reports —
   semgrep matches finding content, not just file+line, so the
   feared "refactor lights up the gate" case does not occur. Move the
   line *and* change it and it correctly reports as new.
2. **Stage before you scan.** `--baseline-commit` scopes the scan to
   files changed against the baseline *through the index*: an
   unstaged edit to an otherwise-untouched file scans zero files and
   exits 0 — a silent pass, the exact footgun class as the missing
   `--error`. The recipe's `git add -A` exists for this reason. If
   staging from a gate command bothers you, commit-first workflows
   get the same coverage for free (everything the gate sees is
   already committed).

## Why this matters

This is the semguard gate without semguard: commit-granularity
new-findings-only plus the framework's reveal-don't-hide posture, on
boring versioned tooling teams already run in CI. No daemon, no
633 MB dependency, no upstream wait — `semgrep scan --error
--baseline-commit` has been shippable since before Phase 2 was
unblocked.

Note 2026-12-11: the SARIF span bridge this section originally
called remaining work has since shipped — translators carry each
finding's region into the block (see the recipe's span-attributed
review rows). The observed matrix above stands.
