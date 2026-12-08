# Plan 31 — Session efficiency: verification and review churn

**Status: analysis revised 2026-12-01; implementation complete 2026-12-01.
Landed: Proposal A (block-feedback prefill), Proposal B (review-first
deferral), §10 gate-counters observability, §8 content-hash hardening.
Proposal C measured and declined (§7). Scoped verification stays deferred;
addendum-reviews stay rejected (§9).** The already-landed wording changes are
recorded in §2.
The first draft proposed a tree-hash gate cache without accounting for the pass
cache that already exists. This revision corrects that record, adds a DSH/OpenCode
session survey, and separates direct agent reruns from automatic completion-gate
cost.

Every proposal preserves the completion contract: an overall PASS still requires
the configured command results and every applicable review, pre-flight, and
anti-weakening duty. A cache may reuse command evidence only for the inputs it
actually fingerprints; it must never reuse a review verdict.

## 1. Current mechanism — already landed

Commit `77d84bc` (2026-10-30, `perf: cache matchers, parallelize gate, skip
redundant suites`) added a session-scoped pass cache. It is wired into the
OpenCode, DSH, and Pi adapters and covered by the `passCache` tests in
`tests/harness.test.ts`.

The current implementation in `src/core/harness.ts`:

- discovers changed files through the event tracker plus
  `git status --porcelain=v1 --untracked-files=normal`, so non-ignored untracked
  files already participate in a Git worktree;
- fingerprints changed-file `mtime/size`, gate commands/config, exclusions, and
  the review/pre-flight artifacts;
- caches only an overall clean completion, never a command or review failure;
- revalidates the tracker, Git file set, and fingerprint around asynchronous
  command execution, rejecting results when the tree changes mid-run;
- never persists a cached PASS across a process restart.

This is already most of a conventional session PASS cache. Building a second
"tree-hash gate cache" would be duplication, not a new efficiency slice.

Two current limits matter for this plan:

1. `inspectCompletion` runs `runGate` **before** reading the review assessment.
   A review-reason block therefore pays for the repository commands first.
2. A command PASS obtained while review is missing, empty, thin, templated, or stale
   is not cacheable: overall `ok` is false, and the review artifact is part of the
   fingerprint. Rewriting only the review can therefore repeat successful
   repository commands without producing a reusable proof.

The existing cache also has an explicitly documented `mtime/size` same-tick
rewrite window. Like any non-hermetic command cache, it does not fingerprint every
possible external input: ignored dependencies, tool installations, environment,
out-of-tree state, wall-clock behavior, and flaky tests can change while source
file metadata remains equal. Hash equality would remove only source-content
staleness, not these result-equivalence limits.

Finally, no gate cache can intercept a direct `shell`/`bash` call such as
`npm run check`. Direct agent reruns and automatic gate reruns are different
problems and need different remedies.

## 2. Already landed — wording, not mechanism

- `8d40884`: verify ladder and inspection guidance in
  `rules/30-testing-discipline.md` and `AGENTS.md` (narrowest check while
  iterating; one full gate run per batch to a log; inspect the log with dedicated
  tools; docs-only changes run `lint:md` only).
- `bb91eef`: review-artifact skeleton in `rules/40-delegation.md` (Scope names
  every file, battery ledger, Verification), making a small legitimate review
  short instead of encouraging boilerplate.

These changes target agent behavior. They do not alter gate execution order or
cacheability, and they cannot be evaluated from sessions that started before the
wording landed.

## 3. Cross-harness survey

A read-only survey on 2026-12-01 used OpenCode `session export` JSON and DSH
`session.v4.jsonl.zstd` logs. Reviewer child sessions and one-turn probes were
excluded. `dd99` and `5910` grew during the survey; all counts are snapshots, not
permanent totals.

