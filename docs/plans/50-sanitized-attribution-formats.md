# Plan 50 — Sanitized attribution formats (translator allowlist)

Kind: thinking/direction plan. Status: APPROVED and implemented
(2026-12-14) — user sign-off for §4 granted; companion sanitized
variants built per §6–§8. Default formats keep today's behavior
byte-for-byte; adoption is one opt-in format string. Trufflehog
remains parked under plan 45 (not built here).

## 1. Context

Companion translators already construct a core `Finding` from picked
fields only — unknown producer fields never reach rendering. The
exceptions are the two fields that carry producer text through by
design: `snippet` (semgrep `extra.lines`, SARIF `region.snippet`) and
`message` (semgrep interpolates matched literals into it; SARIF
`message.text` commonly quotes the match). Both render verbatim into
gate blocks and notices, and from there into prompts and transcripts.

Some end users cannot have matched code or secret literals ride along
(cloud model providers, regulated trees, proprietary code). That is an
end-user feature need, not an internal requirement — so the sketch is
opt-in and inert by default, per project rule.

## 2. Sketch: sanitized format variants (companion only)

- New registry keys (names provisional): `semgrep-json-sanitized`,
  `sarif-sanitized`. Existing `semgrep-json` / `sarif` keys and their
  mappings are untouched.
- Implementation shape: one internal sanitize flag on the existing
  parse functions, registered under both keys — no duplicated parser.
  Strictness is unchanged; only the snippet/message handling differs.
- Adoption: the user sets `format: semgrep-json-sanitized` (or the
  SARIF equivalent) on an attribution entry. Manual declaration first;
  an init-flow flag is deferred until demand is proven.
- No core changes: format keys are registry strings the companion
  already owns (`formats.ts`); unknown-key failure stays as-is.

## 3. Sanitized mapping

Common: keep `path`, start/end lines, valid columns, `ruleId`. Drop
`snippet` always. `message` is synthesized, never copied:
`[redacted: see <path>:<line> (<ruleId>)]`. The agent opens
path:line locally when it needs the text.

- Semgrep JSON: never read `extra.lines` or `extra.metavars`;
  `extra.message` → pointer. `ruleUrl` from `extra.metadata.references`
  is dropped in v1 of the sketch (producer-controlled URL, not needed
  for attribution) — see open questions.
- SARIF: never read `region.snippet`; result `message.text` →
  pointer. Suppression skipping is preserved exactly (non-empty
  `suppressions` still means "do not report" before mapping).
  Per-run rule `helpUri` → `ruleUrl` dropped, same rationale as above.
- Trufflehog (future, separate decision): a sanitized-first translator
  would map `DetectorName` → `ruleId`, `SourceMetadata` file/line
  (line must be a positive int), and fold `Verified`/`DecoderName`
  into the synthesized message. `Raw`/`RawV2`/`Redacted`/`SecretParts`/
  `ExtraData` are never read. See §4 before assuming this variant
  replaces plan 45's parked faithful format.

## 4. Plan 45 tension (explicit decision needed)

Plan 45 §3 locks the faithful mapping: `snippet` verbatim, nothing
dropped on content grounds, and §2 parks Trufflehog behind vetting an
existing protective layer. This sketch deviates for the opt-in
variants only: default keys keep the lock; a user who selects a
sanitized key has elected evidence-dropping for that entry.

That needs explicit user sign-off as an amendment to plan 45 before
any build — in particular whether Trufflehog may ship sanitized-first
or stays parked until the §2 vetting precondition is satisfied by
other means. If sign-off is withheld, this plan dies and plan 45
stands unchanged.

## 5. Non-goals and residual risk

- No wrappers: no spawned filter scripts, no Python, no process
  lifecycle ownership. No harness redaction plugins (`v2-guard`,
  `pi-redact`, downstream prompt scrubbers) — downstream and per-host
  fragmented, and too late for translator inputs anyway.
- No regex redaction anywhere, no core changes, no config schema
  changes.
- Guarantee boundary is *rendered* surfaces only: findings rows,
  notices, and anything derived from them. Raw producer stdout still
  transits the host process in memory during evaluation; this sketch
  does not claim it never exists in RAM, does not govern the user's
  separate `check` command output (configure that quiet), and does
  not touch what the agent reads via its own tools. The stronger
  raw-stdout boundary is the wrapper design, deferred unless a user
  states that requirement explicitly.
