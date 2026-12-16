# Architecture (overview)

The plugin is thin: harness-agnostic logic lives in
`packages/odf-core/src/core/`, per-project state in the registry, and
host I/O behind injectable seams. Adapters translate host lifecycle
events into shared verdicts; unit tests stub those seams rather than
shelling out to real tools. Scanner specifics live in the
`packages/odf-attribution` companion, which imports core ports only —
see [plan 42](../plans/42-two-package-split.md).

## Entry points

- `packages/odf-core/src/adapters/opencode/index.ts` — OpenCode
  `Plugin.define` registration, hook wiring, and custom tool/command
  registration over the core.
- `packages/odf-core/src/adapters/dsh/index.ts` — DSH `apply(ctx)`
  Cordis wiring over the same core: pre/post-execute guards and lint,
  instruction injection, pre-terminal completion, host commands,
  goals, and optional reviewer dispatch.
  `packages/odf-core/src/adapters/dsh/extract.ts` is the pure
  DSH-envelope extraction boundary.
- `packages/odf-core/src/adapters/pi/index.ts` — Pi default extension
  factory over the same core: `tool_call`/`tool_result` guards and
  lint, `before_agent_start` constitution sections,
  `agent_before_settle` completion, native tools and human commands,
  and optional reviewer subprocess dispatch.
  `packages/odf-core/src/adapters/pi/extract.ts` is the pure
  Pi-envelope extraction boundary.
- `packages/odf-attribution/src/index.ts` — hookless companion entry:
  importing it registers the `sarif` / `semgrep-json` / `eslint-json` /
  `tsc` translators with the core registry (side-effect imports), plus
  the plan-50 `*-sanitized` variants of the first two. List it
  before core (convention — since plan 53 load order is no longer
  load-bearing: commands resolve their flows at invoke time).
- `packages/odf-core/tui.tsx` — **OpenCode-only** TUI companion (Solid): `/df-status`, `/df-help`,
  `/df-profile`, `/df-verify`, and runtime modals. Resolved through
  the core `package.json` `exports` map; one OpenCode `plugins` entry loads
  server + TUI. DSH uses host commands returning text instead.
- `packages/odf-core/bin/df` — shared shell CLI (`init`, `profile`,
  `status`, `version`, companion-backed `init-semgrep` / `init-tsc` /
  `init-eslint` / `init-manual`) plus the DSH-specific `install-dsh`
  profile installer. Scaffolding lives in `packages/odf-core/src/core/installer.ts` +
  `packages/odf-core/templates/`; `df init --wizard` also prints the
  wizard brief.

## Modules

| Module under `packages/odf-core/src/core/` | Owns |
| ------------------------ | ---- |
| `config.ts` | Config loading, precedence, profile defaults, Zod validation |
| `rules.ts` | Constitution assembly (bundled + local + style guide) |
| `protect.ts` | Protected-path and dangerous-command verdicts |
| `lint.ts` | Per-edit lint/format orchestration + concurrency limiter |
| `edit-drain.ts` | Per-generation/file trailing lint drain with newest-live owner selection |
| `gate.ts` | Completion gate steps (typecheck / tests / lint / acceptance) |
| `gate-output.ts` | Bounded failed-step output tails: one run directory per failing evaluation, agent-facing path, best-effort (never a verdict input) |
| `harness.ts` | Pre/post-flight verdicts, changed-file union, pass cache, cancellation-safe policy commits |
| `run-hooks.ts` | Shared per-edit and completion flows driven by each adapter |
| `runtime-status.ts` | Ordered best-effort runtime snapshots with claim-aware stale-write protection and cleanup |
| `goal.ts` | `df-goal` pure policy (thin adapter over the host goal system) |
| `commands.ts` | Shared command logic (`verifyGate`, `changeProfile`) |
| `installer.ts` | Template scaffolding, detection config writer, trial-run, wizard brief |
| `registry.ts` | Per-project adapter state registry |
| `host.ts` | `RunCommand` abstraction (stubbed in tests, real spawn in prod) |
| `block-store.ts` | Storage-backed gate block counts and no-progress snapshots |
| `attribution-selection.ts` | Attribution scope algebra + innermost-wins entry selection (pure) |
| `attribution.ts` | Finding split/blame, evaluator + init-flow registries core ports |