| Session | Harness / project | Shell calls | Verify shell calls | Full `check` occurrences | Review mutations | Review / all blocks |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `dd99` (partial) | OpenCode / ODF | 1496 | 434 | 160 | 84 | 21 / 24 |
| `e320` | OpenCode / ODF | 2884 | 863 | 232 | 241 | 135 / 144 |
| `e746` | OpenCode / ODF | 943 | 237 | 0 | 5 | 0 / 0 |
| `5910` (partial) | DSH / operator-memory | 1384 | 242 | 211 | 52 | 21 / 22 |
| `ac7d` | DSH / operator-memory | 850 | 260 | 140 | 128 | 46 / 47 |
| `e20c` | DSH / opencode-vcc-port | 1888 | 273 | 0 | 182 | 90 / 91 |
| `c7a3` | DSH / ODF | 34 | 12 | 5 | 2 | 0 / 0 |

Definitions and evidence limits:

- **Verify shell calls** are direct shell calls containing a recognized check,
  test, typecheck, lint, build, or equivalent project command. The recognizer
  covered the npm/bun forms, `go test`, `pytest`, `cargo test`,
  `markdownlint-cli2`, and `npx` TypeScript/Vitest/Biome invocations. These calls
  account for 14–35% of shell calls in the sample. One shell call can contain
  multiple commands; this column counts calls, not subprocesses.
- **Full `check` occurrences** count literal `npm|bun|pnpm run check` commands only.
  A zero means that spelling was absent, not that verification was absent.
- **Review mutations** are `write` plus `edit` calls touching the review artifact.
  Fresh review writes are required work; the count alone is not waste.
- **Review / all blocks** counts visible completion-gate continuation messages.
  Across the sample, **313 of 328 blocks were review-reason blocks**. Under the
  current inspection order, those evaluations run the gate commands before the
  review duty blocks completion.
- The original `5910` audit also found the qualitative failure modes that wording
  targets: about 40 full checks in one turn, repeated piped reruns merely to view
  output, and shell-as-reader inspection. Its docs-only turns correctly ran
  `lint:md` only; that cadence does not need fixing.

These are workload indicators, not a claim that every repeated command was
redundant. An edit may have occurred between two identical commands. Likewise,
the survey cannot count successful automatic gate runs or cache hits because
those are not consistently represented in transcripts. No cache-saving total is
inferred from missing evidence.

No clean comparable session in the sample both started after `8d40884`/`bb91eef`
and exercised the new wording from session start. The survey therefore establishes
where cost lives; it does **not** declare the wording experiment successful or
failed.

## 4. Diagnosis

1. **Direct verification churn is primarily an agent-behavior problem.** A gate
   cache cannot reduce direct shell calls. The verify ladder, logging discipline,
   and narrow project commands remain the remedy.
2. **Review-reason blocks are the strongest automatic-gate target.** They are
   common in the surveyed sessions, and the current order executes expensive
   commands before a cheap duty that independently prevents completion.
3. **Repeated clean completion is already cached.** New hashing alone does not
   address either of the two dominant costs above.
4. **Small sessions can already be cheap.** `c7a3` and the zero-block sessions
   argue against adding machinery uniformly without measuring its benefit.

## 5. Proposal A — review prefill in block feedback

**Scope:** feedback only; no gate-owned review file.

When missing, empty, thin, template, or stale review blocks, include the established
review skeleton in the continuation message with Scope prefilled from the
normalized `coverableChangedFiles` list. Preserve each state's existing
uncovered-file and `predatesChanges` diagnostics. The current messages already
print changed files; the improvement is a directly usable, short structure for
every review-block state, not only the missing-artifact path.

Contract:

- return the skeleton at the blocking-verdict boundary, not at
  `.dev-framework/review.md` or its legacy path;
- prefill Scope with exactly the normalized `coverableChangedFiles` list: deleted
  files stay in scope, and the pre-flight artifact stays in scope when present
  (still coverable under the current freshness check). Only the review artifact
  rels and runtime-status rels are excluded, matching `coverableChangedFiles`;
  do not invent a narrower prefill list or the copied Scope will itself grade
  `stale`;
