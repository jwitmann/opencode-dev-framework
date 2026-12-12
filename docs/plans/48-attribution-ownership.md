# Plan 48 — Attribution ownership: flows travel to the companion

Kind: detailed implementation plan. Status: PROPOSAL (2026-12-12).

Standalone architectural fix, not Plan 47 related. Problem: core
registers `df-init-*` commands and carries per-producer init flows for
capabilities it cannot run alone (all translators live in
`odf-attribution`), so companion-less installs show commands that can
only refuse. End state: the companion owns everything that produces
or analyzes findings; core owns contracts, registries, enforcement,
and verdict policy. Commands exist iff their flow is registered iff
the companion is installed — the list never overstates capability.

Uniform rule (the whole plan is three applications of it): **core
defines contracts, the companion implements them; presence is
probed, absence means absence.** Static safety holds on both sides —
the companion checks its implementations against core's interfaces
at its build; core checks its consumption at its build. Only
*presence* is dynamic (probe + catch), which is the point of
optional.

## 1. Non-goals

- No contract change: block schema, normalization, blame semantics,
  verdict policy, translator registry behavior all stay.
- No Plan 47 work: list-writing is built later, in its final home.
- No behavior change for companion-installed trees: same commands,
  same messages, same trial semantics, byte-identical gate verdicts.
  The only observable change is absence: no companion → no `df-init-*`
  commands, no attribution branch activity.

## 2. What lives where (end state)

Core keeps: block zod schema (config validation cannot leave core
without circularity), translator + flow + evaluator registries, the
gate-time guard + verdict fold (blame/split semantics unchanged;
their computation travels, the fold stays), shared pure primitives
(`findingKey`, blame parsing helpers — single source in core,
imported by the companion; producer-agnostic utilities, not feature
code), adapters (dispatch, never import implementations),
verify/status/profile, and everything non-attribution. Companion
owns: all translators (already), all three init flows, the shared
init machinery (`attribution-init.ts` — travels with its only
consumers), and the analysis bulk (below). Duty line, stated once:
the companion computes attribution mappings (mechanical); core owns
verdict policy (thresholds: any-own-fails, all-foreign-notes) —
judgment stays where the gate lives.

## 3. Slice 1 — contract seams in core (no moves yet)

Flow registry beside the translator one in
`packages/odf-core/src/core/attribution.ts`:

```ts
interface ProducerInitFlow {
  label: string;   // "tsc" | "eslint" | "semgrep" (open string)
  format: string;  // translator key the flow trials through
  parseArgs(raw: string): { refresh: boolean };
  runCommand(deps: AttributionInitCommandDeps): Promise<AttributionInitCommandOutcome>;
}
export function registerInitFlow(flow: ProducerInitFlow): void;
export function getInitFlow(label: string): ProducerInitFlow | undefined;
export function initFlowLabels(): string[];
```

Evaluator contract for the gate-time branch (same file):

```ts
interface AttributionAnalysis {
  own: Finding[];
  foreign: Finding[];
  unattributable: Finding[];
}
interface AttributionEvaluator {
  evaluate(input: {
    producer: string;
    format: string;
    changedFiles: string[];
    run: RunCommand;
    signal?: AbortSignal;
  }): Promise<AttributionAnalysis>;
}
export function registerAttributionEvaluator(evaluator: AttributionEvaluator): void;
export function getAttributionEvaluator(): AttributionEvaluator | undefined;
```

Semantics match the translator registry exactly: last registration
wins, lookup returns undefined when absent, never throws.
`AttributionInitCommandDeps`, outcome types, `Finding`, and
`RunCommand` stay in core; the companion imports types only.

Adapter rewire (×3 hosts, same pattern each): replace static/dynamic
imports of `run*InitCommand` and `parse*InitArgs` with registry
lookup at command-run time. Adapter setup retains the (now
side-effect-only) flow imports during this slice, so registration
still happens and behavior is unchanged — the existing suites prove
it. All host-specific wrapping stays byte-identical: toasts,
delivery, `checkAlive`, reload, session scoping, refusal text. Only
the flow source changes (import → lookup).

Harness wrapper (thin, stays): the guard
(`attributionArmed && producer`) plus evaluator lookup plus the
verdict fold, unchanged in policy. The analysis body (run, translate
call, blame acquisition/parse, split computation) moves in slice 3.

Fail-before tests (core): unregistered label returns undefined; last
registration wins; adapter dispatch with an absent flow degrades
exactly as today (precondition refusal path, not a throw).

## 4. Slice 2 — move flows + machinery + tests to the companion

Move `packages/odf-core/src/core/{tsc,eslint,semgrep,attribution}-init.ts`
to `packages/odf-attribution/src/init/` (same filenames; machinery
alongside its only consumers). Move the three init test files to
`packages/odf-attribution/tests/` unchanged — the move is
behavior-preserving, proven by the same suites passing before and
after (companion suite must run them green in CI).