## Shared lifecycle and adapter wiring

All three adapters drive the same ordered responsibilities:

1. Inject the constitution and session duties at the host's model-request or
   pre-step boundary.
2. Evaluate pre-flight and guardrail verdicts before tool execution.
3. Track landed edits and run the configured format/lint flow.
4. Evaluate the same final-tree completion verdict at the host's stopping or
   idle boundary, then use that host's bounded continuation mechanism.
5. Expose the shared command and verified-goal policy through host-native
   registration and rendering.

The adapters translate events and apply verdicts; they do not maintain separate
config, guard, lint, review, or gate implementations. Current host mechanics are
documented in the [OpenCode contracts](../user/opencode.md#contracts),
[DSH contracts](../user/dsh.md#contracts), and
[Pi contracts](../user/pi.md#contracts).

## Canonical references

This page is an orientation map, not a spec. Authority lives in:

- [`../plans/02-architecture.md`](../plans/02-architecture.md) — package
  type, entry point, modules, host abstraction, build output.
- [`../plans/04-hook-mapping.md`](../plans/04-hook-mapping.md) — OpenCode
  primitive mapping, per-hook behavior, and anti-patterns.
- [`../plans/12-idle-hook-cutover.md`](../plans/12-idle-hook-cutover.md) —
  OpenCode idle-hook cutover and the event-net fallback.
- [`../plans/25-dsh-adapter.md`](../plans/25-dsh-adapter.md) — DSH adapter
  design and extraction of the harness-agnostic shared core.
- [`../plans/29-pi-adapter.md`](../plans/29-pi-adapter.md) — Pi adapter
  design and implementation contract, live-proven on Pi 1.7.0; the
  user manual is [`user/pi.md`](../user/pi.md).
- [`../plans/30-pi-goal-integration.md`](../plans/30-pi-goal-integration.md) —
  Pi goal-provider integration (checks-only `/df-goal` via the optional
  provider), including capability-aware command registration and internal
  delegation guidance; implemented and live-proven.

## Deferred and declined options

- **Additional host adapters.** The Pi adapter is implemented and
  live-proven ([`plan 29`](../plans/29-pi-adapter.md),
  [`user/pi.md`](../user/pi.md)). Any other in-process
  expansion still needs maintainer adoption or a concrete supported-user request.
  Command-hook hosts route to `anticomputer/dev-framework`; valuable ODF features
  should be ported there rather than duplicated in a second ODF engine. The dated
  [host-expansion survey](../plans/28-host-expansion-survey.md) records the
  verified surfaces for Pi, Gemini CLI, Kimi Code, Antigravity, Goose, Copilot
  CLI, Claude Code, Codex CLI, and Cursor, plus the durable-state cost of
  command-hook hosts.

- **Per-reviewer model pinning (`agentOptions` / `model:`).** Deferred
  until someone asks for it — e.g. an advanced option for users who want
  the gate to always run on model X. Until then the default stands:
  reviewer children inherit the parent session's model on both hosts
  (DSH `agentOptions` left unset — feasible when requested: the `spawn`
  provider honors `agentOptions`, unlike the ACP/out-of-process providers;
  shipped OpenCode agents carry no `model:` field). Notes for the day it's requested: pinning cheap models
  on reviewers saves cents per task but risks silent-PASS laundering (a
  weak PASS is indistinguishable from a real one downstream), so it must
  ship as explicit opt-in with a loud default-inherit rule, never a quiet
  default. And the safety case is hard to build at reasonable cost —
  scoring reviewer quality needs seeded-defect cases plus human rubric and
  spot-check labor, and any model-as-judge layer reintroduces the
  subjectivity the measurement is supposed to resolve.

- **Plugin-level depth cap (no-grandchildren rule).** Declined. The idea
  originated OpenCode-side, where depth is an experimental global
  (`experimental.subagent_depth`), not a per-dispatch knob — so a plugin
  rule would be home-rolled enforcement duplicating host machinery. On
  DSH the same objection holds in mirror: the `spawn` provider already
  enforces its own recursion caps (budgets, not prohibitions). No action
  unless a host drops its own machinery.
