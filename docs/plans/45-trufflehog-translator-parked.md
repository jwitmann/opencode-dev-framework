# Plan 45 — Trufflehog translator (DISMISSED 2026-12-16)

Kind: thinking/direction plan. Status: SUPERSEDED — dismissed with
reason by user decision 2026-12-16 (see Dismissal below, which
overtakes the Relocation section). Do not implement here, do not
unpark here, and no pre-CI plan or separate plugin will be pursued
for it either. The sufficient answer is git hooks plus existing CI
tooling.

## 1. Context

The companion (`opencode-dev-framework-attribution`) is the translator pack:
`sarif` (generic interchange), `semgrep-json`, `eslint-json` — core owns
the ports, companions register, seam direction enforced by `seams.test.ts`.
A trufflehog translator (`format: "trufflehog"`, parsing `trufflehog --json`
JSONL into `Finding[]`) is the natural next producer after `tsc` (plan 44
or its filed equivalent): same ~90-line pattern, no core changes.

## 2. Precondition (why parked)

Trufflehog output is secret material by design — unlike every other
producer, where secrets in findings are incidental. Before this plugin ever
carries live secrets in findings rows, an EXISTING protective solution must
be vetted first: what the consumer side already uses (pre-commit blockers,
push protection, or equivalent), confirmed sound and present where the
findings would be consumed.

- We do not build our own redaction/leak module, ever (§3).
- Vetting is a research task, not a code task: survey, pick, verify
  installed. Only then does this plan unpark.
- Checked 2026-12-12: this repo itself has no such layer (no pre-commit
  config, no git hooks, no secret scanning in CI) — the vetting starts
  from zero.

## 3. Philosophy lock (survives unpark)

When built, the translator maps faithfully: path + line from
`SourceMetadata`, `ruleId` = `DetectorName`, producer evidence carried as
`snippet` verbatim — same as semgrep's `extra.lines` precedent. Strictness
is purely syntactic (missing file/line/detector → `AttributionError`).
Nothing is dropped, filtered, or masked on content grounds. The plugin
reveals; leak prevention belongs to the blockers in §2 and the host layer,
never to a guest translator. (Stated by user 2026-12-12: a redaction module
is against the project philosophy.)

## 4. Unpark sketch (not authorized)

1. `packages/odf-attribution/src/scanners/trufflehog.ts` + side-effect imports
   in all three composition roots (`index.ts`, `adapters/dsh.ts`,
   `adapters/pi.ts`); `entries.test.ts` + `seams.test.ts` updates.
2. Unit tests per `translators.test.ts` convention (real captured
   `trufflehog --json` fixture, malformed → throw, empty →
   `EmptyFindingsError`, registry-level `translateProducerOutput` case).
3. README formats-table row + recipe section (producer command + gate
   block; contract: one shell-less command, no `{files}`, exit ignored).
4. Companion minor bump; core untouched. Release stays a deliberate user
   action afterward.

## 5. Non-goals

No redaction, no secret handling of any kind, no core changes, no new
packages, no rename, no overlap with the tsc work (proceeds independently).

## Amendment (plan 50, 2026-12-14)

User sign-off granted for plan 50's opt-in sanitized variants
(`semgrep-json-sanitized`, `sarif-sanitized`): for entries that elect
them, snippet/message evidence is dropped and the message is a
synthesized pointer. The §3 faithful-mapping lock is unchanged for
the default formats, and this plan stays PARKED for Trufflehog — no
Trufflehog translator was built under plan 50 v1, so §2's vetting
precondition still governs any future faithful `trufflehog` format.

## Amendment (routine-gate exclusion, 2026-12-16)

Stated by user 2026-12-16: a trufflehog entry must never be a routine
gate — at most an opt-in extra pass. Three grounds: (1) cadence — the
gate re-renders findings on every block up to `max_blocks`, and each
re-render of a verbatim secret (required by the §3 lock) is another
copy in another transcript; (2) verdict — the agent cannot rotate a
credential or purge history, so a secret finding is a verdict the loop
cannot close, i.e. a pager, not a gate; (3) layer — pre-commit
blockers and push protection already cover the commit/push boundary
where secrets actually escape. On unpark, the entry is scoped narrowly
and documented as "the gate reports presence; the response happens
outside the agent loop, by a human." This amendment constrains the §4
sketch; it does not unpark it.

## Relocation (not ODF scope, 2026-12-16)

Stated by user 2026-12-16: the trufflehog idea belongs to a pre-CI
plan or a different plugin that runs checks BEFORE a release
specifically — not to this framework. Grounds, established in
discussion: ODF enforces turns (guardrails deny the edit, the gate
continues the turn), and a release is not a turn — there is no
loop to steer and no agent to continue, so a release check cannot be
a framework gate. The coherent division is provider vs boundary: a
pre-release plugin *provides* runnable passes, and the release
pipeline (`release.sh`, CI required checks) *owns* the boundary by
invoking them. The §3 faithful-mapping lock and the README one-job
stance stay in force for ODF; whether the relocated home redacts,
pages a human, or blocks the release is that home's decision, not
this plugin's. No pre-CI plan or plugin is sketched here — this
section records the address, not the design.

## Dismissal (with reason, 2026-12-16)

Stated by user 2026-12-16: dismiss the plan, with reason. This
section overtakes the Relocation section above — no pre-CI plan or
separate plugin will be pursued either. Grounds, in the order they
were established:

1. **Not a routine gate.** A trufflehog entry re-rendered on every
   block up to `max_blocks` multiplies verbatim-secret copies across
   transcripts (cadence); the agent cannot rotate or purge, so the
   verdict is a pager, not a gate (verdict); commit/push boundary
   tools already cover the escape point (layer).
2. **Not a framework pre-release concern.** ODF enforces turns;
   a release is not a turn. The framework can provide runnable
   passes but cannot own a release boundary — and a provided pass
   here would be a thin wrapper around running the tool directly.
3. **No new value proposition.** Industry placement is mature and
   correct: PR-diff verified gating in CI, scheduled full-history
   sweeps, lightweight pre-commit hooks. Every ODF-shaped
   contribution dissolves into a wrapper around solved tooling;
   the one unserved niche (agent-attribution forensics) is
   postmortem material, not a plugin, and is unjustified without
   an observed incident.
4. **The sufficient answer is a git hook.** A pre-push hook running
   the scanner over what's about to leave the machine covers the
   boundary that matters, fires regardless of author (human or
   agent), and reports to someone who can rotate. No turn logic,
   no transcripts, no framework involvement.

The §2 vetting precondition and the §3 philosophy lock are closed
with the plan, not transferred: there is no home in this project
whose design they would constrain.
