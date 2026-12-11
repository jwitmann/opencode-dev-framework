# Worked session 8: semgrep loaded triage on a live project

A real Go service (animeRSS) onboarded with 281 registry findings:
fixtures excluded, every code finding second-opinioned and dispositioned
with reasoned suppressions, then tagged. The complement to session 7's
quiet tree — same pipeline, loaded input. Semgrep 1.189.0,
`--config auto` (registry only, no local rules), 2026-12-11. Output
trimmed to the plugin-relevant lines; scan verdicts verbatim.

## Setup

`df init-semgrep` wrote the same gate block as session 7 (`check` +
`producer` over `--sarif`, `format: sarif`, `findings: true`). No tag
existed yet, so no `--baseline-commit` was baked in — and the trial
came back loaded instead of quiet:

```text
Trial-run: PASS (281 finding(s) through the sarif translator).
Config: gate.attribution merged (active).
Starter: skipped (no example rule for detected language go — add your own under .semgrep/).

Open:
- No release tag detected — the producer scans without --baseline-commit.
  Add --baseline-commit <tag> to both commands once you tag a release.
```

## What happened

**1. The 281 split into fixtures and code before anything was read.**
Severity/count grouping showed 252 WARNINGs (`plaintext-http-link`)
inside `data/samples/` — committed RSS/JSON test fixtures containing
`http://` URLs by design — and 29 in real code (`internal/`, `cmd/`):
2 ERRORs (`gosql-sqli` in `internal/db/db.go`) plus 27 WARNINGs
(`?`-placeholder query builders, SHA-1 infohashes, response-writer /
deserialization / TLS audit heuristics). No triage happened at the
281 level; the grouping was the triage plan.

**2. Fixtures left the scan via `.semgrepignore`, with the reason
written down.** `data/samples/` was excluded as test inputs never
fetched or rendered; `*_test.go` followed later with its own recorded
rationale (httptest recorders, synthetic cookies, protocol test vectors
— none of it ships, and the security-relevant surface stays scanned).
281 → 29 without touching a finding.

**3. Every code finding got a second opinion before disposition.**
Three parallel `code-reviewer` dispatches audited the finding groups in
context — SQL (could user input reach the `Sprintf` interpolation?),
XSS/response-writer (is the sink real?), misc (SHA-1, deserialization,
empty-map, modified-variable). Verdicts, each with the exonerating fact:
identifiers are SQLite-unbindable internals, clauses assemble from
static fragments with `?`-bound values, table names come from a closed
allowlist switch, SHA-1 is BitTorrent-protocol-mandated, response
writes are embedded static assets / gzip passthrough, SRI doesn't apply
to data URIs, `encoding/json` into `interface{}` can't instantiate
gadgets, the `res` read is a documented partial-progress design. All
29 false positives, none bulk-dismissed.

**4. Suppressions carry rule IDs and reasons, in 12 files.**
`// nosemgrep: rule-id — the fact that makes the rule wrong here`
(e.g. `table/column/definition are hardcoded literals from internal
callers only, never user input; identifiers cannot be ?-bound in
SQLite`). The session re-verified suppression forms against throwaway
fixtures first (own-line vs trailing, em-dash vs colon reasons), and
session 7's SARIF-vs-JSON lesson held: suppressions are visible in
SARIF and honored through the whole pipe. Committed as `eff86d8`
(`chore(semgrep): disposition all 281 findings as false positives`).

**5. Triage first, tag second — a deliberate choice.** Offered
tag-now-grandfather-later, the repo owner chose to clear the backlog
first: tag `v0.1.0` landed on the triage commit, and both gate lines
now carry `--baseline-commit v0.1.0`. Tag-first would have been cheaper;
triage-first bought an audit record where every suppression states its
reason.

Steady state, re-verified read-only from the framework side:
`--baseline-commit v0.1.0` scan reports 0 findings; the unfiltered scan
reports 29 results with 0 live-unsuppressed (every one carries a
`suppressions` entry). The gate sees only what changes since the
release.

## Takeaways

- Group before you read: the severity × path table turned 281
  individual findings into four decisions (exclude fixtures, suppress
  2 ERRORs with reason, disable noisy rule IDs, tag). Nobody triaged
  281 things.
- Triage-first vs tag-first is a cost/record tradeoff, not a
  correctness issue — the baseline makes either order converge, but
  only triage-first leaves reasoned suppressions behind.
- Second-opinion reviewers scale the audit the same way they scale
  code review: three parallel dispatches over finding groups, each
  verdict citing the code fact, no edits.
- `.semgrepignore` entries are config and deserve the same
  reason-comments as suppressions: what is excluded and why the
  security surface is unaffected.
