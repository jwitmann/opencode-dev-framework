# OpenCode adapter

OpenCode `v2` installation, commands, enforcement mechanics, and
troubleshooting. The shared [configuration](configuration.md),
[command contracts](commands.md), [enforcement contract](enforcement.md), and
[gate troubleshooting](troubleshooting.md) apply here and to DSH.

## Mount

Install through the [README](../../README.md#install). Requires OpenCode
`v2.x` (live-verified on `v2.0.26`, `v2.2.0`, `v2.5.1`, and `v2.7.0`). V1 agent frontmatter and
the V1 plugin API are deprecated upstream and unsupported.

Point the plugin entry at the package — the registry name, or the
`packages/odf-core` directory of a checkout — not directly at `dist/`:
one package entry resolves both the server adapter and the bundled TUI
companion through `package.json` `exports`. The repo root itself is a
private workspaces parent and does not resolve as a plugin. For a checkout, see
[Local loop](../dev/contributing.md#local-loop).

With the [attribution companion](../../packages/odf-attribution/README.md#install),
list it **before** core (convention — since plan 53 load order is no
longer load-bearing: the `df-init-*` commands register
unconditionally and resolve their flows at invoke time). Core-alone
trees run no attribution branch (companion formats fail closed); invoking
a `df-init-*` command there yields the miss refusal and help omits them.

The server adapter registers the agent-facing `dev_framework_*` tools described
in the shared [command reference](commands.md#agent-tools).

## Upgrade and removal

Follow the shared [lifecycle checklist](lifecycle.md) for project template
updates and post-upgrade verification.

To check and update a registry installation:

```bash
opencode plugin check opencode-dev-framework
opencode plugin update opencode-dev-framework
```

Restart the `opencode serve` backend afterward; restarting only the terminal or
TUI can leave the old adapter loaded. For a source checkout, update and rebuild
the checkout, then follow [Stale version after switching sources](#stale-version-after-switching-sources)
if a registry build was previously installed.

To remove a plugin installed through the OpenCode plugin manager:

```bash
opencode plugin remove opencode-dev-framework
```

If you declared the plugin manually in `opencode.json`, remove its `plugins`
entry instead. Restart the serve backend. Project configuration and scaffolding
are preserved; see [Remove the plugin](lifecycle.md#remove-the-plugin) before
deleting any project files.

## Contracts

How the plugin enforces on OpenCode `v2` (idle hook landed via
[`anomalyco/opencode#59437`](https://github.com/anomalyco/opencode/pull/59437)).
Mechanism table verified against OpenCode `v2.7.0` (`12b55fa5d9`, installed host
and source) and upstream `dev` (`7daf7e7199`) source on 2026-12-31.
Profiles and the host-independent semantics are in the shared
[enforcement contract](enforcement.md).

| Mechanism | Primary layer | Backstop / fallback | Strength |
| --------- | ------------- | ------------------- | -------- |
| Pre-flight gate | `tool.execute.before` deny (every non-artifact target in a `patch` counts) | `permission.evaluate` deny (`preflight` artifact target only is exempt, never a whole batch) | **Hard block** on every build: the edit never lands. |
| Protected paths + dangerous commands | `tool.execute.before` deny/throw (load-bearing: the pipeline runs before-hooks first; covers `patch` header paths) | `permission.evaluate` native layer (deny) — checks **all** `resources` (multi-file `patch` targets, all shell segments) and is the sole ODF guardrail layer for Code Mode `file()`/`Bun` writes | **Hard block** via the primary deny; the native layer never weakens host/engine enforcement (it only denies, warns per profile, or abstains). |
| Per-edit lint | `tool.execute.after` track + lint (`edit`/`write`/`patch` — paths parsed from `patchText` headers) | `filesystem.changed` is narrow best-effort only (core emits it for `.git/HEAD` or explicit `fs.watch` targets, not ordinary tool edits) | Report-only: the edit already landed, so failures log loudly and never throw. |
| Completion gate | `session.hook("experimental.idle")` → `session.synthetic` (same execution; defers while own `background` subagent/codemode jobs run) | `event.subscribe` net on real `session.execution.succeeded` for settled boundaries where the hook admitted nothing (deduped; `synthetic` then `prompt` fallback on net only) | **Async, bounded** by `gate.max_blocks`. User interruption (`session.execution.interrupted`) aborts in-flight gate checks and never re-prompts. `/df-status` shows `Continuation (idle): active` once the hook has completed an evaluation, else the event-subscribe fallback. `execute.before` stays the only true hard wall. |
| Session duty roster | `context` hook injection at session start | — | **Legibility only, never blocks**: a checklist of the duties above (steps, scope, review, block budget) so the agent sees the whole contract upfront. `off` produces no roster. |

OpenCode-specific details verified on v2.7.0 / `dev` (2026-12-31):

- **`session.idle` / `session.status` bus events are never published by OpenCode v2**
  (schemas remain in the manifest only). Real terminal events are
  `session.execution.succeeded`, `session.execution.interrupted`, and
  `session.execution.failed`; ODF's event net listens on `session.execution.succeeded`
  (typed `types` filter) and deliberately never re-prompts on interrupt or model failure.
- **Promise hook interruption is detach-prone upstream:** OpenCode wraps Promise
  session hooks in a zero-argument `Effect.promise(() => …)` with no signal, so
  pressing Esc interrupts core's runner while a running JS gate handler would keep
  executing detached. ODF subscribes to `session.execution.interrupted` synchronously,
  aborts each in-flight gate's `AbortSignal` passed into `runCompletion`, tracks a
  per-session interrupt epoch, and re-checks it before any `synthetic` admission — so
  an Esc during gate does not wake the agent back up after checks finish. Very narrow
  residual upstream window: a `synthetic` steer admitted microseconds before Esc but
  not yet promoted cannot be deleted through `SessionDomain` (it stays unpromoted and
  can ride a later wake, though upstream's doorbell silence stops it waking on Esc).
- **Code Mode `full` (`full_codemode`) writes via `file()` or `Bun` globals:** they
  write through `FileWrite.authorize` + `FileMutation` directly and never emit
  `tool.execute.before`/`after` for inner writes (outer `execute` shows only `{ code }`).
  ODF guards them in `permission.evaluate` (`action: "edit"` with all target
  `resources`), but per-edit lint does not run for them because `execute.after` does
  not fire. Inner `tools.edit(...)` / `tools.write(...)` calls inside Code Mode **do**
  fire tool hooks normally. On `v2.7.0` release channel `full_codemode` defaults off;
  on upstream `dev` (`2b34d46772`) it defaults on for allowlisted model families.
- **Subdirectory sessions/locations use project-root config and cwd:** `ctx.location.directory`
  can be a subdirectory; ODF walks up to `location.project.directory` (project root)
  for `.dev-framework.yml` (or legacy `.opencode-dev-framework.*`) and keeps gate/lint
  cwd and `.dev-framework/` state at that root directory, while relative tool-input,
  permission, and shell-redirect paths resolve against the Location directory and then
  normalize to project-root coordinates. Hook state is tracked per Location so multiple
  locations in one shared server never silence each other.
- **Multi-project `serve --service` net isolation:** for Promise plugins OpenCode
  strips ambient `Location.Service` during plugin activation, making `ctx.event.subscribe`
  receive public bus events from all loaded locations; ODF accepts located events only
  when `event.location.directory` equals this exact Location directory, and verifies
  session ownership via `ctx.session.get` before running a net gate (unlocated net
  candidates take the same ownership check; root and subdirectory Locations can share
  one project root, so matching the root would double-gate).
- **Local checkout dogfooding and build churn:** ODF's `pretest` and `pretypecheck`
  run `npm run build` so tests always run against fresh `dist/`. Upstream watches local
  plugin directories recursively and ignores only `node_modules`/`.git`/virtualenv
  folders — `dist.staging`, `dist.build-lock`, and `.dev-framework/` are watched too, and
  plugin `revision` includes entrypoint `package.json` mtimes. Building on a locally
  loaded checkout therefore causes upstream `activate` passes and occasional reloads
  (`loading plugin` log lines alone are often cache no-ops; `watcher stopped`/`started`
  on `AGENTS.md`/`CLAUDE.md` and ODF's `registered experimental.idle hook` line indicate
  real scope reloads). The JS entries swap atomically (`dist.staging` → `dist`); `tui.d.ts`
  still emits just after `commit` (`build:tui`) because `tui.tsx` imports `./dist/...` and a
  clean checkout has no prior `dist/` to resolve against.

## Flow

```mermaid
flowchart TD
    U["user prompt\nplain or /df-goal plan"] --> A["agent implements"]
    A --> B{"tool.execute.before"}
    B -- "deny: protected /\ndangerous / pre-flight" --> X["blocked before landing"]
    B -- allow --> C["edit lands"]
    C --> D["per-edit lint\n+ change tracker"]
    D --> V["agent runs\ndev_framework_verify"]
    V --> R{"verdict"}
    R -- PASS --> OK["verify green"]
    R -- FAIL --> A
    D --> S{"session idle"}
    S --> GT["completion gate\nsame full contract"]
    S -. "boundary the\nhook skips" .-> EN["execution-event\nexec net"]
    EN -. "synthetic-first,\ndeduped" .-> GT
    GT -- PASS --> DONE["done"]
    GT -- "FAIL, within max_blocks" --> SYN["synthetic continuation"]
    SYN --> A
    GT -- "FAIL, past max_blocks" --> SD["stand down:\nhonest unmet report"]
    GT -- "FAIL, identical x3\nwith no new edits" --> SD
    G["/df-goal plan\n(optional wrapper)"] -. "delegates once,\nappends contract" .-> N["native /goal\nowns objective + review"]
    N -. "wraps the loop:\ndrives turns" .-> A
    OK -. "in a goal: PASS reported\nas evidence into /goal" .-> N
```

npmjs.com does not render mermaid. The README embeds the rendered
`docs/assets/flow.svg` (absolute raw URL, so npm shows it too) plus the same
flow as a plain-text diagram for text-mode readers. Regenerate the SVG from
the mermaid block above after any change:

```bash
npx @mermaid-js/mermaid-cli -i <(sed -n '/^```mermaid$/,/^```$/p' docs/user/opencode.md | sed '1d;$d') -o docs/assets/flow.svg
```

Update mermaid, SVG, and README text together.

## Commands

The command behavior is shared; this section covers only OpenCode registration
and rendering. See the [shared command reference](commands.md).

Five slash commands are **TUI commands** registered by the bundled `./tui`
companion module. They open instantly and **never** feed text back to the LLM:

- `/df-status` — profile, guardrails, completion gate, and configured commands
  in a modal dialog.
- `/df-runtime` — plugin version, live hook/gate runtime state, dispatch
  history, and template drift in a modal dialog.
- `/df-help` — available dev-framework commands in a modal dialog.
- `/df-profile` — profile picker; an argument such as `/df-profile standard`
  switches directly with a toast instead of opening the picker.
- `/df-verify` — manual gate result in a pass/fail modal dialog.

`/df-init`, `/df-init-semgrep`, `/df-init-tsc`, `/df-init-eslint`, `/df-init-manual`, `/df-update`, `/df-ignore`, and `/df-goal` are server-side commands.
`/df-init`, `/df-init-semgrep`, `/df-init-tsc`, `/df-init-eslint`, `/df-init-manual`, and `/df-update` use the server command API and return work to the session rather
than displaying a modal:

- `/df-init` scaffolds and trial-runs the project setup, then hands the wizard
  brief to the agent. On an already-configured project it reports status instead
  of touching anything. A clean non-interactive `df init` rerun stays silent
  server-side.
- `/df-init-semgrep` wires a Semgrep findings producer (preconditions,
  trial-run, attribution block) and hands the report to the agent; an
  already-wired project reports status instead of touching anything.
  `--refresh` re-syncs a wired block after adding local rules.
- `/df-init-tsc` wires a tsc findings producer (preconditions,
  trial-run, attribution block) and hands the report to the agent; an
  already-wired project reports status instead of touching anything.
  `--refresh` re-syncs a wired block after moving the tsconfig or
  changing how tsc resolves.
- `/df-init-eslint` wires an ESLint findings producer (preconditions,
  trial-run, attribution block) and hands the report to the agent; an
  already-wired project reports status instead of touching anything.
- `/df-init-manual` wires a manually declared attribution entry
  (`--check`, `--producer`, `--format`, optional `--scope`; trial-run
  through the declared translator, attribution block) and hands the
  report to the agent; nothing is detected. `--refresh` re-syncs from
  the re-declared quadruple.
- `/df-update` backs up, applies all template drift, and hands the
  report to the agent through `session.prompt`; it stays silent when
  everything matches because the server command API has no result
  channel and a no-op agent turn would be waste. Startup also mentions
  drift once.
- `/df-ignore` manages the session or stored ignore hotlist through the server
  command and its corresponding agent tool.
- `/df-goal` delegates exactly once to native `/goal`, which owns objective
  state, review, pause/resume/clear, and continuations. The objective plus
  addendum must fit native `/goal`'s 4,000-character limit; overflow is rejected
  with exact lengths, never truncated. See [Verified goals](verified-goals.md).

## Limitations

- **The completion gate steers; it does not veto.** At the would-go-idle
  boundary the plugin admits a synthetic continuation in the same execution
  on failure inside `gate.max_blocks`; the event net covers the boundaries
  the hook skips. The user can always close the session — treat the gate as
  the strongest available enforcement, not an unbreakable lock. Upstream
  declined a separate pre-terminal vote hook on OpenCode
  ([`anomalyco/opencode#60461`](https://github.com/anomalyco/opencode/issues/60461),
  closed as not planned 2026-12-24; PR
  [`anomalyco/opencode#54487`](https://github.com/anomalyco/opencode/pull/54487)
  closed), so `experimental.idle` + bounded `synthetic` continuation is the
  OpenCode mechanism. Because continuation goes through the session inbox,
  a user Stop or steer during a gate evaluation can race an admitted
  continuation (tracked upstream in
  [`anomalyco/opencode#62050`](https://github.com/anomalyco/opencode/issues/62050));
  on DSH and Pi the gate blocks pre-terminal inside the host turn lifecycle.
  The **pre-flight** gate, by contrast, is a genuine hard block on
  every build: it denies edit tools before the edit lands. As a backstop,
  the completion gate blocks finishing with changed files until the
  artifact exists.
- **Foreign dirty-tree notices do not continue the agent.** When complete
  session observation affirms that the idling session made no edits, foreign
  uncommitted files produce a warn-log plus `/df-status` notice and stop the
  review-first chain without commands, blocks, or a synthetic message. The tree
  is explicitly unverified; only the user should commit, stash, or ignore it.
  Uncertain activity (including shell) and incomplete session coverage retain
  the normal gate. See
  [Foreign uncommitted changes](enforcement.md#foreign-uncommitted-changes-opencode).
- **`/btw` side threads carry no review or gate duty on OpenCode ≥2.7.0.**
  Persistent side threads (`Session.createSide`) can be opened via `/btw` when
  OpenCode's `side_threads` flag is enabled — on v2.7.0 release builds that flag
  is **off by default**, so default `/btw` still opens the one-shot dialog (see
  [Persistent /btw side threads and the side_threads flag](#persistent-btw-side-threads-and-the-side_threads-flag)).
  Side threads cannot edit files upstream (host blocks `edit` and non-`explore`
  subagents), so ODF treats a positively confirmed side thread like a child
  subagent at its four duty sites: completion gate (idle hook and idle event net)
  skips it,
  and review-artifact writes (`review.md`) are denied by `childArtifactDenial`
  (logged rather than denied in `advisory`). Protected paths, dangerous
  commands, constitution injection, and pre-flight stay active on side
  threads. Manual `/fork` branches are **not** exempt: they also carry
  `Info.fork` and can edit files, so they keep full top-level gate and review
  duties. ODF recognizes side threads **in-process** — with no HTTP calls and
  no service files — by observing passively in the `context` hook the
  `handoff` **model tool** definition OpenCode adds to a side thread's
  model-request messages. (`handoff` is a tool the side-thread model calls
  to pass a user-approved message back to the main session — not a CLI or
  slash command. OpenCode offers it only when its DB-derived `side` flag is
  true, so manual forks and child subagents never receive it; subagent
  children already carry `parentID` and follow ODF's normal child walk.) OpenCode derives that addition from its persisted side flag in
  SQLite on every primary model step; it is synthesized per request (never
  stored in message rows, so manual forks never inherit it) and re-emitted
  after compaction. The confirmed verdict is cached for the session's
  lifetime (cleared on session deletion) and overwritten synchronously when
  the marker first appears. Before a side thread's first model step in ODF's
  lifetime (or right after a plugin reload until its next step), any earlier
  boundary treats it as an ordinary duty-bound session (cached normally
  until priming overwrites it). This works the same under `--standalone`,
  foreground `serve`, and `serve --service`. On current OpenCode v2.7.0,
  OpenCode also hides `handoff` whenever permission policy denies it —
  `permission.handoff: "deny"`, `tools.handoff: false`, wildcard-deny agent or
  session rules without a `handoff` allow — or a plugin `tool.transform`
  removes it. Such side threads never carry the marker, and OpenCode's public
  session info strips the side flag, making them indistinguishable from
  manual `/fork` branches in-process; ODF deliberately keeps full gate and
  review duty on them while `handoff` is denied so manual forks are never
  wrongly exempted. Allowing `handoff` again lets ODF prime from the next
  `context` request that carries it — see
  [Gate blocks in a /btw side thread](#gate-blocks-in-a-btw-side-thread).
  If a future OpenCode release changes this marker mechanism, ODF likewise
  falls back to normal duty rather than wrongly exempting. Classic one-shot
  `/btw` Q&A runs on the main session's own ID and never triggers the gate
  or side detection.
- **Guardrails run inside OpenCode.** `tool.execute.before` runs after
  OpenCode's own permission system; it adds project rules on top, it does not
  replace OpenCode permissions.
- **Formatting is OpenCode core's job.** The plugin's `commands.format` /
  `on_edit.format` are accepted but ignored, deliberately not duplicated, and
  the plugin never rewrites your `opencode.json`. Configure the host
  [formatter](https://opencode.ai/docs/formatters/) instead.

The shared [enforcement contract](enforcement.md) covers mid-session weakening,
bounded budgets, zero-progress stand-down, and secret handling.

## Worked sessions

Real runs against disposable fixtures show the OpenCode loop end to end:

- [First gated session](sessions/first-gated-session.md) — the full loop on a
  green tree: constitution, per-edit lint, verify, idle gate.
- [Blocked gate, fix, pass](sessions/blocked-gate-fix.md) — a red tree blocks
  the session; the agent proves the failure, fixes, and re-verifies.
- [Plan under `/df-goal`](sessions/verified-goal-run.md) — a written plan run
  with the verification contract and a final tool-result PASS.
- More runs — settlement gate, pre-flight backstop, plan review — live
  in the [sessions index](sessions/).

## Troubleshooting

For gate scope, deleted files, scratch files, review artifacts, and logs, use
the shared [troubleshooting guide](troubleshooting.md).

### Duplicate plugin ID

Each project must register the server plugin **exactly once**. Server `"plugins"`
arrays **merge** across server config files — global
`~/.config/opencode/opencode.json` / `opencode.jsonc`, project `./opencode.json` /
`./opencode.jsonc`, and `./.opencode/opencode.json` / `./.opencode/opencode.jsonc`
(and the legacy singular `"plugin"` key is also merged) — and plugins auto-discovered
under `plugin/` or `plugins/` directories (`~/.config/opencode/plugin(s)/`,
project `.opencode/plugin(s)/`). A second entry in another merged location — even
one pointing at a different path of the same package such as `packages/odf-core` vs
a `node_modules` copy — produces `Duplicate plugin ID` (later duplicate reported as
`failed`). Point at the package directory containing `package.json`, not `dist/`.

`cli.json` (global TUI/CLI config) and legacy `tui.json` are **TUI-only** files:
OpenCode core's server config loader reads only `opencode.json` / `opencode.jsonc`,
so `cli.json`/`tui.json` `"plugins"` never merge into server plugin IDs. You also do
not need a separate TUI `plugins` entry for ODF at all: the server entry's `./tui`
companion is advertised automatically (`features.tui` on `plugin.list`), so listing
ODF in both server `plugins` and TUI `cli.json` `plugins` is redundant. Keep one
server package entry in `opencode.json[c]`. Check all server config locations,
and verify with:

```bash
opencode api get "/api/plugin?location[directory]=/path/to/project"
```

The server log prints `loading plugin` on every `modules.load` pass before its
content-digest cache check (including no-op passes that do not re-import or reload
anything) — the API view is the one that tells the truth about plugin state.

### TUI commands never load

Point the entry at the package (`packages/odf-core` of a checkout),
not at `dist/` directly: a bare
directory without `package.json`/`exports` resolves only the server part. One
package entry loads every part (server via `dist/adapters/opencode/index.js`, TUI
via `tui.tsx`, resolved through the `exports` map).

### Stale version after switching sources

OpenCode caches downloaded plugins in
`~/.cache/opencode/packages/opencode-dev-framework*/`. If you previously loaded
a published version and then switch to a local source, clear that cache so
OpenCode does not reuse the old build:

```bash
rm -rf ~/.cache/opencode/packages/opencode-dev-framework*
```

After every source change, rebuild — OpenCode loads the compiled `dist/` output:

```bash
npm run build
```

### Rebuilt but behavior unchanged

Plugin code runs in the shared `opencode serve` backend, not in your terminal or
TUI process. Restarting the client alone reuses the old server, so a rebuilt
`dist/` sits unread. After every plugin upgrade or rebuild, restart the serve
backend so new and continued sessions pick up the new code. (Building is safe
while a host is running — the build swaps in a verified tree and never exposes a
half-written module — but the running process keeps the code it booted with.)

### Persistent /btw side threads and the side_threads flag

On OpenCode v2.7.0, `/btw` (also aliased `/side`, command `session.aside`)
routes to one of two mechanisms depending on the `side_threads` experimental
flag (verified on v2.7.0 commit `12b55fa5d9` and installed v2.7.0 on 2026-12-31):

- **`side_threads` off (the default in release builds):** `/btw <question>`
  calls `session.generate` on the main session ID and shows a one-shot answer
  dialog. It creates no side session, runs no tool loop, and never triggers
  ODF's completion gate or side-thread detection. This is expected behavior,
  not the exemption failing. In a default release install, `GET
  /api/experimental/flag` reports `"side_threads": false` (observed on this
  project's v2.7.0 `serve --service` on 2026-12-31).
- **`side_threads` on:** `/btw <question>` calls `Session.createSide` via
  `experimental.session.side.create` and opens a persistent side thread in a
  side panel beside the conversation, with follow-up input, a thread picker
  (`/btw` with no question), unread badges, and permission prompts. These are
  the sessions ODF exempts from gate and review duty (while `handoff` is not
  policy-denied).

Why the default differs: OpenCode's flag resolver (`core/src/flag/resolve.ts`)
defaults non-opt-in flags **on** only for `local` and `dev` build channels and
**off** for release channels (`latest`). `side_threads` is not opt-in-only and
is not local-only, so to use persistent side threads in a v2.7.0 release
install you can set any of:

- `"experimental": { "side_threads": true }` in `opencode.json` (user or
  project config; higher-priority `experimental` block wins per key),
- `"experimental": { "all_flags": true }` in `opencode.json`, or
- `OPENCODE_FLAGS=side_threads` (or `OPENCODE_FLAGS=all`) in the serve
  backend's environment (env overrides config).

Note that ODF's marker detection keys on the session's persisted side flag in
SQLite (`store.sideParent`), **not** on the `side_threads` feature flag itself:
any persistent side thread created via `Session.createSide` is recognized on
its `context` steps regardless of whether the TUI flag is on.

### Gate blocks in a /btw side thread

On OpenCode ≥2.7.0, a persistent `/btw` side thread opened via `/btw`
(`Session.createSide`) should not run ODF's completion gate, and its
`review.md` writes are denied by ODF (logged rather than denied in
`advisory`). Classic one-shot `/btw` Q&A runs on the main session ID and never
triggers the gate; manual `/fork` branches intentionally keep full gate and
review duties. If a persistent side thread gets gate blocks or gate
continuations, check in order (verified against OpenCode v2.7.0 source and
`PermissionPolicy` runs on 2026-12-31):

1. **The side thread's permission policy denies `handoff`.** OpenCode v2.7.0
   only offers `handoff` when permission policy allows it. Explicit
   `permission.handoff: "deny"`, `tools.handoff: false`, wildcard-deny agent
   or session rules without a `handoff` allow, or a plugin `tool.transform`
   that removes `handoff` all suppress ODF's `handoff` marker. Because public
   session info hides OpenCode's side flag, ODF cannot distinguish that thread
   from a manual `/fork` in-process and fails closed to ordinary duty. To turn
   the exemption on, remove the `handoff` `deny` rule or `tools.handoff: false`
   override (or add an explicit `handoff` allow) so `handoff` is offered again.
   Default agent policies leave `handoff` at its default `"ask"` effect —
   `"ask"` is not denied and still lets ODF detect side threads. Once a model
   step's `context` request carries `handoff`, ODF primes the exemption
   immediately on that step (overwriting the cached top-level verdict). If
   your policy must keep denying `handoff`, that side thread keeps gate and
   review duties by design.
2. **The running backend has an older ODF build.** The exemption requires an
   ODF build containing plan 57 loaded by the serve backend. After rebuilding
   or upgrading, restart the serve backend, not only the terminal/TUI client
   — see [Rebuilt but behavior unchanged](#rebuilt-but-behavior-unchanged).
   Also check whether the thread is actually a side thread: on v2.7.0 release
   builds `side_threads` is off by default, so `/btw` normally runs a one-shot
   dialog on the main session (which never gets side exemption or gate
   blocks). Manual `/fork` sessions are also not `/btw` side threads — see
   [Persistent /btw side threads and the side_threads flag](#persistent-btw-side-threads-and-the-side_threads-flag).
3. **It is a manual `/fork` branch, not a `/btw` side thread.** Both produce
   session rows with `parentID` unset and `fork` set. Manual forks can edit
   files, so exempting every fork root would exempt real unreviewed code
   changes; ODF exempts only positive `handoff` marker matches.

### Framework never fires in this project (works in another)

Sessions in this project show no constitution, no gate, and no framework log
lines — while the same setup works in a different project. Two causes look
identical from inside a session, and `df doctor` separates them:

```bash
df doctor            # build import check + the host log's own load history
df status            # "Runtime: no snapshot recorded for this directory" = never booted here
```

- **The build did not load.** The backend imports the plugin's built entry on
  boot and on file changes; if that import fails, it logs one
  `failed to load plugin` line and runs without the framework. `df doctor` prints
  that line's cause and exits 1 (details:
  [troubleshooting](troubleshooting.md#the-framework-does-nothing-at-all-plugin-not-loaded)).
- **This directory has not booted the plugin.** A backend serves each
  directory's location separately and boots its plugins the first time a session
  attaches from there; until then there is no runtime snapshot and nothing is
  logged about this project.

The location model is per directory, not per backend start: attaching from
another directory boots that directory's own plugins against the shared service.
Verified 2026-12-13 (v1.23.0, OpenCode v2.5.1) on three attach paths — explicit
`--server`, the default background service, and evict-then-reattach after
`DELETE /api/debug/location` — each booted the non-startup directory and loaded
the plugin there. What does not survive is a plugin *process* restart: a backend
serves the code loaded at boot, so a rebuild is picked up only by a fresh boot
(or the hot-reload of an already-booted location), not by restarting the client
(see [Rebuilt but behavior unchanged](#rebuilt-but-behavior-unchanged)).

For headless runs, `--standalone` spawns a private server for the current
directory and is the most predictable form:

```bash
opencode run --standalone --model <model> --agent build "<task>"
```

### Version matrix

Requires OpenCode `v2.x` (`@opencode/plugin` `^2`) — tested on `v2.0.26`,
`v2.2.0`, `v2.5.1`, and `v2.7.0`. On `v1.18.18–1.18.31` use the `v1` branch of this plugin (`plugin`
key). The `./tui` companion is auto-discovered from the server entry on `v2`
(npm and local-path entries alike) — no separate `tui.json` needed.

### Trace a private server

Run a private server with the plugin trace on and read the log:

```bash
OPENCODE_DEV_FRAMEWORK_LOG_FILE=/tmp/odf.log opencode run --standalone --print-logs
```

Plugin code runs in the `opencode serve` backend, not in your terminal process —
a variable exported only in the TUI shell never reaches it.