Import audit at move time (no stragglers — grep every importer):
core machinery imports (`config.ts`, `host.ts`, `command-utils.ts`,
types) keep resolving via the existing core dependency; add `yaml`
(and `zod` iff the moved code imports it — verify, don't assume) to
the companion manifest. Companion `src/index.ts` imports the moved
modules for side-effect registration (flows + translators together).
`parse{Tsc,Eslint,Semgrep}InitArgs` move with their flows;
`core/commands.ts` drops them (verify no other consumer via grep);
adapters use `flow.parseArgs`.

Probe + conditional registration (per adapter): at command-setup
time, `await import("opencode-dev-framework-attribution/register.js").catch(() =>
null)` — dynamic probe of the companion's **host-agnostic registration
module** (translators + flows, no host imports), NOT the package index
(which imports `@opencode/plugin` and must stay OpenCode-only). This
requires splitting the companion entry: `src/register.ts` holds all
side-effect registrations, `src/index.ts` becomes the thin OpenCode
wrapper importing it. No hard dependency, no plugin-load-order
dependence (core actively probes rather than passively hoping; the
existing "companion after core" doc governed gate-time translator
availability and is superseded for registration purposes — the probe
makes host order irrelevant). Register each `df-init-*` host command
only when its flow is present in the registry afterward. Probe-miss
registers nothing and throws nothing. Module cache makes the probe a
no-op when the host already loaded the companion. Side effect,
intended: nothing in-repo loads translators on DSH/Pi today, so the
probe first-brings them there — hand-written-block trees on those
hosts may change verdict (block-on-merits → attributed split);
live-verify, don't assume. Build-time verification (load-bearing for
the whole visibility feature): prove package-name resolution from
core's runtime on a real host install — not just the monorepo, where
workspaces make everything resolvable. If the host loader cannot
resolve the companion package, fall back to a registry-presence
check with a documented load-order requirement (companion first):
same absence semantics, weaker guarantee. Record which one held and
where.

Help generation: `core/format-status.ts` (and the TUI help modal —
audit `tui.tsx`) builds the init-command list from registered flows
instead of the static list, so help matches capability on every tree.

Fail-before tests: probe-miss → commands absent (all three hosts,
stubbed probe); probe-hit → identical behavior to today (existing
adapter init tests, repointed at lookup); probe target stays
host-free (registration-module import pulls no `@opencode/plugin` —
enforced by a test importing it in isolation). Companion suite: moved
flow tests green; core suite: minus moved files, still green.

## 5. Slice 3 — move the analysis bulk behind the evaluator contract

Companion implements `AttributionEvaluator`: run producer through
the passed `run`, translate via the registry, acquire/parse blame,
compute the own/foreign/unattributable split, return labels. Core
harness keeps guard + lookup + fold — verdict policy untouched;
finding/notice keys stay un-namespaced and notice assembly stays
byte-identical (Plan 47 adds entry namespacing later).

Parity requirement (the slice's proof): same fixture, same verdict
before and after. The moved suites passing unchanged plus adapter
gate tests repointed at the evaluator *are* the parity proof — any
verdict difference fails the gate. Fail-before tests: evaluator
absent mid-gate with a wired block → falls through to block on the
check's original merits, exactly as today's unregistered-format
path (`harness.ts:2357-2367`): not a throw, not silent green.
Evaluator throws mid-gate → fail-closed (gate blocks), same as a
crashing producer today.

## 6. Slice 4 — docs + live matrix

- Root README + install docs: attribution (wiring + blame) requires
  the companion; core-alone lists no init commands and runs no
  attribution branch. Command docs note conditional availability.
- Live verification on all three hosts: companion absent → commands
  absent from registration and help; companion present →
  `df-init-tsc` wires a single-project fixture end to end (trial →
  block → gate honors it) with verdicts identical to the pre-move
  baseline. Record version + date + evidence location per the
  evidence bar.

## 7. Verification (per slice, per `AGENTS.md`)

`npm run check`, `lint:md` (touched Markdown), `lint:dup`
(zero-tolerance on `src/` — a move is delete+add, not copy; flag any
dup hit as a real finding), `typecheck` (both packages, including
cross-package interface conformance), `test` (both suites), `build`
(both `dist/`s). One full gate run per finished slice batch, log
saved and reused for views. Each slice commits independently
revertible (slices 2–3 are delete+add moves; revert = move back,
suites prove it). Fresh review artifact per change batch
with the battery ledger; docs-only batches get `lint:md` only.

## 8. Sequencing

This lands before any Plan 47 implementation: list-writing front ends
get built once, in their final home, not moved twice. No shared
files with Plan 47 change meaning — Plan 47 stays a pure direction
plan until its own APPROVED detailed plan is commissioned.

## 9. Decided (were open, resolved 2026-12-12)

- Companion layout: `src/init/` directory (mirrors `scanners/`;
  machinery alongside its only consumers).
- No type re-exports from `odf-attribution` (no consumer; adapters
  use core's interfaces). Add only on a real consumer.