- label the paths as candidates: the coverable Git/session set is not always
  identical to the current task's scope;
- the agent must confirm scope and supply findings, battery state, resolutions,
  and observed verification;
- the prefilled skeleton must carry a template tripwire the agent has to replace
  (for example unchecked `[ ]` boxes with no `[x]`, or a scaffolding-shaped
  placeholder token). A verbatim copy must still grade `template` under
  `assessReviewContent` even when the prefilled file list crosses the substance
  length floors — length alone must never satisfy review;
- keep instructional prose in the skeleton free of accidental tripwires the agent
  is told to retain (for example guidance text containing `TODO`), so a completed
  review is not misgraded `template`.

This removes blank-page friction without making the gate write, approve, or freshen
its own review evidence.

Future test contract: every review-block state gets the skeleton with its specific
diagnostics intact; Scope names exactly the `coverableChangedFiles` candidates,
pre-flight included when present; no review artifact is created or touched;
advisory/manual output is unchanged; a verbatim copy of the prefill grades
`template` (never `present`), even with a long prefilled file list.

## 6. Proposal B — review-first evaluation for blocking idles (recommended first mechanism)

**Idea:** make completion inspection two-phase for an automatic idle evaluation in
a blocking profile: evaluate the cheap duties first, and only run repository
commands once review is satisfied. If review already blocks, return its complete
review diagnostics without spawning the gate commands.

This is deliberately narrower than changing cache semantics. With no prior clean
completion, the first review-valid boundary still executes the repository commands
against the latest tree. A source edit made while review is invalid remains tracked
and is covered by that eventual run.

Contract and trade-off:

- enable deferral through an explicit inspection option supplied by
  `evaluateCompletion` only when `config.gate.block_on_failure` is true for an
  automatic idle evaluation. A global reorder inside `inspectCompletion` would
  silently change advisory and manual behavior and is not acceptable;
- the exact shortcut condition is `reviewMissing && !weakened && !preflightOpen`
  under a blocking idle policy. Compute weakening first, then pre-flight, then
  review; only the review-versus-command ordering changes. If pre-flight is open,
  commands still run because current precedence is weakening → gate failure →
  pre-flight → review;
- advisory evaluations and every explicit manual verification caller still run and
  report the configured commands, even when review is also unmet;
- when both review and commands would fail, review is reported first; after review
  is fixed, the command failure can surface on the next evaluation. This is an
  intentional diagnostic-order change, not aggregation of both in one boundary;
- return `report.ran: false` with an explicit `deferred: review unmet` reason. Never
  represent deferred commands as executed, successful, or known to pass;
- revalidate source and duty snapshots around every early-read await. Source,
  review, or pre-flight mutation during cheap assessment must not settle a stale
  verdict or advance no-progress detection from stale evidence. When commands do
  run, re-read review and stability afterward because arbitrary commands can modify
  either;
- an early return must not bypass existing cache invalidation: clear any existing
  pass-cache entry on this non-`ok` path, exactly as the full failure path does.
  A review rewrite or deletion after an earlier clean PASS cannot replay the old
  summary or synthesize `reviewState: "present"`; a later command run is required
  unless the existing full fingerprint legitimately hits;
- block counts and no-progress/max-block stand-down remain unchanged. This means
  repeated invalid reviews can stand down with zero repository command executions:
  the message must say command status is deferred/unknown, never imply a PASS.
  Retain the current tracker-clearing behavior deliberately; a subsequent edit
  re-arms normal evaluation under the existing contract.

Future test contract:

1. Standard/strict idle with missing, empty, thin, template, and stale review
   (including the uncovered-files and predates-changes sub-cases) produces the
   appropriate review block, `ran: false`, the deferral reason, and no gate
   subprocess.
