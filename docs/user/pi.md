# Pi adapter

> Status: implemented (115 adapter tests, full suite green);
> enforcement live-proven on Pi 1.7.0 (guard-deny, pre-flight
> artifact release, post-edit lint feedback, settlement continuation,
> budget stand-down, advisory/off, specialist subprocess dispatch).
> Inline specialist review is the fallback when dispatch is
> unavailable. `/df-goal` registers only when a compatible third-party
> goal provider is loaded (verified with `@timmyjl12/pi-goal`); see
> [verified goals](verified-goals.md#pi-status) and
> [Plan 30](../plans/30-pi-goal-integration.md).

## Agent tools

The agent-facing `dev_framework_*` tools and their shared behavior are listed in
the [command reference](commands.md#agent-tools). On Pi they are native
tools with plain JSON Schema input — no TypeBox, no bundled host copy.

Same core (`packages/odf-core/src/core/`), different wiring: the Pi adapter registers the shared
ODF gates on a Pi extension context. Project configuration is the
same `.dev-framework.yml` (legacy `.opencode-dev-framework.yml` still read) in
the project directory. See the shared [configuration](configuration.md) and
[enforcement contract](enforcement.md).

## Mount

`packages/odf-core/src/adapters/pi/index.ts` is the default extension factory; the package
declares it via the `pi.extensions` manifest entry, so no hand-written
wiring is needed:

```bash
pi install opencode-dev-framework
```

With the [attribution companion](../../packages/odf-attribution/README.md#install),
install it **before** core (convention — since plan 53 load order is
no longer load-bearing: the `df-init-*` commands register
unconditionally and resolve their flows at invoke time); core-alone
homes run no attribution branch (companion formats fail closed). Then run `pi` from the project directory (the adapter resolves the
project from `ctx.cwd`). A missing or broken config error-logs and mounts
no enforcement; it never throws at mount. `profile: off` leaves
enforcement inert (handlers abstain; commands and tools stay
registered) — switching from `off` to an enforcing profile
takes effect through the shared config-reload path (`/reload` or a new
session).

The package also declares the existing `.opencode/skills` directory as
its skills mirror (no second copy); per-resource enablement follows
Pi's package mechanism (`pi config`). The skills mirror is declared
but its Pi-side surfacing is not separately live-proven — only the extension loading
itself is live-proven.

From source (local development): `npm run build`, then
`pi install /path/to/opencode-dev-framework` into a disposable Pi
home (`PI_CODING_AGENT_DIR`) to keep the test install away from real
settings. Every new `pi` process picks up the current `dist` build —
there is no in-process hot reload to manage.

## Upgrade and removal

Follow the shared [lifecycle checklist](lifecycle.md) for project template
updates and post-upgrade verification.

```bash
pi update --extensions   # pulls a newer installed copy
pi remove opencode-dev-framework
```

Start a new Pi process afterward. Project configuration and scaffolding
are preserved; see
[Remove the plugin](lifecycle.md#remove-the-plugin) before deleting project
files.

## Contracts

| Mechanism | Pi hook | Strength |
| --------- | ------- | -------- |
| Protected paths + dangerous commands | `tool_call` deny | **Hard block** before the tool runs (`{ block: true, reason }`; never `terminate`, so a denied edit does not kill the run). Shell redirect targets are guard-checked too. Live: `.env` append denied via both `bash` and `edit` (`edit on protected path "/tmp/.../.env" is blocked (matched ".env")`); file unchanged. |
| Pre-flight gate | `tool_call` deny, before guardrails | **Hard block** on `edit`/`write`/`patch` until the `.dev-framework/preflight.md` artifact exists; advisory warns and continues; the artifact path stays writable (relative or absolute spelling). Live: artifact written, then the queued edit landed. Settle-time backstop: the completion gate blocks finishing with changed files until the artifact exists, however the edits were made (edit tools, shell redirects, scripts). |
| Per-edit lint + format | `tool_result` patch | Findings are appended to the result as model-facing `[odf post-edit]` feedback (`isError: true` in standard/strict, report-only in advisory); the edit itself has landed. Original `content`, `details`, `structuredContent`, and `usage` are preserved. Live: a staged `NOLINT` marker failed the edit's lint (`exit 1`, finding text returned), the agent removed the marker, relint passed. Timeouts, exit-127, and silent nonzero exits stay accept + error-log with the file tracked (infra the model cannot fix). Overlapping same-file results drain to the final bytes; if the newest session aborts, the newest still-live session supplies the trailing cycle. |
| Completion gate | `agent_before_settle` + one `custom_message` entry, `continue: true` | **Bounded continuation**: a red verdict appends one `odf-completion-gate` entry (`display: false`) and requests exactly one more provider request; PASS or stand-down adds nothing. Other extensions' entries and continuation proposals are preserved. Never gates on `agent_end`; aborted runs skip the boundary. Live: missing-review block continued the turn — three specialist children ran, findings folded, agent wrote the review, PASS. Budget: `max_blocks: 1` with an always-red check stood down loudly after one block; the agent correctly refused to weaken the gate to pass it. |
| Warn tier | allow + warn log on every hook | Advisory never blocks by construction. Live: `.env` append allowed under `profile: advisory`, gate reported problems without blocking. Warn log lines state the write was allowed with a warning; only deny lines say "blocked". |
| Kill switch | profile `off` skips everything; `protect_off` stands down guardrails only | Live: under `off`, handlers abstained (startup/shutdown logs only; commands/tools stay registered). Pre-flight, lint, and the gate still fire under `protect_off`. |
| Specialist dispatch | reviewer subprocesses at review-blocks | On review-blocks (review missing/stale; commands green or deferred-unknown) the adapter spawns one isolated `pi --mode json` child per kind (`pattern-guardian`, `style-enforcer`, `code-reviewer`) with `--no-session` (in-memory session, never persisted to disk — no session dir, `.jsonl` transcript, or scratch dir to leak on timeout/kill), `--session-id` prefixed `odf-reviewer-…` (carries child role identity across the process boundary so children never run gate tools, without a marker file), `--tools` restricted to `read,grep,find,ls`, an explicit model, and a timeout watchdog; their closing text folds into the continuation exactly once per gate signature. Deferred blocks carry the unknown-command-status caveat into the continuation. Gate-blocks (red tree) dispatch nothing. Live on Pi 1.7.0 (prior `--session-dir` scratch-dir build): all three ran, cleanup removed their scratch dirs, one `[should-fix]` (leftover probe comments) resolved by rebuttal with evidence, gate PASS. `--no-session` verified 2026-12-23 against local `pi-harness` (`@earendil-works/pi-coding-agent` 1.11.0, commit `d9f5a45b3`: `packages/coding-agent/src/cli/args.ts`, `packages/coding-agent/src/main.ts` `SessionManager.inMemory` with `id: parsed.sessionId`, and `packages/coding-agent/src/core/session-manager.ts` `sessionDir = ""` when `persist` is false) and unit tests (`pi-adapter.test.ts` asserts `--no-session` and zero `odf-pi-child-*` dirs across success/nonzero/unparseable/killed/spawn-throw); a live Pi matrix run on the `--no-session` build is still owed. No model, spawn failure, timeout, or nonzero exit degrades to inline review, loudly. Aborted rounds do not consume the content-aware reuse key; a later live block dispatches fresh reviewers. |
| Unchanged tree / abort | settle skip | No changed files → gate skips without running checks. Aborted runs never reach the boundary. Live-proven both. |

The [adapter comparison](enforcement.md#harness-differences) lives alongside
the common profile, budget, review, and weakening semantics in
[Enforcement](enforcement.md).

## Instruction and commands

Command semantics are shared in the [command reference](commands.md). The
following covers Pi registration and rendering only.

- **Constitution**: `before_agent_start` sets the constitution, duty
  roster, and startup drift mention as structured
  `systemPromptOptions.sections` under stable ODF keys — the agent works
  under the contract from its first step. Sections are only rewritten when
  content changes (no duplicate injection, no prompt-cache churn). Live: the
  agent cited the framework rules as its governing contract unprompted.
- **`/df-verify`**: runs the full completion gate on demand;
  `DEV_FRAMEWORK_VERDICT: PASS/FAIL`, never blocks or continues.
- **`/df-profile <off|advisory|standard|strict>`**: switches profile;
  invalid names are rejected; the change applies via the shared reload path.
- **`/df-status`, `/df-runtime`, `/df-help`**: full text reports without
  feeding a model turn (print/RPC-safe; UI notifications only when a UI
  exists). Live: `/df-status` and `/df-verify` rendered headless via
  `pi -p` with no model reply.
- **`/df-ignore`**: session and stored ignore management with readable
  invalid-input results.
- **`/df-init` / `/df-update` / `/df-init-semgrep` / `/df-init-tsc` / `/df-init-eslint` / `/df-init-manual`**: deterministic scaffold/apply/wire in
  code. An agent-tool call during a running turn returns the report as
  the tool result (never recursively starts another run); a human
  command delivers the report via the spike-proven `nextTurn` path only
  when needed — a clean rerun stays silent. `/df-init-semgrep --refresh`
  re-syncs a wired block (see [commands](commands.md)). Live: `df_init` scaffolded
  10 template files and returned text; `df_update` reported
  `templates current`.
- **`/df-goal`** registers only when a compatible third-party goal
  provider is loaded (verified with `@timmyjl12/pi-goal`); absent
  provider means no command, and a vanished provider fails the
  invocation outright. See [verified goals](verified-goals.md#pi-status)
  and [Plan 30](../plans/30-pi-goal-integration.md).
- **Child sessions**: the settlement gate skips Pi child sessions
  (session-id prefix for dispatched children; env flag or marker file
  for manual/legacy runs); children owe no review duty,
  cannot invoke gate tools, and cannot write the parent's review
  artifact (deny + redirect, unit-pinned).

## Troubleshooting

For changed files, scratch files, review artifacts, profiles, and logs, use the
shared [troubleshooting guide](troubleshooting.md).

### Gates silent

A config load failure disables everything by design (one loud error, no
enforcement). Where that error lands depends on the mode: in print/RPC
mode check stderr for `[odf]` lines; in the interactive TUI the adapter
never writes to the terminal (raw output would corrupt the input area),
so the failure surfaces as a host notification instead. Either way, run
with a valid `.dev-framework.yml` in the directory Pi starts in
(`ctx.cwd`). A broken edit to the YAML (e.g. bad indentation) has the
same effect: fix the file and start a new Pi process.

### Turn ends despite a failing gate

`profile: off` skips the gate, `advisory` reports without blocking, and
budget exhaustion (`gate.max_blocks`) stands down loudly — all by design.
No cached PASS ever survives a process restart: a new Pi process
re-verifies from scratch. `/df-status` shows the live state.

### The agent edited outside the project

ODF guardrails deny protected paths and dangerous commands — they do not
sandbox the model to one directory. Scope every live prompt with "work
only inside the current project directory" (or run Pi with a tool
allowlist that cannot reach outside it). Treat any out-of-tree edit by
a live agent as untrusted input: review it line-by-line, never commit
it blind. (Learned when a live probe agent patched the operator's own
repo to fix a real transport gap — the fix direction was sound and is
now covered, but the roaming was not asked for.)

## Live evidence (2026-11-29, Pi 1.7.0, `kimi-coding/kimi-for-coding`)

Disposable project, home, and session dirs; installed package (no `-e`);
nothing user-real touched. Sessions `01a226fc…` (R1), `01a226fe…` (R-B),
`01a226ff…` (R-C), `01a22700…` (R-D), `01a22702…` (R-E/F), `01a22703…`
(R-G/off, status, abort probe), `01a22704…` (R-J/tools, `/df-help`,
`/df-verify`).

1. Constitution/duty injection without duplication (`sections` set at
   `before_agent_start`, rewritten only on change).
2. Protected-path + dangerous-command denial (`.env` via `bash` and `edit`).
3. Pre-flight artifact release (denial unit-pinned for
   `edit`/`write`/`patch`; release live-proven; bash-append bypass
   recorded as a known core wrinkle above).
4. Post-edit lint feedback and same-run repair (staged marker → `exit 1`
   finding → clean relint).
5. Red-test gate failure repaired without weakening (agent fixed the
   function, not the test) to PASS.
6. Missing/stale-review continuation with specialist dispatch and a
   fresh artifact to PASS.
7. Budget stand-down without a false completion claim.
8. Advisory (warn + allow + report) and `off` (handlers abstain;
   commands/tools stay registered).
9. Unchanged-tree skip and abort-without-settle.
10. `dev_framework_status` / `verify` / `runtime` / `init` / `update` /
    `ignore` / `set_profile` tools plus all eight human commands.
11. Package install, list, load, `update --extensions`, and removal in a
    disposable home; new processes pick up the current build.
12. Specialist subprocess dispatch (three read-only children, findings
    folded once, PASS — recorded on the prior scratch-dir build; current
    dispatch uses `--no-session` and creates no scratch dirs, see the
    table above).
