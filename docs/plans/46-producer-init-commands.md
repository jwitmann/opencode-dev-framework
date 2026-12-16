# Plan 46 — Producer init commands (tsc, eslint)

Kind: thinking/direction plan. Status: APPROVED (2026-12-12) for the
tsc slice; eslint approved the same day (user decision in session).
Both slice designs below are gospel for implementation; anything
beyond them evolves freely until approved.

**Decision (2026-12-12, user-approved):** the plan's "machinery
exists" assumption was half true — the trial runner hardcodes the
sarif format and all block-IO errors say "semgrep", so a tsc front
end cannot reuse it untouched. The slice extracts the generic
machinery (block read/write/refresh, trial-run, command executor)
into `core/attribution-init.ts` parameterized by producer label;
`semgrep-init.ts` keeps identical exports and byte-identical messages
(all existing tests pass unchanged — that is the proof); `tsc-init.ts`
is the thin front end. Touching semgrep-init's internals with zero
behavior change, not its surface.

## 1. Goal

`df-init-semgrep` proves the shape: detect → trial-run through the
real translator → write the `gate.attribution` block → hand off the
report. Give `tsc` and `eslint` the same treatment as focused,
producer-specific commands (`df-init-tsc`, `df-init-eslint`) on all
three hosts (OpenCode server command, DSH command, Pi command —
the df-init-semgrep parity precedent). `df-init-semgrep` stays as-is:
it sets up semgrep, accurately named; the new commands do not merge
into it and it does not generalize into them.

## 2. Why these two, in this order

- **tsc first (smallest surface).** Detect `tsconfig.json`; confirm
  the `tsc` binary; trial-run `tsc --noEmit --pretty false` through
  the real `tsc` translator; write `check`/`producer`/`format: tsc`.
  No baseline tags, no rule presets, no refresh logic. The recipe's
  wiring rule ships in the handoff text: the plain typecheck step
  must be dropped for the block/notice split to take effect.
- **eslint second.** Detect flat config vs legacy eslintrc; confirm
  binary; trial-run `eslint --format json .`; write the block with
  `format: eslint-json`. Same recipe note applies where eslint
  already runs as a lint gate step.

## 3. Shape (mirrors df-init-semgrep, per producer)

Each command: preconditions (translator registered, binary present,
config detected) → trial-run of the exact producer string through
the registered translator → idempotent block write (re-run reports
status, touches nothing — the df-init-semgrep `--refresh`/rerun
precedent) → handoff report to the session. Shell-less single
commands only; `{files}` rejected — the producer contract already
in force. No new core ports: the init machinery (detect, trial,
write, handoff) exists; these are new producer-specific front ends.

## 4. Relation to other plans

- Plan 44 (frictionless init) targets `/df-init` turn cost — no
  overlap; these commands are new surface, not a rework.
- Plan 45 (trufflehog translator) relocated out of ODF scope
  2026-12-16 (a pre-release / CI-adjacent home, not this plugin);
  no trufflehog init will be sketched here.
- Recipe (producer-recipe.md) already documents both blocks by hand;
  the commands mechanize what the recipe teaches. Recipe stays the
  reference; commands stay thin.

## 5. Non-goals

No generic `df-init-attribution` wizard (detection-everything in one
command is the complexity this plan avoids); no changes to
`df-init-semgrep`; no new core ports; no baseline/tag logic for
producers that need none; no push — release and publish stay
deliberate user actions.

## 6. Post-slice hardening (review-driven, 2026-12-12)

Two independent reviews of the three-slice tree converged; fixed:

- **Shared flow.** `run*Init` orchestration (×3, ~80 identical lines)
  extracted to `runProducerInitFlow` in `attribution-init.ts` with a
  `ProducerInitSpec` descriptor (commandName/label/format bound once,
  `precheck` + optional `postWrite` hooks). Front ends keep detection,
  plan-building, and wording — the §3 boundary, one level up.
- **Foreign refresh refused.** `refreshAttributionBlock` throws when
  `state.format !== plan.format` instead of silently converting
  another producer's block.
- **Semgrep cwd.** `checkSemgrepBinary(directory, run)` probes the
  target directory (was process cwd). Single-step shape kept — no
  `npx` fallback for a pip/brew binary (deliberate).
- **Identity/deps/parser dedup.** `*InitCommandDeps` are
  `Omit<AttributionInitCommandDeps, ...>` aliases; `parse*InitArgs`
  are aliases over `parseInitArgs(rawInput, commandName)`.
- **Executor honesty.** Deliver-failure error branches on
  `outcome.clean` (nothing-written vs wired).
- **Pre-trial gate check.** `checkAttributionWirable` refuses scalar
  `gate:` (JSON + YAML), matching the writers.

Parked (not now): per-adapter registration descriptor loops (3
adapters + `bin/df` — bigger, riskier, separate change); release-tag
charset validation (touches semgrep behavior); abort-contract doc
beyond the flow comment.

Exception to the §5 "no changes to `df-init-semgrep`": the cwd probe
fix and the mechanical flow rewire touch its internals. Surface is
preserved — same exports, byte-identical messages, same trial
semantics — proven by its suite passing unmodified (214/214 across
the five init/command suites; 1474/1474 full).