2. A valid review then permits the full commands to run; PASS and command-FAIL both
   retain their current verdict behavior.
3. When review and commands both fail, review appears first with no commands; after
   review repair, the real command failure appears.
4. Pre-flight-plus-review and weakening-plus-review cases, including an actual
   command failure, preserve the complete existing precedence.
5. Advisory and every explicit verification caller still execute commands when
   review is unmet. Disabled and no-changed-files skipped inspections retain their
   existing early returns and never acquire deferral behavior.
6. Source/review/pre-flight mutation during cheap assessment, and review mutation
   during the subsequent command run, cannot settle or cache a stale verdict.
7. An earlier cached PASS followed by review deletion/rewrite cannot replay its old
   summary; observed source edits while review is invalid are included in the
   eventual run.
8. Repeated unchanged invalid review reaches stand-down with no commands, reports
   deferred command status accurately, and follows the specified post-stand-down
   re-arm behavior.

**Why B before a broader cache:** it removes avoidable work while retaining the
strongest and simplest final-boundary semantics. It changes when commands execute,
not whether an earlier execution can prove a later verdict.

## 7. Proposal C — split command proof from completion verdict (conditional)

If B lands later and measurements still show repeated unchanged-input command runs,
extend the **existing** cache rather than adding another one. This is a redesign of
`PassCache` as a command-proof cache, not retention of today's overall-verdict fast
path:

- store successful eligible command evidence that actually ran (`ran && ok` for the
  cached portion) plus bounded provenance, never a cached overall summary,
  `reviewState`, pre-flight state, or final `ok` verdict;
- rebuild review substance/freshness, pre-flight presence, weakening, precedence,
  and the final summary live on every inspection. Explicit `/df-verify` remains
  uncached as it is today;
- key the proof on observed source fingerprints, command-relevant resolved config,
  and the exact expanded command/file inputs, including `{files}` substitution and
  changed-file lint coverage. Until content hashing lands, "observed" means the
  current file-set and `mtime/size` evidence, not every theoretically possible edit;
- never remove framework-owned review, pre-flight, or runtime bookkeeping from
  actual command arguments or lint coverage merely to make cache keys match. Cache
  only eligible steps whose declared readable inputs exclude those artifacts;
  artifact-consuming steps stay live. If an expanded argument set differs, that
  step misses rather than replaying evidence produced for different arguments.
  Per-step proofs can reuse independent eligible work while other steps run live;
- command failure, unreadable inputs, or an unstable tree stores no proof and
  conservatively evicts prior proof. A review failure keeps a stable command PASS
  but still blocks the overall verdict;
- the conservative first slice neither stores nor uses cross-review proof while the
  contract is weakened or pre-flight is open. Those cases need separate evidence;
- revalidate source stability and duty snapshots independently. Removing artifacts
  from the command key must not remove race protection around live duty reads;
- report `cached command PASS` provenance instead of replaying text that looks like
  a fresh execution.

Unlike B, C intentionally reuses an earlier execution after a review rewrite. It
therefore needs this stronger input contract. Arbitrary acceptance commands and
custom project commands must not silently be assumed independent of artifacts or
external inputs; keep them live or fingerprint every input they can read. Expanded
arguments alone do not prove what a process reads: `{files}` substitution is not an
input declaration. C is therefore not implementation-ready until command
eligibility is explicit (for example, declared readable inputs with framework
artifacts excluded); if that design is not worthwhile, retain B and the existing
full-fingerprint cache instead.

