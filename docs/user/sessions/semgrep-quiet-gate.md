# Worked session 7: semgrep quiet gate on a live project

A real Go service (finnomena) wired end to end: 20 registry findings
audited and dispositioned, a `make release-tag` baseline process, and a
`--refresh` that re-proves the pipe. Semgrep 1.189.0, `--config auto`
(registry only, no local rules), 2026-12-11. Output trimmed to the
plugin-relevant lines; scan verdicts verbatim.

## Setup

`df init-semgrep` wrote the gate block (`check` + `producer` over
`--sarif`, `format: sarif`, `findings: true`). No tag existed yet, so no
`--baseline-commit` was baked in. The companion loads via the project
plugin file; the `df` CLI preloads its translators the same way.

## What happened

**1. The trial failed on a clean tree — and that was the bug.**
Pre-fix, the translators threw on structurally valid zero-finding
output (`Producer reported no findings`), so an empty pipe looked like
a broken pipe and the trial FAILed. The framework fix: translators
return `[]` on valid-empty output, core raises `EmptyFindingsError`,
and the trial treats that as success-with-zero while the gate still
blocks on it. The refresh receipt below is the live proof — same clean
tree, trial now PASSes:

```text
Trial-run: PASS (0 finding(s) through the sarif translator).
Config: gate.attribution refreshed (check, producer) — findings preserved (stays active).
```

**2. Twenty findings, all audit-grade, all read in context.** The first
full scan reported 20: XSS writes in `*_handlers.go`, string-formatted
queries in `sec_cache.go`, a possible SQLi in `scan_results.go`,
prototype-pollution in `chart.js`, missing SRI in `head.html`, and
others. Each was read at its site and dispositioned, not bulk-fixed:

- 10 non-HTML response writes (JSON/CSV downloads, SSE `text/event-stream`
  frames, static embedded assets) — suppressed with the Content-Type
  that makes the rule a false positive stated in the reason comment.
- 3 SQL sites where placeholders are literal `?` and the one
  interpolated column comes from an allowlisted switch; 1 static
  migration with bound args.
- 2 empty-map ranges (safe no-ops by construction), 1 seeded `math/rand`
  in a determinism test (determinism is the test's point), 1
  `insertAdjacentHTML` whose interpolations all pass through escapers.
- 2 SRI notices on data-URI favicons (SRI applies to fetched
  subresources, not data URIs).
- Vendored `chart.js` excluded via `.semgrepignore` (audit upstream,
  not here).

Committed as `2e5e69e` (`chore(semgrep): audit and suppress 20
findings, add release-tag baseline process`).

**3. `--json` vs `--sarif` turned out to be load-bearing.** Asked why a
probe used `--json`: suppressions are visible in SARIF
(`suppressions: [{ kind: "inSource" }]`) but `--json` drops them
entirely. So the producer must stay on `--sarif`, and the translator
skips any result with a non-empty `suppressions` list — mixed input
(one suppressed, one live) yields exactly the 1 actionable finding.
`nosemgrep` is honored through the whole pipe, not just in the
human-readable report.

**4. Tags became the release process.** `make release-tag` refuses a
dirty tree, refuses live findings (`semgrep scan --error`), tags HEAD
annotated, and syncs `--baseline-commit <tag>` into both gate lines
(strip-then-append, idempotent — verified by dry-running the `sed`
sequence on a copy first). Tagged `v1.0.2383`.

**5. `--refresh` closed the loop.** With the tag in place after init,
`df init-semgrep --refresh` re-detected tag + registry-only setup,
rewrote only the differing `check`/`producer` lines in place (findings
and comments untouched), re-ran the trial, and reported the receipt in
beat 1. Already-current re-runs write nothing; a failing trial leaves
the existing block intact (fail-closed — refresh can never disarm an
active gate).

Steady state, re-verified read-only from the framework side: the
configured check exits 0, and the configured producer through the real
translator reports `RAW_RESULTS=0 ACTIONABLE=0 (EmptyFindingsError:
Producer reported no findings)`.

## Takeaways

- Audit-grade rules want reason-comments, not code changes: the
  suppressions are the audit record, each stating the fact that makes
  the rule wrong *here* (a Content-Type, an allowlist, a data URI).
  A bare rule id suppresses; a reason survives the next reader.
- The producer format is a contract choice, not a preference: only
  SARIF carries suppressions, so only the SARIF path can honor
  `nosemgrep`. A `--json` producer would silently re-report everything
  the team already dispositioned.
- Tags buy quiet, the blame-split buys correctness: pre-tag, all 20
  findings flow through attribution every gate (correct, chatty);
  post-tag, the pipeline sees only what changed since the release.
- The clean-tree trial PASS is the regression proof of the
  empty-findings contract — previously the identical tree failed the
  trial, which is exactly the false-red the contract was built to kill.
