# DSH adapter

> Status: implemented (151 adapter tests, full suite green);
> enforcement live-proven on stock `headless` (guard-deny, lint
> `block`, pre-terminal completion block) and on `dsh-tui` (warn→ask, human
> `df-goal`, review-block dispatch). Instruction pillar
> (hidden `systemPrompt` constitution section, pre-step prepend
> only as fallback), all nine `df-*`
> commands (host-native, text-returning), and the `dev_framework_*`
> agent tools are wired and live-proven; review
> children dispatch with the read-only `odf-reviewer` preset where
> the registry exists (TUI-proven), preset-less with prompt-level
> restriction + guards elsewhere. Children may neither touch
> `review.md` nor invoke gate tools (deny + redirect, both
> unit-pinned).

## Agent tools

The agent-facing `dev_framework_*` tools and their shared behavior are listed in
the [command reference](commands.md#agent-tools). On DSH their definitions are
plain objects in the host's compiled tool shape — no host-internal import and no
new dependency.

Same core (`packages/odf-core/src/core/`), different wiring: the DSH adapter registers the shared
ODF gates on a DeepSeek Harness Cordis context. Project configuration is the
same `.dev-framework.yml` (legacy `.opencode-dev-framework.yml` still read) in
the project directory. See the shared [configuration](configuration.md) and
[enforcement contract](enforcement.md).

## Mount

`apply(ctx)` is the plugin entry (`opencode-dev-framework/dsh`).
One command wires the base install — the package
declares a `dsh.bundle` layer, so no hand-written patch is needed:

```bash
dsh plugin --profile <name> add opencode-dev-framework
```

For the preset seam, layer the
installer on top:

```bash
df install-dsh --profile <name>   # auto-detects the preset registry
```

With the [attribution companion](../../packages/odf-attribution/README.md#install),
add it **before** core (convention — since plan 53 load order is no
longer load-bearing: the `df-init-*` commands register
unconditionally and resolve their flows at invoke time); core-alone
profiles run no attribution branch (companion formats fail closed).

The installer writes a managed `odf-gates` block into the profile's
`cordis.patch.yml`, auto-detects the agent-preset registry, and leaves
everything outside its markers untouched (rerun any time; `--force`
replaces a hand-maintained entry). On `dsh-tui` profiles with the preset seam,
the managed block also emits `preset-patch` rows for presets `standard`, `ptc`,
and `cordis` so `subagent` accepts `agent_preset: "odf-reviewer"` (existing user
allowlist entries and `tool-subagent` settings are merged, and omitting
`agent_preset` still inherits the parent preset). Pass
`--no-reviewer-allowlist` to opt out. From source (local development), run
`df install-dsh` with `--dist` pointing at your checkout's built DSH entry:
`df install-dsh --profile <name> --dist /path/to/opencode-dev-framework/packages/odf-core/dist/adapters/dsh/index.js`.
Or mount by hand with a `--patch` overlay naming the built file:

```yaml
- insert:
    - id: odf-gates
      name: /path/to/opencode-dev-framework/packages/odf-core/dist/adapters/dsh/index.js
- id: odf-gates
  inject:
    - tools
    - goals
    # Ask the human instead of logging: guard `warn` verdicts arrive as
    # `ask` decisions only when this seam is injected. Without it the
    # adapter allows with a warn log (agent-run headless keeps working).
    - approval
    # Reviewer dispatch: the adapter spawns specialist children through
    # this seam on review-blocks and awaits their findings before steering.
    # Without it, review stays inline.
    - subagents
    # Read-only reviewer preset: ONLY on profiles whose composition
    # provides the agentPresets registry (dsh-tui does; stock headless
    # does not). Without it the adapter spawns preset-less (prompt
    # restriction + per-exec guards).
    # - agentPresets
```

```bash
dsh --profile headless --patch ./odf-livefire.patch.yml "your task"
```

**Inject rule: name only services the profile provides.** A patch
`inject:` entry is a hard activation gate — listing a missing service
pends the *entire* plugin (`entry did not activate … pending (waiting
for service: …)`) with only a stderr warning, silencing every hook.
Verify against `dsh --profile <name> --dump-config` before adding a
seam; the adapter itself degrades gracefully, but only for seams that
resolve.

The adapter resolves the project directory from `ODF_WORKDIR`, else the
process working directory — run `dsh` from the project (or export
`ODF_WORKDIR`). A missing or broken config error-logs and registers
nothing; it never throws at mount.

## Upgrade and removal

Follow the shared [lifecycle checklist](lifecycle.md) for project template
updates and post-upgrade verification.

Upgrade the package in each DSH profile, then re-detect that profile's optional
services:

```bash
dsh plugin --profile <name> add opencode-dev-framework@latest
df install-dsh --profile <name>
```

Start a new DSH process afterward. The installer is idempotent and preserves all
user content outside its managed markers.

To remove the package from a profile:

```bash
dsh plugin --profile <name> remove opencode-dev-framework
```

In that profile's `cordis.patch.yml` (normally
`~/.dsh/profiles/<name>/cordis.patch.yml`, or under `$DSH_HOME`), also remove
the block between `# BEGIN odf-gates` and `# END odf-gates` if present. Preserve
everything outside those markers. Remove a hand-maintained `odf-gates` entry
explicitly rather than replacing the whole patch file. Start a new DSH process
afterward.

Project configuration and scaffolding are preserved; see
[Remove the plugin](lifecycle.md#remove-the-plugin) before deleting project
files.

## Contracts

| Mechanism | DSH hook | Strength |
| --------- | -------- | -------- |
| Protected paths + dangerous commands | `tools/pre-execute` deny (+ structured `info`) | **Hard block** before the tool runs. Shell redirect targets are guard-checked too. Live: `.env` write → `write on protected path ".env" is blocked (matched ".env*")` + `{"name":"opencode-dev-framework","code":"guard-deny"}`; file absent afterwards. |
| Pre-flight gate | `tools/pre-execute` deny, before guardrails | **Hard block**; advisory warns and continues; the artifact path stays writable (relative or absolute spelling). As a backstop, the completion gate blocks finishing with changed files until the artifact exists. |
| Per-edit lint + format | `tools/post-execute` | Findings **fail the tool call** (`block` with the linter output as model-facing feedback) so the agent fixes its edit in the same turn instead of only learning about a landed edit later. Live: marker edit → `[odf post-execute] your edit introduced lint findings; fix them and retry` + `lint failed for greet.js (exit 1)` + `{"code":"lint-block"}`; the agent retried clean in the same turn. Timeouts, exit-127, and silent nonzero exits stay accept + error-log with the file tracked (infra the model cannot fix). Feedback is capped (4000 chars/body, 5 files + named tail). Routine pass/format reports (clean passes, advisory lint lines, infra accepts) append inline to that edit's own tool result `content` (`[odf post-execute]` after the tool's output) and emit **no** `additionalContexts` user messages — so a batch of edits never dumps a burst of `source.kind: user` `[odf post-execute]` prompt bubbles/user turns after the step. Downstream accept `content` replacements are preserved and appended to, downstream `value`/`block` decisions pass through untouched, and downstream `additionalContexts` are left alone. Note: `edit`/`write` diff cards render diff hunks rather than raw `content` text on success, so pass lines are model-facing inline (and visible in Web Inspect/trajectory `content` or session logs) rather than green chat bubbles; lint blocks still render red tool cards. Contract-checked against DSH `0.4.0-rc.2` (`@deepseek-ai/dsh-tools` `postExecute` / `BatchSettlement.commit` and `dsh-session` `deriveEventMessage`) and unit-verified 2027-01-01 in `packages/odf-core/tests/dsh-adapter.test.ts`. Live on `dsh-tui` profile / DSH `0.4.0-rc.2` (2027-01-01, model `kimi-coding/k3.2-flash` `reasoningEffort: low`): two parallel `write` calls (`a.ts`, `b.ts`) in root session `955cfd06-5fbe-40f2-be7c-c75a9bf1cc7e` (`~/.dsh/sessions/--tmp-odf-postexec-ws-1798797975--/955cfd06-5fbe-40f2-be7c-c75a9bf1cc7e/session.v4.jsonl.zstd`, receipt `.dev-framework/live-tui-probe/probe-postexec-inline-report.json`) each carried their own file's `format passed` + `lint passed` appended inside `tool/result` `message.content` (seqs 21, 23, `isError: false`), with **0** `[odf post-execute]` `user/message` events (only the initial prompt and host `runtime-context`/`skill-catalog`/`time-context` reminders at seqs 10–13) and `turn/end` `completed`. |
| Completion gate | `agent/turn-stopping` + `steer` | **Blocking, pre-terminal**: in standard/strict, a red verdict enqueues the failure as next-step work. The host awaits listeners and cannot end the turn while that queue is non-empty, so this is the behavioral equivalent of a stop-hook `decision: block`, not optional advice. Pass allows stopping; advisory reports without blocking. The blocking steer is a framework-owned context notice (`source.kind: opencode-dev-framework`, `form: notice`): DSH Chat shows a collapsed context row, `dsh-tui` hides it from chat (still visible in `/trace`), and the model receives the same text. Live: after a one-edit task said "Done", the missing review blocked completion and turn 1 continued — the agent ran a style/test/correctness review loop, wrote the review artifact, and only then did the turn end (15 steps, one turn, no new turn). The blocking message is dropped when the turn already aborted. Budget exhaustion stands down loudly. |
| Warn tier | allow + warn log on every hook | **Ceiling, verified**: nothing provides the `approval` service on headless, so `ask` would unconditionally deny — advisory never blocks by construction. **TUI half live-proven 2026-11-17** (`dsh-tui`, model `muse-spark-1.3-contributor`, `proj-ask` with `protect_mode: warn`): `.env` edit surfaced a human approval prompt, approved once, edit landed. |
| Kill switch | profile `off` skips everything; `protect_off` stands down guardrails only | Pre-flight, lint, and the gate still fire under `protect_off`. |
| Specialist dispatch | `subagents.startActivation` (`delivery: "caller"`) awaited inside `turn-stopping`, findings folded into the same review-block steer | On review-blocks (review missing/stale; commands green or deferred-unknown, standard/strict, non-docs scope) the adapter spawns `pattern-guardian`, `style-enforcer`, and `code-reviewer` concurrently (`odf-pattern-guardian-N`, `odf-style-enforcer-N`, `odf-code-reviewer-N` names) via the `spawn` provider as read-only `odf-reviewer` preset children with **caller delivery** (no parent-inbox completion notices), awaits their receipts' `result` promises up to a shared 10-minute batch budget inside `turn-stopping`, and steers once with the gate summary plus each reviewer's output. Findings are on the first review-block steer, so the lead writes `review.md` from evidence in hand. Reuse key pins only a clean 3/3 completed round on a stable non-`turn-` session identity; identical repeat blocks on unchanged scope bytes do not respawn, changed scope bytes do, and timeouts / non-`completed` `stopReason` / missing `result` handle / silent completion are steered as explicit inline-review duties (never clean passes, never pinned). Turn abort during the wait disposes children and injects no steer. Gate-blocks (red tree) dispatch nothing. Clean folded lines carry `- [kind] (session <childId>)` when the receipt exposes `childId`, and unreadable brief files fall back to per-kind `SPECIALIST_FALLBACK_BRIEFS[kind]` (never one shared role). Unit-verified 2026-12-28 in `packages/odf-core/tests/dsh-adapter.test.ts` (Vitest on Node) and **live-verified on `dsh-tui` profile under DSH `0.4.0-rc.1` (2026-12-28, model `kimi-coding/k3.2-flash` reasoningEffort `low`)**: root session `56f59609-ff45-4716-a4c2-ad1746e1abf2` (`~/.dsh/sessions/--tmp-odf-live-fold-1798440622--/`) spawned three `odf-reviewer` children, received one block 1 steer ~55 ms after the last child's `turn/end` containing three distinct role bodies and `(session ...)` tags with zero `subagent-settled` parent notices, then wrote a `review.md` naming real child UUIDs and finished with `turn/end` `completed` (`block_count: 1`). (Earlier `delivery: "parent"` + notice fold live run: 2026-11-17.) |

The [adapter comparison](enforcement.md#harness-differences) lives alongside
the common profile, budget, review, and weakening semantics in
[Enforcement](enforcement.md).

## Instruction and commands

Command semantics are shared in the [command reference](commands.md). The
following covers DSH registration, host services, and rendering only.

- **Constitution**: a hidden `systemPrompt` section carries the constitution, the
  duty roster, and any startup drift mention once per session, so the
  agent works under the contract from its first step without transcript
  noise (mirror of the OpenCode system-prompt injection; refreshes when
  the config changes). Where the host withholds the `systemPrompt`
  seam, a pre-step prepend keeps the same contract visible but
  functional. Advisory-warn on load failure — the gates still enforce.
- **`df-goal <objective>`**: checks native `/goal` and the profile,
  wraps the objective with the verification contract exactly once,
  and creates the host goal — the DSH-native shape of `/df-goal`.
  Live-proven 2026-11-17 (`dsh-tui`, human-typed objective): agent did
  the work, wrote a fresh review, `dev_framework_verify` returned
  `DEV_FRAMEWORK_VERDICT: PASS`, and only then completed the goal.
- **`df-verify`**: runs the full completion gate on demand and
  reports PASS/FAIL (never retries, never blocks stopping; a failure names
  its captured output the same way a gate block does).
- **`df-profile <off|advisory|standard|strict>`**: switches profile;
  invalid names are rejected.
- **`df-init` / `df-update` / `df-init-semgrep` / `df-init-tsc` / `df-init-eslint` / `df-init-manual`**: deterministic scaffold/apply/wire in
  code, the update report handed to the agent via `followup`. DSH-native:
  the scaffold also mirrors the shipped skills into `.dsh/skills/`,
  the host's scanned project root. Safe to re-run; overwritten files
  land in `.dev-framework/backup/` first. `df-init-semgrep --refresh`
  re-syncs a wired block (see [commands](commands.md)).
- **`df-status`**: live gate status (profile, config, level) plus host
  seam availability (tools/goals/approval/subagents/presets/sessionQuery)
  and who runs the formatter — a degraded mount reads as degraded,
  never as silently whole. It also reports continuity for the invoking
  session: `clean`, `resumed after interruption`, or `unknown` (see
  `docs/plans/27-dsh-continuity.md`). After a restart, prior gate
  state is unknown by rule — the gate
  re-verifies from scratch and a cached pass never survives the
  process.
- **Warn asks the human (TUI)**: a guard `warn` arrives as an `ask`
  decision when the approval seam is injected, so it prompts instead
  of scrolling by in the log. Child sessions never ask (they report
  back; the parent decides). Without the seam, warn allows with a
  warn log. Live-proven 2026-11-17 (`dsh-tui`, `proj-ask`,
  `protect_mode: warn`): `.env` edit prompted, approved once, landed.
- **Child sessions**: the turn-stopping gate skips subagents (they owe
  no review duty — the parent answers for the shared tree), children
  cannot write `review.md` (`child-artifact-deny`; advisory warns),
  and children cannot invoke any `dev_framework_*` tool (deny +
  redirect; unit-pinned). Parentage is read synchronously from the
  host session header (`origin`/`parentSession`), no lookup needed.
  Live: the subagent attempted the review write, received the denial
  text, and reported back while the parent wrote the artifact.
- **Reviewer briefs**: each dispatched child is prompted with the
  project brief first from `.dev-framework/agents/<kind>.md`, then
  from `.opencode/agents/<kind>.md` (the single edited source shared
  with OpenCode), then an embedded fallback — so DSH-only projects
  never need OpenCode's home directory.

## Troubleshooting

For changed files, scratch files, review artifacts, profiles, and logs, use the
shared [troubleshooting guide](troubleshooting.md).

### `odf-gates` pending (`waiting for service`) after a host upgrade

The `odf-gates` entry must only inject services the profile provides — injecting
a missing service pends the entire plugin at boot (one stderr line, then
silence). `df install-dsh` handles this per profile.

The CLI and the TUI bundle ship separately and the TUI can lag by one rc: on
`dsh 0.2.2-rc.4`, bundle `dsh-tui@0.20.1` declares requirements only up to rc.3,
so the host skips it as incompatible. Every service that bundle provided
(`agentPresets` among them) vanishes — and since `df install-dsh` wrote
`agentPresets` into your profile's inject block back when the registry existed,
the missing service now pends the whole entry (`1 entry did not activate`).
Gates are down, not degraded: a pended entry never runs `apply()`.

Pick one:

1. Full fidelity (recommended while the lag lasts): downgrade the CLI to the rc
   the TUI bundle supports:

   ```bash
   npm i -g @deepseek-ai/dsh@0.2.2-rc.3
   ```

2. Degraded on the new CLI: rerun the installer so it re-detects seams and drops
   the missing one:

   ```bash
   df install-dsh --profile <name>
   ```

   Gates load without the read-only reviewer preset (prompt-restricted reviewers
   instead) until the TUI bundle catches up; rerun again after it does.

Do not take the `allow-version` exemption the error suggests — upstream warns it
may crash or lose data, and a degraded-but-honest gate beats a forced
composition. Expect this whenever the TUI bundle's requirements exclude your
CLI: the symptom is the same line (`pending (waiting for service: …)`), and the
fix is downgrade-or-redetect.

### General adapter checks

- Gates silent: check the host log for `[odf]` lines — a config load
  failure disables everything by design. Run with a valid
  `.dev-framework.yml` in the project directory.
- Lint `block`s every edit with the same message: the linter itself is
  broken (missing binary, bad config) — but a healthy linter prints
  findings and exits nonzero, while infra stays accept. Check the
  `[odf post-execute]` error log, not the model feedback.
- Turn ends despite a failing gate: `profile: off` skips the gate,
  `advisory` reports without blocking, and budget exhaustion
  (`gate.max_blocks`) stands down loudly — all by design. The `df-status`
  command shows the live state.
