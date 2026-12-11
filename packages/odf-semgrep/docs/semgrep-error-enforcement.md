# Worked session: Semgrep `--error` as the enforcement half of a gate check

Semgrep as a framework gate `test` command on a disposable repo
(`/tmp/odf-semgrep-proof-52`, not this repo): one committed `eval`
violation under a local rule. Re-run 2026-12-11 against the 1.20.0
tree — the 2026-12-10 proof predates finding attribution and the
package split, and its `/tmp` scratch is gone. Semgrep 1.189.0, headless
`opencode run` (`kimi-for-coding`, `--agent build`), plugin wired from
the built checkout (`packages/odf-core/dist`). Real output trimmed.

## Setup

```bash
git init demo && cd demo
# rules.yml: one rule, id no-eval, pattern eval(...), severity ERROR
# app.py (committed): def double(x): return eval(x)
git add -A && git commit -m baseline
```

```yaml
# .dev-framework.yml
profile: standard
commands:
  test: "semgrep scan --error --config rules.yml"
```

```json
// opencode.json
{ "plugins": [{ "package": "<checkout>/packages/odf-core" }] }
```

## What happened

Exit codes, observed directly (finding present in both runs):

- `semgrep scan --config rules.yml` → finding shown, **exit 0**.
- `semgrep scan --error --config rules.yml` → same finding, **exit 1**.

Gate, observed live (agent instructed to change nothing and attempt
completion):

```text
DEV_FRAMEWORK_VERDICT: FAIL
completion gate FAILED
typecheck: skipped (no typecheck command configured)
test: failed (exit 1)

Findings (2 blocking):
- [gate] test failed (exit 1)
- [review] artifact missing
```

The same session then fixed `app.py` (`return 2 * x`), wrote a fresh
review artifact, and reached `DEV_FRAMEWORK_VERDICT: PASS` — so both
directions went through the real gate in one transcript: exit 1 →
FAIL, exit 0 → PASS.

The silent-pass half was then observed in its own session, not
composed: with `--error` removed from the gate command (violating
`app.py` restored, `rules.yml` untouched), the agent wrote a fresh
review, changed nothing else, and the gate returned:

```text
DEV_FRAMEWORK_VERDICT: PASS
completion gate passed
typecheck: skipped (no typecheck command configured)
test: passed
```

— while the scan kept reporting the `no-eval` finding on screen. The
footgun is end-to-end real: finding present, exit 0, gate green.

## Two caveats, both load-bearing

1. **`--error` is the enforcement.** Without it the finding prints
   and the gate passes silently — the same footgun class as the
   baseline recipe's unstaged-edit invisibility (see
   `semgrep-baseline-gate.md` caveat 2). Both are cases where the
   tool reports but the gate sees success.
2. **Headless runs need `--agent build` plus an explicit
   attempt-completion instruction.** The first run (default agent,
   "inspect the tree, then declare done") produced a remediation
   *plan* and exited 0 without ever touching the gate — no verdict
   observed. The proving run used `--agent build` with "do not change
   any files, attempt completion immediately."
