# Semgrep recipe + finding attribution (companion)

Best fit where security rules or dataflow (taint) analysis justify the
weight. 5,000+ registry rules plus custom YAML; local CLI scans are
free, platform features (history, triage) need a token.

Requires **both** plugins, companion listed after core (registration
is import-ordered; the gate runs at idle, long after boot, so the
order only matters at load):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-dev-framework", "opencode-dev-framework-semgrep"]
}
```

A gate attribution step running before this plugin evaluates fails
closed ("unknown findings format") — safe, but load order is the
contract. On DSH/Pi the same two entries load through the host's
plugin mechanism; see the [core DSH](../../../docs/user/dsh.md) and
[Pi](../../../docs/user/pi.md) references.

## The check

```yaml
# .dev-framework.yml
commands:
  test: "go test ./... && semgrep scan --error --config auto"
```

`--error` is load-bearing, not stylistic: without it semgrep exits 0
even with findings on screen, and the gate passes silently (verified
2026-12-10 with semgrep 1.189.0: finding present, exit 0, gate green;
with `--error` the same run exits 1 and blocks with a `Rerun:` line
naming the exact scan command).

Start registry-only, then add project rules (`semgrep scan --error
--config auto --config .semgrep/`). Keep the AppSec token in the
environment, never in the repo. The official MCP server
(`semgrep mcp`) is the interactive path for agents that support MCP;
the gate command above is the enforcement path on every host.

On repos with legacy findings, add `--baseline-commit` so only new
findings block (grandfathering built in — the full behavior matrix,
including the stage-before-you-scan caveat, is worked in
[semgrep-baseline-gate.md](semgrep-baseline-gate.md)):

```yaml
# .dev-framework.yml
commands:
  test: "git add -A && semgrep scan --error --baseline-commit <release-tag> --config auto --config .semgrep/"
```

## Attribution: session blocks, foreign notifies (team layer)

When the gate first blocks you on someone else's commit, add the
`gate.attribution` block. The `check` command runs as a gate step;
on its failure the `producer` re-scans for machine parsing, and the
gate blames each finding: session-attributed findings block (named
in the block), foreign ones become a notice and never block.

```yaml
# .dev-framework.yml
gate:
  attribution:
    findings: true
    check: "semgrep scan --error --baseline-commit <release-tag> --config auto"
    producer: "git add -A && semgrep scan --sarif --quiet --baseline-commit <release-tag> --config auto"
    format: sarif # companion-provided (core registry ships empty)
```

Rules — all fail-closed (unattributable output blocks on the gate's
original merits):

- `findings: true` needs `check` and `producer` (load-time error otherwise).
- `{files}` is rejected in both (scanners scope themselves — per-file
  substitution would silently narrow the scan).
- The producer must be ONE shell-less command: the gate runner spawns
  without a shell, so chained commands (`cmd1 && cmd2`) fail. Either
  half may be a wrapper script when chaining is unavoidable.
- The producer flag must match the translator: `--sarif` output needs
  `format: sarif`, `--json` output needs `format: semgrep-json`,
  `--format json` output needs `format: eslint-json`.
- The `format` value is the companion's registration contract — the
  closed set of values this package registers. Core accepts an open
  string; an unregistered value fails closed regardless of what it is.
- The producer runs only on the check step's failure and its exit code
  is ignored (0 and 1 both carry findings — only spawn/timeout/empty/
  unparseable output blocks).
- Blame targets the worktree with an mtime race guard; missing session
  start, non-git repos, and blame failures all block.
- SARIF is the interchange — any baseline-capable producer emitting it
  works, not just Semgrep.

## Span-attributed review rows

Translators carry each finding's region into the review section:
`path:startLine` grows a `-endLine` suffix on multi-line spans
and `:column` details where the producer reports them, plus the
matched snippet where supplied. A span-less finding renders
exactly as before — the suffix appears only when span data is
present:

```text
- no-eval at app.py:5:12-19 — eval() is banned here — "return eval(x)" [blaming commit def456 (author-time 500)]
- no-eval at legacy.py:40-48 — eval() is banned here [blaming commit abc123 (author-time 100)]
```

The row is still one finding per line, still greppable by the
`path:startLine` prefix — the suffix only narrows the location.

Any producer speaking file/line/columns can ride the same ports.
ESLint's JSON formatter is the second registered interchange
format (`format: eslint-json`):

```yaml
# .dev-framework.yml
gate:
  attribution:
    findings: true
    check: "eslint --max-warnings 0 ."
    producer: "eslint --format json ."
    format: eslint-json # companion-provided, like sarif and semgrep-json
```