Measurement 2026-12-01 (post-B): a `/tmp/opencode/plan31_c_scan.py` pass over
the §3 sessions finds 206 review rewrites with no intervening source edit
across all 7 sessions (the loose upper bound on C-savable triggers: each one
invalidates the pass-cache key, since the key fingerprints review mtime/size).
Realized savings are strictly smaller: a trigger only costs commands when the
prior state was a cached PASS (red trees rerun legitimately) and an automatic
evaluation fires before the next source edit — both unobservable in
transcripts, per the §3 evidence limits. Against this, the same scan finds
1129 direct verify reruns on unchanged source, which no cache can touch (direct
calls bypass it; agent-behavior territory per diagnosis item 1). Live post-B
evidence is one evaluation (this session): deferred, zero commands. Verdict:
the residual does not justify C's cost (proof-cache redesign plus the still
missing eligibility design). Retain B and the existing full-fingerprint cache;
revisit C only if review-rewrite-after-PASS patterns grow. Confirmed by the
2026-12-08 post-B round (§10): residual commands-while-invalid are
overwhelmingly post-edit or pre-B code; C still declined.

Content identity still would not prove hermetic result equivalence. Dependencies,
environment, out-of-tree state, time, and flakiness remain explicit limits; none may
be described as "stale PASS by construction impossible."

Future test contract:

1. Missing/stale/template review → rewrite → PASS reuses one eligible command run;
   review removal after PASS blocks live without rerunning those commands.
2. The same sequence with `test_changed`, acceptance `{files}`, and `lint_changed`
   proves actual argv/lint coverage never drop bookkeeping: changed inputs miss,
   while only independently eligible steps may reuse declared-input proof.
3. Observed source add/delete/edit and command-relevant config changes re-run;
   review/pre-flight/runtime-only changes do not invalidate eligible steps that
   declare those artifacts unreadable, while artifact-consuming steps stay live.
4. Command failures and mid-run/cache-hit instability never store or replay proof;
   live review failures do not clear stable command proof.
5. Cache hits return actual live review/pre-flight states, preserve precedence, and
   never replay an obsolete overall summary; explicit manual verification remains
   uncached.

## 8. Deferred or independent options

### Changed-file-scoped `df verify`

Defer. The repository already has narrow project commands plus `gate.scope:
changed`, `commands.test_changed`, and `{files}` substitution. A separate
non-conclusive `df verify --scoped` would be another interface the agent must choose,
so it still would not fix direct reruns when the agent ignores advice.

If later justified, it needs a conservative full-matrix fallback for root config,
lockfiles, shared code, generated inputs, and unknown mappings. Scoped results must
remain iteration aids; the conclusive completion policy must be explicit.

### Content-hash hardening

Implemented 2026-12-01 (`fingerprintPath` in `src/core/harness.ts`): the
pass-cache key hashes file contents (SHA-256) instead of mtime/size, so
touches and same-tick identical rewrites hit while byte changes miss.
Unchanged-HEAD files never enter the key (only tracker/Git-changed files are
listed — no worktree walk), directories keep mtime/size so a shadowing
directory never silently disables caching, and the existing race
revalidation is unchanged. This was a cache-correctness change, not an
efficiency slice: it does not cover ignored dependencies or external state,
and it does not reduce direct shell reruns.

## 9. Rejected — addendum / "covers up to `<sha>`" reviews

The first draft's rejection remains unchanged. Letting intermediate commits append
"covers up to `<sha>`" moves the trust boundary from fresh coverage to agent
self-certification of a delta. Gate-side acceptance would need ancestry and path
coverage judgments, while SHAs rot under amend/rebase/squash and addenda encourage
rubber-stamping. The short skeleton and reuse of unchanged-scope specialist reports
recover much of the legitimate cost without a new bypass surface.

## 10. Measurement and future decision rule

The next measurement sample must contain comparable top-level sessions that start
after the wording commits, with at least one session on each harness. Counts should
be normalized per completed task or edit batch, not compared only as raw session
totals. Post-B sample: sessions starting after 2026-12-01 (B commit `d8e5a07`);
reminder automation `aut_2305320f3001ARGUOwKpglo8UX` fires 2026-12-08.
`gate-counters` log lines make items 3–4 directly observable in that sample.

Measure separately:

1. direct full-check executions per edit batch, including repeats with no observed
   intervening edit;
