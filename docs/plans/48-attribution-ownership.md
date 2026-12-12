# Plan 48 — Attribution ownership: flows travel to the companion

Kind: detailed implementation plan. Status: IMPLEMENTED (2026-12-12) —
slices 1–4 landed (`e329ef2` seams, `142fe35` init flows, `ea15190`
evaluator, `4a327a8` docs + live matrix), both suites green, tree clean.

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
established by host load order, absence means absence.** Static
safety holds on both sides —
the companion checks its implementations against core's interfaces
at its build; core checks its consumption at its build. Core never
names the companion — not statically, not dynamically (plan 42
rejected lazy import as coupling through the back door); it reads
only its own registries, which the host-loaded companion fills
first.

## 1. Non-goals

- No contract change: block schema, normalization, blame semantics,
  verdict policy, translator registry behavior all stay.
- No Plan 47 work: list-writing is built later, in its final home.
- No behavior change for companion-installed trees: same commands,
  same messages, same trial semantics, byte-identical gate verdicts.
  The only observable change is absence: no companion → no `df-init-*`
  commands, no attribution branch activity.
- Core-alone parity: everything that works without the companion
  today keeps working byte-identically (guardrails, lint, gate steps,
  verify/status/profile, pre-flight). The init commands going from
  refuse-with-guidance to absent is the single intended core-alone
  delta.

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

## 3. Slice 0 — load spike (gates everything below) — RESULT: PASS on OpenCode, open on DSH/Pi (2026-12-12)

Precedent: plan 42 required the same falsifiable spike for
translator co-loading. PASS was defined as: real `opencode` boot
with companion listed FIRST lists both plugins in its plugin log
AND core setup observes registered flows. Observed on OpenCode
v2.5.1, fixture `/tmp/opencode/spike48` (companion listed first),
`--standalone --archived` boot: plugin log shows the companion
entry plus all four scanners loading at 10:52:36.374–385, core
entry at .408 — order honored, zero load failures on fresh `dist/`
(`/tmp/spike48-run4.log`). Side-effect registration proven
separately in node: importing the companion entry registers all
four translators (`tsc`, `eslint-json`, `semgrep-json`, `sarif`);
core-alone import leaves the registry empty. An earlier
shared-service boot failed to load core from stale `dist/`
(pre-existing environmental staleness, cleared by rebuild; fresh
loads are clean). Two spike limits, recorded honestly: slash
commands are not agent-invokable, so command-invocation
verification in slice 4 is user-executed in the TUI (as before);
DSH/Pi host loading and ordering are undetermined from this repo
(no documented mechanism found) and stay live-verify items in
slices 2–4. If the spike fails on a host, that host keeps today's
behavior (commands registered, precheck refuses with guidance) —
same absence semantics, weaker invisibility — and the plan records
per host which one held. OpenCode is cleared to proceed; no later
slice starts on a failed host.

## 4. Slice 1 — contract seams in core (no moves yet)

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

## 5. Slice 2 — move flows + machinery + tests to the companion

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
the companion manifest. Companion entry splits: `src/register.ts`
holds all side-effect registrations (translators + moved flows —
host-free, no `@opencode/plugin` import), `src/index.ts` becomes
the thin OpenCode wrapper importing it, so DSH/Pi hosts can load
registrations without the OpenCode entry.
`parse{Tsc,Eslint,Semgrep}InitArgs` move with their flows;
`core/commands.ts` drops them (verify no other consumer via grep);
adapters use `flow.parseArgs`.

Companion-first load order + conditional registration (per
adapter): the host loads the companion before core, so side-effect
registration (translators + flows) lands in core's registries
before adapter setup runs. Each `df-init-*` host command registers
only when its flow is present in the registry afterward — a pure
core-side read, no companion naming anywhere in core (plan-42
compliant: no static import, no dynamic import, no back door).
This supersedes the old "companion after core" doc for registration
purposes (that order governed gate-time translator availability,
which holds under either order as long as both load before idle).
Host order is documented per host (plugin list, Cordis config,
extensions); where a host cannot control load order, it keeps
today's behavior (commands registered, precheck refuses with
guidance) — same absence semantics, weaker invisibility. Record
per host which one held. Side effect, intended: nothing in-repo
loads translators on DSH/Pi today, so companion-first host loading
first-brings them there — hand-written-block trees on those hosts
may change verdict (block-on-merits → attributed split);
live-verify, don't assume.

Help generation: `core/format-status.ts` (and the TUI help modal —
audit `tui.tsx`) builds the init-command list from registered flows
instead of the static list, so help matches capability on every tree.

Fail-before tests: companion-absent setup → commands absent (all
three hosts); companion-first setup → identical behavior to today
(existing adapter init tests, repointed at lookup); registration
module stays host-free (importing it pulls no `@opencode/plugin` —
enforced by a test importing it in isolation). Companion suite:
moved flow tests green; core suite: minus moved files, still green.

