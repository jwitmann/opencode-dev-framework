# Producer recipe + finding attribution (companion)

Best fit where security rules or dataflow (taint) analysis justify the
weight. 5,000+ registry rules plus custom YAML; local CLI scans are
free, platform features (history, triage) need a token.

Install both plugins per the [companion README](../README.md#install):
on OpenCode via the manager CLI or the explicit array, companion
listed before core (convention — since plan 53 load order is no
longer load-bearing: commands resolve their flows at invoke time).
A gate attribution step running before this plugin evaluates fails
closed ("unknown findings format") — safe either way. DSH/Pi
co-loading is load-proofed in-tree (DSH bundle layer, Pi
factory entry); the README names the verified versions.

## Supported producers

The recipe is producer-agnostic — every block below wires a
different producer into the same `gate.attribution` ports. The
closed set of `format` values this package registers:

| Producer | Check shape | Producer flag | `format` |
| --- | --- | --- | --- |
| Semgrep | `semgrep scan --error …` | `semgrep scan --sarif …` | `sarif` |
| Semgrep | `semgrep scan --error …` | `semgrep scan --json …` | `semgrep-json` |
| ESLint | `eslint --max-warnings 0 .` | `eslint --format json .` | `eslint-json` |
| tsc | `tsc --noEmit --pretty false` | same command | `tsc` |
| Any SARIF 2.1.0 emitter | its own failing step | emits `runs[].results[]` | `sarif` |

Two opt-in siblings carry the same span/columns but no evidence
(plan 50): `sarif-sanitized` (from `--sarif`) and
`semgrep-json-sanitized` (from `--json`). They drop the snippet, the
rule URL, and the producer message, synthesizing a pointer message
(`[redacted: see <path>:<line> (<ruleId>)]`) so the agent opens the
line locally instead of reading matched text out of the gate block.
Mapping and strictness are identical to their default counterparts;
choose one per entry — the default keys keep today's verbatim
behavior.

Prefer `sarif`: only it carries suppressions and span snippets
(see the matching rule below). The Semgrep path is worked first
because it is the primary security fit; ESLint and tsc follow
under [Span-attributed review rows](#span-attributed-review-rows).

## The check (Semgrep)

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

### Legacy findings: blame, not `--baseline-commit`

Do not add Semgrep's `--baseline-commit` to gate commands. Legacy
findings on pre-session lines are already handled by the attribution
below: blame turns foreign findings into notices and only
session-attributed findings block. The flag brings two traps:

- **It rewrites the worktree on a clean repo.** Semgrep 1.189.0
  (verified 2026-12-16) uses `git reset --hard <merge-base>` → scan →
  `git reset --hard HEAD` for diff scans when the repo is clean
  (`semgrep/git.py`, strategy 2). The bytes are restored, but every
  changed file's mtime moves — enough to invalidate a fresh review
  before the framework's content-identity freshness existed — and a
  killed scan can leave the worktree at the baseline commit.
- **It only sees staged changes.** Without a prior `git add -A`, an
  unstaged edit to an otherwise-untouched file scans zero files and
  exits 0, a silent pass (the full matrix is worked in
  [semgrep-baseline-gate.md](semgrep-baseline-gate.md)). Gate commands
  are single shell-less commands, so they cannot stage first anyway.

`/df-init-semgrep` writes no baseline for these reasons and refresh
removes one that was wired earlier. If a raw scan-scope baseline is
still wanted outside the gate, use a wrapper that runs in a temporary
`git worktree`.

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
    check: "semgrep scan --error --config auto"
    producer: "semgrep scan --sarif --quiet --config auto"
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
  `--format json` output needs `format: eslint-json`. Prefer
  `--sarif`: only SARIF carries suppressions, so only the SARIF path
  honors `nosemgrep` — a `--json` producer silently re-reports
  suppressed findings as new (observed 2026-12-11, semgrep 1.189.0;
  the sarif translator skips any result with a non-empty
  `suppressions` list).
- The `format` value is the companion's registration contract — the
  closed set of values this package registers. Core accepts an open
  string; an unregistered value fails closed regardless of what it is.
- The producer runs only on the check step's failure. Exits 0 and 1
  both carry findings; a fatal exit (above 1 — killed, misconfigured)
  fails closed rather than attributing partial output, and so does a
  producer the host reports as killed by a signal (`CommandResult.signal`
  — it lands on the synthesized exit code 1, the "findings present" code,
  so only the signal distinguishes it). Only
  spawn/timeout/unparseable output or zero findings block, on the
  gate's original merits: nothing attributable. The init trial is the
  exception — valid-but-empty output passes it and wires the block
  active.
- Blame targets the worktree with an mtime race guard; missing session
  start, non-git repos, and blame failures all block.
- SARIF is the interchange — any producer emitting it works, not just
  Semgrep.

```mermaid
flowchart TD
    F["gate check fails"] --> P["producer runs\n(exit 0 and 1 carry findings)"]
    P -- "spawn failure / timeout\nempty / unparseable" --> M["block on the gate's\noriginal merits"]
    P --> T{"format registered?\n(translator present)"}
    T -- no --> C["FAIL CLOSED\nunknown findings format"]
    T -- yes --> B{"blame the finding's lines\nagainst session start"}
    B -- "before session start" --> N["NOTICE\nnever blocks"]
    B -- "at or after session start" --> K["BLOCK\nnamed in the block"]
    B -- "raced file / missing start\nnon-git / blame failure" --> K
```

The companion README embeds the rendered
`docs/assets/attribution.svg` (absolute raw URL, so npm shows it too).
Regenerate the SVG from the mermaid block above after any change:

```bash
npx @mermaid-js/mermaid-cli -i <(sed -n '/^```mermaid$/,/^```$/p' packages/odf-attribution/docs/producer-recipe.md | sed '1d;$d') -o packages/odf-attribution/docs/assets/attribution.svg
```

Update mermaid, SVG, and README text together.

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

Snippet availability differs by producer format (live-observed with
semgrep 1.189.0, 2026-12-11): `--sarif` embeds the matched region
text with no login, while `--json` redacts `extra.lines` as
`requires login` on logged-out runs and the translator passes that
through verbatim. Prefer `sarif` when snippet content matters. When it
must NOT ride into gate blocks or transcripts, pick the sanitized
sibling of the same producer (`sarif-sanitized` /
`semgrep-json-sanitized`) — rows then render a pointer message and no
snippet, at the same span fidelity.

Writing a translator for a new producer? If its format can carry
producer evidence — matched text, interpolated messages, rule
documentation — register the `*-sanitized` sibling next to the default
key. Share the parse core, switch every evidence read on an
`EvidenceMode` (`full` / `none`) rather than a bare boolean, and take
the message from `scanners/evidence.ts` so the pointer row is
identical across producers. Sanitization withholds producer *evidence*,
never identity: `path`, lines, columns, and `ruleId` ride verbatim in
both variants, because the pointer has to stay actionable. A format
whose whole payload is the evidence (e.g. Trufflehog's `Raw`/`RawV2`
— relocated out of ODF scope under plan 45, 2026-12-16) needs the
same pair — there the sanitized sibling is the sane default, not
the exception.

Any producer speaking file/line/columns can ride the same ports.
ESLint's JSON formatter is another registered interchange format
(`format: eslint-json`):

```yaml
# .dev-framework.yml
gate:
  attribution:
    findings: true
    check: "eslint --max-warnings 0 ."
    producer: "eslint --format json ."
    format: eslint-json # companion-provided, like sarif and semgrep-json
```

Mechanized by `/df-init-eslint` (`df init-eslint [dir]` from a shell)
— same shape as the semgrep bootstrap: preconditions, trial-run
through the real translator, block write, handoff. Flat
`eslint.config.*` is preferred, legacy eslintrc (or a `package.json`
`eslintConfig` key) is accepted; the trial runs
`eslint --format json .` while the check fails on any finding
(`--max-warnings 0`).

Type errors ride the same ports. `tsc --pretty false` is likewise a
registered interchange format (`format: tsc`) — one finding per
`path(line,col)` diagnostic, `ruleId` is the `TS` code, no snippets
(the compiler reports locations, not regions). Mechanized by
`/df-init-tsc` (`df init-tsc [dir]` from a shell) — same shape as the
semgrep bootstrap: preconditions, trial-run through the real
translator, block write, handoff:

```yaml
# .dev-framework.yml
gate:
  attribution:
    findings: true
    check: "tsc --noEmit --pretty false"
    producer: "tsc --noEmit --pretty false"
    format: tsc # companion-provided
```

`--pretty false` is load-bearing: pretty output is multi-line and
unparseable, and the translator throws on it (fail-closed). File-less
global errors (`error TS5112: ...`) are valid producer output with
nothing attributable — skipped, and the gate still blocks on the
failed check's original merits. Pre-existing type errors blame before
the session start and render as foreign notices, same as scanner
findings.

One wiring rule, specific to commands that already gate: the
attribution verdict only matters if the plain step doesn't block
first. If `commands.typecheck` still runs `tsc`, that step fails on
*any* type error and the block/notice split above is dead — move the
command under `gate.attribution` and drop it from `commands` so blame
owns the verdict. Strictness is preserved (the `check` still fails on
any error); only the verdict granularity changes.