2. shell `grep -n`/`sed -n` inspections versus dedicated search/read tools;
3. automatic gate evaluations, review-reason blocks, and command executions spent
   while review is invalid;
4. cache hits/misses with provenance, if C is ever proposed for implementation;
5. review rewrites per task, distinguishing required fresh artifacts from rewrites
   caused by avoidable block loops.

Measurement 2026-12-08 (post-B round). Sample: 6 comparable OpenCode
top-level sessions (ODF project, Dec 1–5 starts, plus one animeRSS parent)
and 2 DSH top-level sessions (operator-memory, vcc-port), via the same
`plan31_survey.py` + `plan31_c_scan.py` method (`/tmp/opencode/plan31_postb.py`);
one-turn probes and reviewer children excluded as before. `gate-counters`
lines for Dec 2–8: 1099 evaluations (Dec 1 rotated out of the 5 MB log —
evidence limit). Pass: 185 stored (325 commands, legitimate first passes),
16 hits (0 commands — the cache replays). Blocked gate (red trees):
735 evaluations / ~748 commands, legitimate spend including one 728-eval
single-check loop Dec 2. Blocked review: 121 deferred evaluations at
0 commands (B firing where current code runs), against 36 full
evaluations + 6 standdowns spending ~179 commands while review was invalid.
The residual is dominated by one animeRSS session (27 stale+command evals)
running A-without-B code — 0/27 deferred with the A prefill present, while
B fires elsewhere — i.e. a stale `opencode serve` backend, the exact case
in `docs/user/opencode.md` ("Rebuilt but behavior unchanged"). Its 12
review rewrites all followed source edits (c-scan: 0 unchanged-source),
so none of its command runs were C-savable. Non-dbbc residual is ~8–9
evaluations. Unchanged-source review rewrites sample-wide: 60 (loose upper
bound on C triggers; realized savings strictly smaller — each needs a
cached PASS plus an evaluation before the next edit). Direct-call churn is
unchanged in intensity: verify/edit 0.22–0.70 (baseline 0.2–0.5),
full-check/edit identical in the heaviest session (0.10 vs baseline 0.11),
and 340+ direct verify reruns on unchanged source — out of any cache's
reach by construction. Shell `grep -n`/`sed -n` persists concentrated in
one debugging-heavy session (498 vs 265 dedicated calls; reversed
13 vs 414 in another): mixed picture, wording effect not demonstrated.
Verdict: C still declined — the residual commands-while-invalid are
overwhelmingly post-edit (legitimate) or pre-B code, and the trigger bound
(~60/week) does not justify a proof-cache redesign plus the still-missing
eligibility design. Retain B and the existing full-fingerprint cache.
Methodology notes for future rounds: OC sessions inherit whatever code
the background server loaded at its start (stale-backend caveat above);
hook and event net both call `evaluateCompletion`, so correlate counters
to verdicts per evaluation instead of summing naively; one 39-eval
deferred series (`work.ts`, session `idle-defer-1`) could not be attributed
to a known session and is kept in aggregates only.

Transcript counts alone cannot establish identical-tree redundancy. A future
implementation of B or C should emit structured, content-free counters so command
runs and cache decisions are observable instead of inferred from absent messages.
Implemented 2026-12-01: `evaluateCompletion` logs one `gate-counters` info line
per evaluated verdict (`outcome`, `reason`, `commandsExecuted`, `cache`,
`review` — categories and counts only), driven by the new `CacheDecision`
(`hit`/`stored`/`cleared`/`miss`/`unused`) on every inspection. Skipped and
disabled evaluations stay silent.

**Recommended order if implementation is later authorized:** A (feedback prefill),
then B (review-first blocking idles), then measure. C is conditional on residual
unchanged-input command runs after B (measured 2026-12-01: declined, §7).
Scoped verification stays deferred; content-hash hardening landed as the
independent correctness slice (§8).