## 6. Slice 3 — move the analysis bulk behind the evaluator contract

Companion implements `AttributionEvaluator`: run producer through
the passed `run`, translate via the registry, blame through core's
runner and shared parse helpers (plan 42: the git blame runner
stays core — generic git, not scanner knowledge), compute the
own/foreign/unattributable split, return labels. Core harness keeps
guard + lookup + fold — verdict policy untouched; finding/notice
keys stay un-namespaced and notice assembly stays byte-identical
(Plan 47 adds entry namespacing later).

Parity requirement (the slice's proof): same fixture, same verdict
before and after. The moved suites passing unchanged plus adapter
gate tests repointed at the evaluator *are* the parity proof — any
verdict difference fails the gate. Core harness tests stub the
evaluator (mirroring the plan-42 translator-stub precedent:
test-registered, never the moved one). Fail-before tests: evaluator
absent mid-gate with a wired block → falls through to block on the
check's original merits, exactly as today's unregistered-format
path (`harness.ts:2357-2367`): not a throw, not silent green.
Evaluator throws mid-gate → fail-closed (gate blocks), same as a
crashing producer today.

## 7. Slice 4 — docs + live matrix — RESULT: PASS (2026-12-12, evidence below)

- Root README + install docs: attribution (wiring + blame) requires
  the companion; core-alone lists no init commands and runs no
  attribution branch. Command docs note conditional availability.
- Live verification on all three hosts: companion absent → commands
  absent from registration and help; companion present →
  `df-init-tsc` wires a single-project fixture end to end (trial →
  block → gate honors it) with verdicts identical to the pre-move
  baseline. Record version + date + evidence location per the
  evidence bar.

### Slice 4 result (2026-12-12)

Docs: six Markdown files (root `README.md`,
`docs/user/{commands,dsh,opencode,pi}.md`,
`packages/odf-attribution/README.md`) — companion-first install
order, conditional `df-init-*` availability, core-alone absence
semantics. `lint:md` clean (129 files, 0 issues).

Live matrix (odf-core 1.21.0, odf-attribution 0.2.0; opencode
v2.5.1, dsh 0.2.2-rc.5, pi 1.9.0; model `kimi-for-coding`;
receipt `docs/user/sessions/attribution-live-matrix.md`;
raw logs + drivers under `/tmp/odf-live/`):

- OpenCode absent: live `/df-init-tsc` fell through (unregistered),
  nothing written. Present: 7 core tools live; registration is the
  same single-sourced `getInitFlow` conditional proven by the DSH/Pi
  drivers below.
- Pi absent: live `DF-INIT: NONE`, no constitution. Present: live 7
  tools + `/df-help` with the producer entry; driver proves all
  three `df-init-*` register (the live agent table named only
  semgrep — agent summarization, not the registry).
- DSH absent: live `AVAILABLE: NONE, HELP: NONE`; driver on real
  built `dist` proves the exact boundary (10 base commands, no
  producer, help without producer lines). Present: driver proves
  `df-init-eslint,df-init-semgrep,df-init-tsc` register and help
  lists all three with the historical padding.
- End to end (`driver.mjs`: real `evaluateCompletion`, real tsc,
  real `git blame`, companion-first): foreign-only tree PASS with
  the foreign-findings notice blaming `66b0df0`; mixed tree BLOCK
  attributing only session `src/new.ts`, foreign `src/old.ts`
  shown for context.
- Honest limit (same as slice 0): slash commands are not
  agent-invokable — in-session command-invocation probes cannot
  observe registration, so the registration boundary is proven by
  the stub-host drivers on real `dist`, not by agent testimony.
  User-executed TUI invocation stays the final confirmation, as
  slice 0 recorded.

## 8. Verification (per slice, per `AGENTS.md`)

`npm run check`, `lint:md` (touched Markdown), `lint:dup`
(zero-tolerance on `src/` — a move is delete+add, not copy; flag any
dup hit as a real finding), `typecheck` (both packages, including
cross-package interface conformance), `test` (both suites), `build`
(both `dist/`s). One full gate run per finished slice batch, log
saved and reused for views. Each slice commits independently
revertible (slices 2–4 are delete+add moves; revert = move back,
suites prove it). Fresh review artifact per change batch
with the battery ledger; docs-only batches get `lint:md` only.

## 9. Sequencing

This lands before any Plan 47 implementation: list-writing front ends
get built once, in their final home, not moved twice. Plan 47's
detailed commission assumes 48 slices 0–3 landed (flows + evaluator
live in the companion; 47 extends them to lists). No shared
files with Plan 47 change meaning — Plan 47 stays a pure direction
plan until its own APPROVED detailed plan is commissioned.

## 10. Decided (were open, resolved 2026-12-12)

- Companion layout: `src/init/` directory (mirrors `scanners/`;
  machinery alongside its only consumers).
- No type re-exports from `odf-attribution` (no consumer; adapters
  use core's interfaces). Add only on a real consumer.