- Path identity is preserved as-is, including absolute paths (today's
  default-format behavior); see open questions.

## 6. Implementation sketch (only if unparked)

Prerequisite: §4 sign-off and §10 questions 1–3, 5 decided and recorded
in this plan before any code. Trufflehog (§10 question 4) is a separate
slice, never bundled silently.

1. `scanners/formats.ts`: add `SEMGREP_JSON_SANITIZED_FORMAT`
   (`semgrep-json-sanitized`) and `SARIF_SANITIZED_FORMAT`
   (`sarif-sanitized`), each commented as the opt-in allowlist variant
   of its default key. Scanner modules re-export, following the
   existing pattern. No other key changes.
2. `scanners/semgrep.ts`: keep exported `parseSemgrepJson(stdout)`
   signature (default mode, sanitize off) so existing imports/tests are
   untouched; add an internal options-bearing parse core both modes
   share. Sanitized mode differs only in: never read `extra.lines`
   (no `snippet` key emitted), never copy `extra.message` (pointer
   synthesized after `normalizeFindingPath` + `assertLineRange`, using
   the final path and `checkId`), and omit `ruleUrl`. Strictness is
   identical: malformed JSON, non-object results, and missing
   check_id/path/span/message still throw `AttributionError` in both
   modes — sanitizing content must not relax shape validation.
   `normalizeColumns` is shared unchanged.
3. `scanners/sarif.ts`: same shape. Sanitized mode never reads
   `region.snippet`, builds no per-run rule-help map (no `helpUri`
   read at all), synthesizes the pointer message, and omits
   `ruleUrl`. Suppression skipping happens before mapping in both
   modes, unchanged. Default `parseSarif` output must stay
   byte-identical on existing fixtures.
4. Registration: each scanner module registers both keys on import;
   composition roots (`index.ts`, `adapters/dsh.ts`, `adapters/pi.ts`)
   need no new imports because they already import the scanner modules
   for side effects — verify, do not assume.
5. Explicitly untouched: core `attribution.ts`/harness/evaluator,
   config schema, init flows (v1), default-mode fixtures and snapshots.
6. Docs: companion README formats-table rows for both keys with the
   §5 residual-risk note; `docs/user/configuration.md` key list only if
   it enumerates keys (grep first); plan 45 amendment recorded per §4.

## 7. Verification plan

Principle (project testing discipline): every claim below is backed by
an observed command result recorded in the review artifact — nothing
from memory. New behavior needs a test that fails before the change
and passes after (canary tests fail today because the keys do not
exist / default mapping carries the canary).

### 7.1 Unit — translator canaries and identity parity

Location: `packages/odf-attribution/tests/translators.test.ts`,
following its existing fixture conventions.

- Canaries: one secret-shaped and one code-shaped unique string,
  placed in every carrier field — semgrep: `extra.lines`,
  `extra.metavars[*].abstract_content`, `extra.message`, `extra.fix`;
  SARIF: `region.snippet.text`, result `message.text`,
  `fixes[].artifactChanges[].artifactLocation` extra properties.
- Sanitized assertions (both formats): finding count, `path`,
  `startLine`/`endLine`, columns, and `ruleId` equal the default-mode
  findings for the same input (identity preservation, so blame/dedup
  keys and slices are unaffected); `snippet` is absent; `ruleUrl` is
  absent; `message` matches the pointer shape
  `[redacted: see <path>:<line> (<ruleId>)]`;
  `JSON.stringify(findings)` contains neither canary.
- Default-mode regression pins: existing expected findings asserted
  with `toEqual` byte-for-byte (snippet, message, ruleUrl present as
  today). Any diff here is a build failure, not a snapshot update.
- Strictness parity table, both modes: invalid JSON; semgrep result
  missing check_id/path/start/message; SARIF result missing
  uri/region/ruleId/message; inverted span — each throws
  `AttributionError`. SARIF suppressed result skipped in both modes.
  Absent/invalid columns behave identically (shared
  `normalizeColumns`).

### 7.2 Registry, seams, and config surface

- Registry-level: `translateProducerOutput` (core) resolves both new
  keys to findings; a near-miss key (`sarif-sanitised`) still throws
  unknown-format — no fuzzy matching was introduced.
- `entries.test.ts`: both keys registered through all three
  composition roots (OpenCode index, DSH adapter, Pi adapter).
