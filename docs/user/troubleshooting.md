# Troubleshooting

Shared gate, changed-file, review-artifact, and logging diagnostics. For host
startup, installation, rendering, and adapter-specific failures, use the
[OpenCode](opencode.md#troubleshooting) or [DSH](dsh.md#troubleshooting)
manual.

## The framework does nothing at all (plugin not loaded)

No constitution, no gate, no `/df-status` output, no framework log lines: the
host never loaded the plugin. The host records that as a single line in its own
log —

```text
level=WARN message="failed to load plugin" target=… cause="Cause([Die(SyntaxError: …)])"
```

— and runs without the framework, because a plugin that did not load cannot
report anything itself. When the plugin is installed from a checkout you build,
the usual cause is a `dist/` observed mid-rebuild: the host imports the built
entry while `tsc` is still emitting it, sees a mixed-generation module graph, and
the import fails.

Diagnose from any directory with the doctor:

```bash
df doctor              # scan the OpenCode log directory
df doctor --log <file> # scan one specific log file
```

It imports the built entry the way the host does and reports what the log says:

- `build: BROKEN — …` — the built entry no longer imports (truncated file,
  missing export). Fix: `npm run build` in the plugin checkout, then restart the
  backend.
- `host log: … last failure <time>: <cause>` — the log's own words. A live
  example (v1.23.0, OpenCode v2.5.1, 2026-12-13):
  `Cause([Die(SyntaxError: Export named 'DSH_SKILL_ROOTS' not found in module
  '…/dist/core/installer.js'.)])` — exactly the mid-rebuild shape above.
- `freshness: STALE` — sources newer than the build; rebuild before trusting the
  session. `freshness: UNKNOWN` means `src/` exists but could not be walked
  (permissions or I/O), never that freshness was verified.
- `loaded: no runtime snapshot in …` — the build loads, but the plugin has never
  booted for that directory (see
  [OpenCode](opencode.md#framework-never-fires-in-this-project-works-in-another)).

Exit codes: `0` loadable, `1` broken build or a failure newer than the last
successful load, `2` usage error. A failure that predates the last successful
load is history — a rebuild already recovered it, so it does not fail the check.

`npm run build` itself ends by importing every exported built entry (verified
2026-12-13 on this repo: a truncated `dist/core/rules.js` fails the build with
`verify-dist: … cannot load` and exit 1), so a mixed-generation build fails at
build time instead of turning into a silent runtime absence. CI runs the same
check after both workspace builds.

The build is also atomic: `tsc` emits into `dist.staging`, the staged entries
are imported and checked, and only a verified tree is renamed over `dist/`
(`scripts/build-staging.mjs`). A host watching `dist/` therefore never sees a
half-written module — the failure mode behind `Unexpected end of file` and
`Export named … not found` lines in your log while a rebuild was running. A
staged tree that does not import is discarded and the previous `dist/` stays in
place, so a broken build cannot leave a package unloadable.

## Where a failed step's output goes

A failure line names the captured tail:

```text
test: failed (exit 1) — output: .dev-framework/gate-output/8f3c1a90/test-4d2b7e01.log
typecheck: failed (killed by SIGTERM — no completed run)
```

Read that file instead of re-running the suite. `killed by …` means the process
died by signal (a reaper, a restart, an OOM kill) and never produced a verdict of
its own; `timed out` means `gate.timeout` elapsed. Both are still failures — only
the wording differs, so retry the check rather than hunting a test failure that
did not happen. Attribution steps have no captured tail by design (their stdout is
finding evidence, governed by the format's sanitized variant). Each failing
evaluation writes its own run directory, pruned after an hour on the next failing
evaluation, so a path you see names exactly the run that produced it — even if
another session or a `/df-verify` ran at the same time.

## Diagnosing a red tree without triggering fixes

Under `standard`/`strict`, a red tree at the completion boundary continues the
session until the cause is fixed — even if you asked for a report-only diagnosis.
That is the documented price of a blocking profile, not a bug. Your options:

- Call `dev_framework_verify` directly mid-turn for the report, then close the
  session yourself. The verdict is pure report, but completion enforcement still
  fires if you let the turn finish on the red tree.
- Drop to `advisory` for the session (`df-profile advisory`) and flip back
  afterward. The gate reports instead of blocking; this is the only true
  look-without-touching option.
- Do nothing: if the failure is identical with no new edits across three
  evaluations, the gate stands down early on zero progress instead of spending
  the rest of `gate.max_blocks`. Bounded either way, but the early stop avoids
  wasted continuations.

## Files you deleted mid-session

Lint steps skip tracked files that no longer exist — a missing file can never
fail the gate. But a deletion is still a real change: typecheck and test steps
run, because removing a file can break its dependents, and the clean pass is
cached so the gate does not rerun it at every completion boundary. If your gate
cites a file you already deleted, update the plugin — that was a bug in older
versions, not your tree.

## Gate blocks over scratch / untracked files

"Done" means the whole tree, not just what's committed: the gate reviews
committed branch work, uncommitted modifications, and untracked files alike, and
the review artifact must account for all of it. An uncommitted change is
unreviewed by definition — scoping the gate to committed files would let
unverified work sit next to blessed work under a green "done."

The honest tradeoff: the scanner cannot tell deliberate scratch (working notes,
experiment logs) from forgotten work — both look like unnamed files. It is tuned
all the way toward completeness, so it accepts false positives (annoying blocks
over scratch) to make one failure mode structurally impossible: declaring done
while unreviewed changes sit in the tree.

When a block is genuinely just scratch, say so explicitly: `df-ignore scratch/**`
skips globs for the session, and `-s` stores them in `gate.ignore` for scratch
that always lives in the tree (details: [`commands.md`](commands.md#ignore-scratch-files)).
The block message names the uncommitted files carrying blocking findings, and
names files that changed while the gate ran (re-run the gate to re-attribute
those) — so a repeated block over the same named files means the findings are
genuinely yours.
A future block over unignored files can then only mean real unreviewed work.

## Gate blocks on unattributed changed files

With several scoped attribution blocks armed, a changed file that
matches no block's scope blocks the gate fail-closed — the appendix
names them under `Unattributed changed files (matching no
attribution scope)`, even when every block's own findings are
foreign. Unproven is not proven-clean: a file no producer owns
cannot be waved through by another block's verdict.

Fixes, in order of honesty:

- Give the file an owner: declare a block for its directory
  (`/df-init-manual --scope <dir> ...`), or widen an existing
  scope so it covers the file.
- If the file is genuine scratch, exclude it explicitly with
  `df-ignore` (see above) instead of leaving it unnamed.
- A single unconditional (unscoped) entry owns every file; if one
  block should cover the tree, remove the scopes instead of adding
  more blocks.

## Config refused: partially overlapping attribution scopes

Config load refuses two armed entries of the same format whose
scopes intersect without one containing the other:
`gate.attribution[i] scope "…" partially overlaps
gate.attribution[j] scope "…" for format "…"`. The intersection
would be double-reported, so the shape is rejected rather than
guessed at. Exact duplicates (same scope, format, and producer)
refuse with their own message — `are exact duplicates (same scope,
format "…", and producer) — remove one`.

Fix by nesting one scope inside the other (innermost wins at the
gate) or making them disjoint. Entries with different formats may
overlap freely — the refusal only compares same-format pairs.

Scope matching is lexical and case-sensitive: a scope reached
through a symlink, or spelled with different case than the paths
git reports, is treated as a different (disjoint) scope — it owns
nothing and skips as out-of-scope rather than silently covering
the tree. Write scopes exactly as git reports them, relative to
the project root.

## Review artifact blocks

A review block lists detectable artifact problems together: unfinished markers,
changed files the review does not name, and a review older than the latest
covered edit. A same-content rewrite of a covered file (e.g. a scanner resetting
the worktree with `git reset --hard`) only moves mtimes and does not stale a
fresh review; a real content edit does. The block carries a usable skeleton
prefilled with the changed-file scope — confirm it, supply findings and
resolutions, and write the artifact fresh after the final edit. While review is unmet, gate commands are deferred
(their status is unknown, stated as such): fix the review first, and the gate
runs the commands on the next evaluation. Command failures remain separate: fix
red typecheck or tests before finalizing the review.

## Gate reports "working tree changed" during checks

A gate evaluation or `dev_framework_verify` re-proves the tree after its
commands and review read finish (content fingerprints of changed files plus
review/pre-flight artifacts, Git changed-file set, and tracker generation).
If anything gate-relevant changed mid-run, it refuses to pass or bank a
cached pass and reports `working tree changed while completion checks were
running` with `[gate] stability no result` (no `Rerun` is offered — re-running
checks on a moved tree is not a test rerun, it is a fresh evaluation).

The summary and stability step reason include a parenthesized detail naming
what moved:

- `file fingerprints changed: <paths>` or `review/preflight artifact fingerprint changed` — files or artifacts edited mid-run;
- `tracker generation <a>→<b>` — tracker recorded a write during the run (names follow in parentheses);
- `fingerprint unreadable: <paths>` — a path could not be read at revalidation.

Most common cause in agent sessions: **batching edits in parallel with gate
verification.** Tool calls in one parallel assistant tool block run
concurrently on OpenCode — calling `edit`/`write` (or a file-writing shell
command) in the same block as `dev_framework_verify` guarantees files land
while the gate is reading. Similarly, another agent session, editor autosave,
or code generator writing source files during a gate run trips this guard
intentionally.

Fix: let all file writers finish, run `dev_framework_verify` **alone on its own
sequential tool call** with no parallel writes, and once it passes make no
further edits before summarizing. Never bypass or ignore a stability abort to
force a pass.

## Plugin loaded but nothing happens (broken or stale build)

A session can run with no constitution, no guardrails, and no gate while
nothing inside the session says so. The host imports the plugin's built
entry (`dist/…`) directly and reloads it when files change, so a build that
is truncated mid-write, or that interleaves two generations, makes the
import fail — the host logs one line and continues without the plugin. A
plugin that failed to load cannot report anything itself: its hooks never
ran. Diagnose from outside the session:

```bash
df doctor
```

It imports the built entry the way the host does, compares `dist/` against
`src/` (a checkout-only check), prints the target project's runtime
snapshot, and scans the host log for load/failure lines naming the package.
Exit 1 means the build is broken or the last load failed. The same evidence
by hand:

```bash
grep 'failed to load plugin' ~/.local/share/opencode/log/opencode.log \
  | grep -i opencode-dev-framework
```

The cause is almost always the build: `SyntaxError: Export named … not
found`, `Unexpected end of file`, or `Cannot load …` in the `cause=` field.
Rebuild (or reinstall the package), then restart the serve/backend process so
a fresh plugin load runs — restarting only a TUI client can reuse the old
backend (on OpenCode, see [Rebuilt but behavior
unchanged](opencode.md#rebuilt-but-behavior-unchanged); on OpenCode `/btw` side
threads that keep getting gate blocks, see [Gate blocks in a /btw side
thread](opencode.md#gate-blocks-in-a-btw-side-thread)). A backend that booted
without the plugin stays inert until it reloads or restarts.

While developing a checkout, the host watches `dist/**` and re-imports on
every file event, so a reload that lands mid-`tsc` sees a mixed generation.
`npm run build` therefore ends by importing every built entry
(`verify-dist`): that class of breakage fails the build instead of turning
into a silent runtime failure. The log scan is shaped for the OpenCode log;
on DSH and Pi it yields an empty history, while the build and freshness
checks still apply.

## Logs and diagnostics

Every gate evaluation is logged as JSON lines.
`OPENCODE_DEV_FRAMEWORK_LOG_FILE` overrides the location; otherwise the default
is `~/.local/share/opencode-dev-framework/opencode-dev-framework.log`
(`$XDG_DATA_HOME` when set; `~/Library/Logs` on macOS; `%LOCALAPPDATA%` on
Windows). Grep it for verdicts:

```bash
grep -o '"reason":"[a-z-]*"' ~/.local/share/opencode-dev-framework/opencode-dev-framework.log \
  | sort | uniq -c
```

Per-evaluation command/cache counters ride `info` lines with
`"message":"gate-counters"` (`outcome`, `reason`, `commandsExecuted`, `cache`
as `hit`/`stored`/`cleared`/`miss`/`unused`/`bypassed`, and the review state —
categories and counts only), one per evaluated verdict; skipped and disabled
evaluations stay silent. Foreign-dirt notices use `outcome:"notice"`,
`reason:"foreign-dirty-tree"`, `cache:"bypassed"`, and
`review:"not-evaluated"`:

```bash
grep -o '"outcome":"[a-z]*","reason":"[a-z-]*","commandsExecuted":[0-9]*,"cache":"[a-z]*"' \
  ~/.local/share/opencode-dev-framework/opencode-dev-framework.log | sort | uniq -c
```

The file rotates at 5 MB with one backup (`.log.1`), so worst case is 10 MB —
history depth is thousands of evaluations.

`OPENCODE_DEV_FRAMEWORK_LOG_LEVEL` (default `debug`) sets the minimum level that
reaches stderr and the file — raise it to `warn` to silence routine
`info`/`debug` lines. Unknown values fall back to `debug`.

If the cause is host-specific, continue in the relevant adapter manual rather
than changing the shared gate configuration blindly.
