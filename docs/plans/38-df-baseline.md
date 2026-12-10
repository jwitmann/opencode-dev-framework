# Plan 38 — `df baseline` implementation (Feature A)

Kind: detailed implementation plan (`APPROVED` gospel 2026-12-10 —
review delegated to the lead: full adversarial read, two rounds, all
findings applied — see review artifact. Implements the resolved
Feature A design in plan 36 (all three sign-offs `[DECIDED
2026-12-10]`). Approval makes it gospel: follow exactly, justify
deviations, confirm material deviations first.

## 1. Goal

A team adopting the plugin on a legacy-red repo runs `df baseline
--write` once, commits `.dev-framework/baseline.json`, and the gate
passes with a naming note on the accepted (check × file) pairs while
blocking on anything new. Opt-in and inert by default: no
`gate.baseline` section → zero behavior change.

## 2. Non-goals

- No `test`/`typecheck` baselining in v1 (fail-closed validation).
- No line-level findings (Feature B treadmill explicitly deferred).
- `df init` scaffolds the behaviorless `.dev-framework/.gitignore`
  (`*` + negations for the committed files, see §6) skip-if-exists,
  never overwrite — per the DECIDED option (a) in plan 36. Ignore files
  change no gate behavior, so this is not new setup under the ground
  rule. `df-update` ensures the same file on every run (drift or not —
  the invocation already consents to framework-dir management), and
  `df status` reports when it is missing (heal via `df init`) — so
  long-lived checkouts that predate the scaffold heal without a
  re-init. `df baseline --write` ensures it too, for repos that adopt
  the baseline before any init/update run.
- No pass-cache population for baselined passes (red tree re-verifies
  live every idle; the spawn cost is the design, plan 36 §State).

## 3. New module: `src/core/baseline.ts`

Pure logic + file IO. No host imports. IO takes an optional `io`
param (`{ readFile, writeFile }`, defaulting to `node:fs/promises`),
so unit tests inject memory without Deps churn.

Name-collision note (binding): `deps.baseline: EnforceableSnapshot`
(`./weakening.js`, contract-weakening detection, plan 31) is unrelated
to this feature. The new code lives in `config.gate.baseline` +
`baseline.ts` failure-pair functions only. Do NOT reuse the deps
field, do NOT rename it here (scope discipline).

- `baselineEntrySchema` (zod): `{ signature: z.string().min(1),
  files: z.array(z.string()), acceptedAt: z.string().min(1),
  by: z.string().optional(), reason: z.string().min(1) }`.
  `baselineFileSchema`: `{ version: z.literal(1),
  entries: z.array(baselineEntrySchema) }`.
- `loadBaselineFile(absPath, io): Promise<BaselineFile | null>` —
  null when absent. Invalid JSON or schema → throw `Error` naming the
  path (callers fail closed; see §4).
- `matchBaselinePair(entries, signature, files): BaselineEntry |
  undefined` — exact pair equality: `entry.signature === signature`
  AND sorted file arrays element-equal (same comparison as the
  no-progress pair check, `harness.ts` no-progress block).
- `entryChecks(entry): string[]` — check identities in the entry's
  signature via `checkIdentity` (below); non-`gate:` signatures → `[]`.
- `checkIdentity(stepName): string` — real lint steps are per-file
  (`lint:<path>`, `gate.ts:350`), so a real failure signature is
  `gate:lint:src/a.ts,...`, never `gate:lint`. Identity rule:
  `stepName.startsWith("lint:") ? "lint" : stepName` (only `lint`
  uses the `name:path` form; `test`, `typecheck`, acceptance steps are
  plain names). `entryChecks` maps each comma-segment of a `gate:`
  signature through this rule.
- `fullyStaleEntries(entries, report): BaselineEntry[]` — entry is
  fully stale iff every one of its checks appears in `report.steps`
  with `!skipped && result !== undefined` (the canonical ran filter,
  `gate.ts:426-428`) AND none appears in `report.failedSteps`. A check
  that didn't run proves nothing → not stale. Partial overlap (some
  entry checks still failing) → not stale.