- `seams.test.ts`: core still names no scanner and no sanitized
  variant; import direction unchanged.
- Config: an attribution entry carrying a sanitized format passes
  existing schema/load validation (format is a registry string; assert
  via config test fixture if the suite has a formats enumeration,
  otherwise via the evaluator case in §7.3).

### 7.3 Render-surface integration (the actual user guarantee)

- Companion evaluator test with a stub producer emitting canary-laden
  semgrep JSON and SARIF under the sanitized keys: the gate findings
  rows / notice text built from the results are searched for both
  canaries — zero hits asserted.
- Control case: the same stub under the default keys still carries
  the canary into rendering (proves the search would catch a leak and
  that default behavior is unchanged).
- Snapshot hygiene: `git diff` over test `__snapshots__/` shows only
  intended additions for sanitized cases; no churn in existing
  snapshots.

### 7.4 Real-producer smoke (manual, evidence-recorded)

- Semgrep: if the binary is available, record `semgrep --version` and
  date, scan a tiny fixture (hardcoded-secret rule) in JSON and SARIF,
  run both outputs through the sanitized keys, and grep the serialized
  findings for the fixture secret — zero hits recorded. If unavailable,
  record N/A with the reason; §7.1 canaries still gate the build.
- Trufflehog: only if §10 question 4 is decided yes. Capture is local
  only; any committed fixture uses a synthetic canary, never a real
  secret. Version + date + evidence location recorded at write time.

### 7.5 Full verification ladder and peer review

Executed in AGENTS.md order, exit codes read from the command itself
(never downstream of a pipe), output saved to a log and grepped:

1. Narrow loop: translators test file → companion workspace test
   (`npm run test --workspace=opencode-dev-framework-attribution`).
2. Final gate: `npm run check` → `npm run lint:md` (touched docs) →
   `npm run lint:dup` → `npm run typecheck` → `npm run test` →
   `npm run build` (includes `verify:dist`). Re-run owed only after a
   further product edit.
3. Peer-review battery (pattern-guardian, code-reviewer,
   style-enforcer, test-grounder or recorded inline equivalents):
   blocking findings resolved and suite re-run green *before* any
   "review clean" wording is written; battery ledger with session IDs
   in the review artifact.

## 8. Acceptance criteria (all must hold to call it done)

- Default keys: identical findings on every pre-existing fixture
  (`toEqual` pins green, zero snapshot churn outside additions).
- Sanitized keys: identity fields equal default-mode output on the
  same inputs; zero canary bytes in findings and in rendered
  gate/notice text (§7.3); strictness and suppression behavior
  identical in both modes.
- Both keys resolve through all three composition roots; unknown keys
  still fail loud; core diff is empty.
- Full gate (§7.5 step 2) green on the final tree, with the log as
  evidence; docs accurately state the §5 residual risk.
- Plan 45 amendment (§4) recorded before merge; open questions in §10
  either decided in-plan or explicitly deferred with owners.

## 9. Alternatives considered

- **External wrapper scripts** (upstream allowlist filters around the
  producers): strongest boundary, rejected for now — packaging,
  portability, process lifecycle, and a permanent ownership tail for
  a guarantee (§5) that rendered-surface users do not need.
- **Harness redaction plugins**: downstream, three-host fragmentation,
  and they would only re-scrub fields the sanitized mapping already
  dropped. Rejected.
- **Change the default translators globally**: rejected — breaks
  inert-by-default, removes snippet usefulness for every user, and
  contradicts plan 45's lock without an opt-in escape.

## 10. Open questions

1. Pointer message only (proposed v1), or scrubbed template (replace
   metavar values inside the producer message, keep the rest)?
2. `ruleUrl`: drop in sanitized formats (proposed), or keep after
   https/no-userinfo/no-query validation?
3. Absolute paths: preserve identity (proposed v1), or strip a leading
   home-directory prefix at the cost of path-identity surprises?
4. Trufflehog: sanitized-first under §4 sign-off, or remain parked
   behind plan 45 §2 vetting regardless?
5. Naming: `*-sanitized` vs `*-minimal`?

Decisions (2026-12-14, user sign-off): (1) pointer message only;
(2) drop `ruleUrl` in sanitized formats; (3) preserve path identity
as-is, including absolute paths; (4) Trufflehog remains parked under
plan 45 — no translator built in v1; (5) `*-sanitized` naming.
Plan 45 amended accordingly (its Amendment section).
