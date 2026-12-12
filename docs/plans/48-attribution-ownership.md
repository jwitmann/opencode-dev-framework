# Plan 48 — Attribution ownership: flows travel to the companion

Kind: detailed implementation plan. Status: PROPOSAL (2026-12-12).

Standalone architectural fix, not Plan 47 related. Problem: core
registers `df-init-*` commands and carries per-producer init flows for
capabilities it cannot run alone (all translators live in
`odf-attribution`), so companion-less installs show commands that can
only refuse. End state: the companion owns everything about findings
(translators already, plus flows and shared init machinery); core owns
the contract, the registries, dormant enforcement, and the blame duty.
Commands exist iff their flow is registered iff the companion is
installed — the list never overstates capability.

## 1. Non-goals

- No contract change: block schema, normalization, blame/split,
  verdict semantics, translator registry behavior all stay.
- No Plan 47 work: list-writing is built later, in its final home.
- No behavior change for companion-installed trees: same commands,
  same messages, same trial semantics. The only observable change is
  absence: no companion → no `df-init-*` commands.

## 2. Slice 1 — flow registry seam in core (no moves yet)

New registry beside the translator one in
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

Semantics match the translator registry exactly: last registration
wins, lookup returns undefined when absent, never throws.
`AttributionInitCommandDeps` and outcome types stay in core
(contract types travel by import; the companion already depends on
core one-way).

Adapter rewire (×3 hosts, same pattern each): replace static/dynamic
imports of `runTscInitCommand` / `runEslintInitCommand` /
`runSemgrepInitCommand` and `parse{Tsc,Eslint,Semgrep}InitArgs` with a
registry lookup at command-run time. All host-specific wrapping stays
byte-identical: toasts, delivery, `checkAlive`, reload, session
scoping, refusal text. Only the flow source changes (import →
lookup). Core flows self-register on import during this slice, so
behavior is unchanged and the existing suites prove it.

Fail-before tests (core): lookup of an unregistered label returns
undefined; last registration wins; adapter dispatch with an absent
flow degrades exactly as today (precondition refusal path, not a
throw). Moved-by-reference: no new semantics, only the seam.

## 3. Slice 2 — move flows + machinery + tests to the companion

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
time, `await import("opencode-dev-framework-attribution").catch(() =>
null)` — dynamic probe, no hard dependency, no plugin-load-order
dependence (core actively probes rather than passively hoping).
Register each `df-init-*` host command only when its flow is present
in the registry afterward. Probe-miss registers nothing and throws
nothing. Module cache makes the probe a no-op when the host already
loaded the companion.

Help generation: `core/format-status.ts` (and the TUI help modal —
audit `tui.tsx`) builds the init-command list from registered flows
instead of the static list, so help matches capability on every tree.

Fail-before tests: probe-miss → commands absent (all three hosts,
stubbed probe); probe-hit → identical behavior to today (existing
adapter init tests, repointed at lookup). Companion suite: moved
flow tests green; core suite: minus moved files, still green.

## 4. Slice 3 — docs + live matrix

- Root README + install docs: attribution (wiring + blame) requires
  the companion; core-alone lists no init commands. Command docs
  (`docs/user/commands.md` — audit exact file at build time) note
  conditional availability.
- Live verification on all three hosts: companion absent → commands
  absent from registration and help; companion present → `df-init-tsc`
  wires a single-project fixture end to end (trial → block → gate
  honors it). Record version + date + evidence location per the
  evidence bar.

## 5. Verification (per slice, per `AGENTS.md`)

`npm run check`, `lint:md` (touched Markdown), `lint:dup`
(zero-tolerance on `src/` — a move is delete+add, not copy; flag any
dup hit as a real finding), `typecheck`, `test` (both suites),
`build` (both `dist/`s). One full gate run per finished slice batch,
log saved and reused for views. Fresh review artifact per change
batch with the battery ledger; docs-only batches get `lint:md` only.

## 6. Sequencing

This lands before any Plan 47 implementation: list-writing front ends
get built once, in their final home, not moved twice. No shared
files with Plan 47 change meaning — Plan 47 stays a pure direction
plan until its own APPROVED detailed plan is commissioned.

## 7. Open decisions (genuine, not hidden work)

- Exact `src/init/` layout in the companion (flat four files vs.
  machinery separated) — author's call at build time, note it in the
  commit.
- Whether `odf-attribution` re-exports flow types for host authors —
  default no; add only on a real consumer.