- `formatAcceptanceNote(entry): string` — names the pair, exit
  context, `acceptedAt`/`by`/`reason`, and `0 new`. Exact shape:
  `Known failures accepted in baseline (gate:lint:src/a.ts on
  src/a.ts, src/b.ts — accepted 2026-12-10 by X: reason). 0 new
  failures.` (signature verbatim + the pair's file list).
- `gateFailureSignature(failedStepNames: string[]): string` —
  `gate:` + sorted names joined by `,`. Used by the `failureSignature`
  gate branch (§4 step 1) AND by the CLI (§6) — one way to compute a
  gate signature, no second implementation.
- `mergeBaselineEntries(existing, proposed): BaselineEntry[]` — union
  by (signature, files) key; EXISTING entries win on key conflict
  (a `--write` after a fix-then-rebreak cycle must never clobber a
  curated `reason`/`by` with a fresh TODO placeholder — first
  acceptance date is the honest one); only new keys are added. Output
  sorted by (signature, files.join) for stable diffs.
- `writeBaselineFile(absPath, file, io)` — JSON with 2-space indent +
  trailing newline.

## 4. Policy: `src/core/harness.ts` `evaluateCompletion`

Insertion point: after the advisory pass-through (`if
(!config.gate.block_on_failure)` block), before the prefill/summary —
i.e. standard/strict block path only. Advisory/off never consult the
baseline (plan 36 §Profiles).

Guard (all must hold, else fall through unchanged): `config.gate
.baseline !== undefined && gateFailed && !reviewMissing &&
!preflightOpen && !weakened`. Review/preflight/weakened failures block
unchanged; belt and braces with the fact that their signatures
(`review:*`, `preflight:open`, `weakened:*`) can never equal a `gate:*`
entry.

Precedence note (binding): the standdown-memory early path runs before
the inspection/policy below, so a tree carrying a pre-existing
`stoodDownKey` from BEFORE the baseline was added stays silent without
consulting the baseline and without the acceptance note. Accepted: a
silenced run renders no verdict detail by design, and the naming
promise covers runs that render verdicts. Consequences the tests lock:
(1) the baselined pass clears snapshots/counts, so the NEXT idle
re-evaluates and the note fires — memory never suppresses a baselined
pair twice; (2) after reuse-budget exhaust the memory path falls
through and the baseline IS consulted.

Steps:

0. Pass-path staleness (binding addition from implementation review):
   a clean pass never ACCEPTS anything, but a fully-fixed tree would
   otherwise never surface its stale entries (acceptance lives on the
   block path below, which a green tree never reaches). So in the real
   pass branch, when `config.gate.baseline !== undefined &&
   config.gate.block_on_failure && !inspection.skipped && report.ran`:
   load the file (absent → nothing; corrupt → log `"error"` naming the
   path, continue the pass unchanged — the verdict is already pass, so
   fail-closed has nothing to close); compute
   `fullyStaleEntries(entries, report)` against the real all-green
   report; if `prune === "auto"` and stale non-empty, remove them,
   `writeBaselineFile`, log each removal; if stale non-empty (either
   mode), append the same stale-notice text to the pass `note`
   (`stale: "fail"` degrades to notice — a passing run cannot block).
   No `baselined` counters marker (not a baselined pass); pass-cache
   behavior unchanged (green trees cache normally). Advisory/off skip
   entirely (never consult — plan 36 §Profiles). Byte-identical note
   when nothing is stale.

1. Hoist the existing signature computation (the `weakened ? ...
   : gateFailed ? ...` expression) into a shared
   `failureSignature(report, inspection): string` helper used by both
   this path and the no-progress path — no behavior change, no second
   way to compute it. `files = [...changedFiles].sort()`.
2. Load: `loadBaselineFile(resolve(directory,
   config.gate.baseline.file))` (`resolve`, not `join` — add it to the
   existing `node:path` import — so an absolute `file` value works
   as-is).
   On throw (absent → null is fine; corrupt → throws): log
   `"error"` naming the path and fall through to the normal block path
   (fail-closed). Absent file + configured section → same fall-through
   with a one-line log ("baseline configured but file missing — run
   `df baseline --write`").
3. v1 scope double-guard: every name in `report.failedSteps` must
   satisfy `checkIdentity(name)` ∈ `config.gate.baseline.checks`, else
   no match (config-load validation in §5 already rejects non-`lint`
   lists; this guards programmatic callers against the `lint:<path>`
   step shape).
4. Match (`matchBaselinePair`): on hit → baselined pass. Mirror the
   real pass state ops exactly: capture `trackedBefore =
   tracker.getChangedFiles()` fresh (branch-local in the pass path —
   NOT already in scope here), `policyBlockCountBefore` /
   `policySnapshotBefore` (in scope from above); `tracker.removeFiles(changedFiles, directory)`;
   `blockCounts.clear(sessionID)`; `stuckSnapshots.clear(sessionID)`;
   `failureMemo` reset (`fingerprint`/`report`/`reuses` null, mirroring
   the pass path); `passCache` INVALIDATION (`key`/`summary` = null,
   mirroring the invalidation branch — the red tree must re-verify live
   every idle). Same `isAbortedSignal` checkpoints +
   `cancelPolicyMutation` pattern as surrounding code.
   `emitCounters("pass", reason)` gains the marker via an optional
   `extra` param (`extra?: { baselined?: true }`, spread into the
   emitted object) — conditional, so non-baselined counters lines stay
   byte-identical (bench S1–S7 baselines must not move).
   Return `{ decision: "pass", changedFiles, note:
   formatAcceptanceNote(entry) }`.
5. No match → staleness on the current run's evidence
   (`fullyStaleEntries(entries, report)`):
   - stale non-empty + `prune === "auto"`: remove them from the file,
     `writeBaselineFile`, log each removal (`"info"`, entry signature and
     files), then fall through to the normal block path (the current
     pair is unbaselined → blocks on its merits).
   - else stale non-empty + `stale === "fail"`: block path, with
     `\n\nBaseline: entry <sig> on <files> no longer fails — run
     \`df baseline --prune\`.` appended to the block summary (agent
     may run `--prune`: mechanical, pre-authorized by config).
   - else stale non-empty: same appended text as an info notice (no
     verdict change; the run blocks on its merits if the pair is
     unbaselined, passes if clean).
   - Partial overlap (entry shares ≥1 failed check, pairs differ):
     append info notice suggesting `df baseline --write` to narrow
     the entry. Never prune partial entries.
   - No match, no stale (plain new failure under a configured
     baseline): block on merits + re-baseline hint appended
     (`Pair differs from baseline — run df baseline --write to accept
     it, or fix the failure`), per plan 36 toil-accepted.
6. Blocked-path counters unchanged (no new fields on block emissions).

## 5. Config: `src/core/config.ts`

- Raw schema: `gate.baseline: z.object({ file: z.string().min(1),
  checks: z.array(z.string()).min(1), stale:
  z.enum(["notify", "fail"]).optional(), prune:
  z.enum(["manual", "auto"]).optional() }).optional()`.
- `resolveConfig`, end of function after the `gate:` object is built:
  if `baseline` is present and `baseline.checks` contains anything but
  `"lint"`, THROW `Error('gate.baseline.checks: only "lint" is
  supported in v1 (test/typecheck baselining needs separate approval
  — plan 36).')`. `resolveConfig` is the single choke point producing
  `ResolvedConfig` (used by `loadConfig` AND directly by tests), so the
  throw is load-time fail-closed in production and directly
  unit-testable: loud error, never a silent pass.
- Flat shape: nested-only, documented. `mapFlatConfig` ignores unknown
  keys, so `gate.baseline.*` is unreachable from the flat shape; no
  `gate_baseline_*` keys are added (flat is legacy compat; new feature,
  nested YAML only). Config test asserts a flat `gate_baseline_file`
  key is ignored (baseline stays undefined).

## 6. CLI: `df baseline` (`bin/df` + `src/core/installer.ts`)

- `df baseline [dir]` — print proposed entries as JSON to stdout.
  Load the repo config through the project's existing loader (same
  resolution `df profile` uses via `existingConfigPath`); must contain
  `gate.baseline`, else `process.exitCode 1` + "no gate.baseline in
  config — add it first".
  Discover changed files via `gitChangedFiles(run, dir)` (exported
  from harness.ts — reuse, no second implementation; note arg order)
  and filter them exactly like policy:
  `filterGateIgnored(config, [], gitFiles, dir)` (empty session
  ignores — a CLI has no session). Pass the result directly as
  `runGate`'s `changedFiles` (`runGate` takes `string[]`, no tracker
  involved); run `runGate(runCommand, config,
  files, { cwd: dir })`. Git-failure guard (binding):
  `gitChangedFiles` returns `[]` when git fails, which is
  indistinguishable from a clean tree — so on empty `files`, run one
  `git rev-parse --is-inside-work-tree` guard: non-zero →
  `process.exitCode 1` with "not a git repo or git failed — cannot
  compute the failure pair" (never print "tree clean" on a git error;
  legit-clean trees pay one extra spawn). On a clean tree print
  "tree clean — nothing to baseline", exit 0. CLI proposes gate pairs
  only: signature via shared `gateFailureSignature(report.failedSteps
  .map(s => s.name))`; review/preflight failures are out of scope for
  generation (policy never consults the baseline for them — §4 guard).
  On failure print `{ version: 1, entries: [proposed...] }` where each
  proposed entry = `{ signature, files, acceptedAt: <YYYY-MM-DD>,
  reason: "TODO: why this is accepted" }`; `--write` writes exactly
  what was printed and the human edits `reason`/`by` before
  committing. The placeholder satisfies `min(1)`, so a committed TODO
  is possible — accepted residual: it names itself (`TODO: ...`) in
  the pass-with-note every run until edited. `by` omitted.
