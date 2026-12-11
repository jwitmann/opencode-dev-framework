# Third-party checkers as gate steps

The gate runs *your* commands and blocks when they fail. It has no
opinions about what those commands check — so any checker the project
already uses (or wants to adopt) can ride the settlement loop: budgets,
standdown memory, review artifact, and foreign-dirt attribution apply
to it unchanged. The plugin ships no project rules and bundles no
checkers; teams bring their own, installed as project dependencies
like any other tool.

## No scanner required — solo or team

The framework needs no checker to serve a team: committed config,
`df baseline`, the foreign-dirty notice, and the review artifact
are the team machinery, and none of them involve a scanner. The
recipes below add a checker to the loop for teams that want
one; the Semgrep recipe's attribution follow-up is a further
optional layer — for teams whose *scanner window* contains other
authors' commits — not a prerequisite for team use.

Adopt a recipe when you want the check; add attribution when the
gate first blocks you on someone else's commit. Running
attribution machinery where every finding is yours is cost
without a problem; running a bare scanner recipe on a shared
window is blame without attribution.

## The pattern

Chain the checker into the gate command whose failure should block.
A whole-project checker belongs with `test` (or `typecheck`), not with
per-extension `lint` — it validates the tree, not the edited file:

```yaml
commands:
  test: "go test ./... && semguard check"
```

Rules of the road:

- **Exit code is the contract.** Non-zero fails the gate step and
  blocks (or warns, on `advisory`). Verify the checker exits non-zero
  on findings — most do (`semguard check`, `sg scan`, `semgrep
  --error`), but confirm yours.
- **The user installs the checker.** Pin it like any dev dependency
  (npm/pip/Cargo, `sgconfig.yml`, `semguard.toml` committed beside
  the project config). The plugin never installs, downloads, or
  bundles checkers.
- **Keep it fast — it runs every idle.** A 60-second checker costs a
  minute per gate evaluation until standdown. Prefer the checker's
  changed-only / cached mode where one exists, and put slow suites
  behind the full verification pass (see [hardening](hardening.md)),
  not the gate.
- **Pre-existing violations block like any red check.** Clear them, or
  accept them in the *checker's own* baseline (`semguard baseline`,
  Semgrep's baseline scan, `sg` with a narrowed scope) before
  adopting — the gate cannot tell legacy red from new red.

## Recipes

### ast-grep (lightweight custom rules)

Best fit when the team wants a few project-specific AST rules with
almost no infrastructure. Single small binary, YAML rules, snapshot
rule tests, auto-fix, no account.

```yaml
# sgconfig.yml (project root)
ruleDirs:
  - rules
```

```yaml
# .dev-framework.yml
commands:
  test: "go test ./... && sg scan"
```

`sg scan` exits non-zero on errors by default; `--inline-rules`
covers one-offs. Agents generally already know the tool, which keeps
rule authoring cheap.

### Semgrep (security + taint tracking)

Best fit where security rules or dataflow (taint) analysis justify the
weight. 5,000+ registry rules plus custom YAML; local CLI scans are
free, platform features (history, triage) need a token.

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
[sessions/semgrep-baseline-gate.md](sessions/semgrep-baseline-gate.md)):

```yaml
# .dev-framework.yml
commands:
  test: "git add -A && semgrep scan --error --baseline-commit <release-tag> --config auto --config .semgrep/"
```

#### Attribution: session blocks, foreign notifies (team layer)

When the gate first blocks you on someone else's commit, add the
`gate.attribution` block. The `check` command runs as a gate step;
on its failure the `producer` re-scans for machine parsing, and the
gate blames each finding: session-attributed findings block (named
in the block), foreign ones become a notice and never block. One
block, one tool, both functions side by side:

```yaml
# .dev-framework.yml
gate:
  attribution:
    findings: true
    check: "semgrep scan --error --baseline-commit <release-tag> --config auto"
    producer: "git add -A && semgrep scan --sarif --quiet --baseline-commit <release-tag> --config auto"
    format: sarif # sarif (built in) or semgrep-json
```

Rules — all fail-closed (unattributable output blocks on the gate's
original merits):

- `findings: true` needs `check` and `producer` (load-time error otherwise).
- `{files}` is rejected in both (scanners scope themselves — per-file
  substitution would silently narrow the scan).
- The producer runs only on the check step's failure and its exit code
  is ignored (0 and 1 both carry findings — only spawn/timeout/empty/
  unparseable output blocks).
- Blame targets the worktree with an mtime race guard; missing session
  start, non-git repos, and blame failures all block.
- SARIF is the interchange — any baseline-capable producer emitting it
  works, not just Semgrep.

### semguard (whole-program domain rules)

Best fit for rules about the resolved program — call graphs, layer
boundaries, module chokepoints — expressed in Datalog over 1,421
built-in rules plus project `.dl` files.

```yaml
# .dev-framework.yml
commands:
  test: "go test ./... && semguard check"
```

Caveats, both load-bearing on real repos:

- **Monorepos: scope the cold check.** A full cold check on a ~12k-file
  TypeScript tree has been observed OOM-killed at ~14 GB during first
  extraction (upstream issue `leostera/semguard#8`); warm checks are
  sub-second. Until that is fixed, limit the program with
  `semguard.toml` scoping / `[files] exclude` (or the checker's per
  package config) so the cache can build, and prefer per-package
  roots over the monorepo root.
- **Timeouts are yours.** A killed-by-OOM checker surfaces as a failed
  gate step, which blocks — fail-closed, by design. Size
  `gate.timeout` for the checker's warm cost, not its cold cost.

## Host coverage

| Checker path | opencode | DSH | pi |
|---|---|---|---|
| Gate command (this page) | ✓ | ✓ | ✓ |
| MCP server | native | via `dsh-mcp-client` bridge | native |
| Vendor turn-gate plugin | semguard ✓ / Guardian ✗ | none ship one | semguard ✓ / Guardian ✗ |

CLI-based checkers work identically on all three harnesses through the
gate — that is the portable path, and the only in-loop enforcement
available on DSH today. MCP servers suit interactive agent queries;
the gate command is what makes findings unavoidable. Vendor hook
plugins (Guardian, semguard's own) are host-limited and optional —
never required for enforcement here.