- `df baseline --write [dir]` — same evaluation; merge proposed into
  the existing file (or create; existing keys win per
  `mergeBaselineEntries` — print "N new, M kept"); ensure
  `.dev-framework/` + the dir-local gitignore (content:
  `BASELINE_GITIGNORE`) when absent (`df init` scaffolds it for new
  repos, `df-update` for existing ones; `--write` covers the rest);
  refuse to merge into a corrupt file (explicit error, no clobber);
  print written path + entry count. `BASELINE_GITIGNORE` =
  `*\n!baseline.json\n!hardening.md\n!.gitignore\n` — `hardening.md`
  is agent-drafted but team-reviewed (team-setup commits it), so the
  bare `*` must not hide it; the self-negation keeps the scaffold
  committable (verified: git would otherwise ignore the gitignore file
  itself, and honors all three negations).
- `df baseline --prune [dir]` — same evaluation; compute
  `fullyStaleEntries`; remove (never add); log each removal; print
  remaining count. Exit 0 even when nothing is stale ("nothing to
  prune").
- All three: `process.exitCode 1` with usage text when config section
  absent; never write without the flag that names the write.

## 7. Observability follow-ups

- `bench/`: lint-red fixtures (config: `commands.test: "true"`,
  `commands.lint: "false"` — plain string = default command per
  `normalizeCommandMap` — `gate: { run_typecheck: false,
  lint_changed: true, require_review: false }`, stub returns exit 1
  for the lint command; failed step `lint:src/a.ts`, signature
  `gate:lint:src/a.ts`). S8 (baseline file in the tmp dir with the
  matching pair + `gate.baseline: { file, checks: ["lint"] }` →
  pass-with-note, spawns 2 — one live eval (test + lint) —
  `baselined: true` on the counters line) and S9 (stale entry +
  unbaselined pair → block + prune notice, both under default
  `stale: "notify"` / `prune: "manual"`).
- `bench/analyze-log.mjs`: `totals` gains a `baselined` count
  (entries with `baselined: true`). One-line shape change, documented
  in `bench/README.md`.

## 8. Verification (gospel acceptance)

Fail-before tests in `tests/` (harness + config + installer +
baseline suites, stubbed host — never shell out):

1. baselined pair → pass-with-note, zero blocks, counters carry
   `baselined: true`, note names pair + reason (lint-red fixture per
   §7: `lint: "false"` + `lint_changed: true`, signature
   `gate:lint:src/a.ts`).
2. same tree + one new failing file → block (pair differs).
3. fixed failure → prune notice appended, file untouched on disk.
4. corrupt baseline file → block on merits + loud log (fail-closed).
5. absent file + configured section → block on merits + one-line log
   naming `df baseline --write` (distinct from corrupt-file test 4).
6. `stale: "fail"` → stale entry blocks naming `--prune`;
   same under advisory → notice only (profile contract wins).
7. `prune: "auto"` → stale entry removed + logged, run blocks on
   merits; partial overlap never pruned.
8. baselined pass → next idle re-runs live (passCache null; assert 2
   spawns on the follow-up eval).
9. review/preflight/weakened failures never consult the baseline.
10. `df baseline` (installer-level, stubbed run): print/write/prune
    round-trip with "N new, M kept"; merge never overwrites a curated
    `reason`; `--write` ensures dir + dir-local gitignore; `df init`
    scaffolds the gitignore skip-if-exists; corrupt file refusal;
    empty-git + failing rev-parse → explicit error (never "tree clean"
    on git failure).
11. Bench S8/S9 green; `npm run bench` thresholds cover the new
    scenarios (observed+1, exact sequences).
12. `checks: ["test"]` in YAML loads fine; `resolveConfig` throws the
    v1 error at load (fail-before: exit path, message names plan 36);
    flat `gate_baseline_file` key ignored (baseline undefined).
13. Pre-existing standdown memory + matching baseline → silent
    standdown, no `baselined` counters; drive to reuse-budget exhaust
    (existing suppression-cycle pattern) → falls through and the
    baseline matches with note. Locks the §4 precedence both ways.

Then: `npm run check`, `lint:md`, `lint:dup`, `typecheck`, full
`test`, `build`, `bench` — all green, saved to one log and reused.
Full review battery (product code): pattern, style, correctness,
evidence. Fresh artifact naming every changed file.

## 9. Residuals (accepted, stated)

- New error inside an already-failing file+check is not "new"
  (plan 36 granularity limit — the accepted design, not a gap).
- Flake-churn under `prune: "auto"` (fail-closed: churn, never silent
  acceptance).
- Baseline merge conflicts resolve in the user's merge tool (entries
  sorted for stable diffs).
- `df init` scaffolding the dir-local gitignore is behaviorless
  ignore hygiene (no gate behavior changes), not new setup — conforms
  to DECIDED option (a). Amendment (user-requested gap fix): `df-update`
  ensures the same file on every run and `df status` reports when it is
  missing, so pre-scaffold checkouts heal without a re-init; no parked
  item remains.
- Legacy-home repos (`.opencode/opencode-dev-framework/` state dir)
  are out of scope: the neutral `.dev-framework/` home is canonical;
  migration carries the scaffold.
- Tracker-only pairs: the CLI captures the git-visible tree, so a
  policy pair containing tracker-only files (live-session edits to
  gate-ignored paths) can never match a CLI-generated entry. Escape
  hatch: entries are hand-editable JSON (the §3 schema is the
  contract); the block message's re-baseline hint covers discovery.
  Accepted residual, not a gap.
