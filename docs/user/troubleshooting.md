# Troubleshooting

Shared gate, changed-file, review-artifact, and logging diagnostics. For host
startup, installation, rendering, and adapter-specific failures, use the
[OpenCode](opencode.md#troubleshooting) or [DSH](dsh.md#troubleshooting)
manual.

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
covered edit. The block carries a usable skeleton prefilled with the changed-file
scope — confirm it, supply findings and resolutions, and write the artifact
fresh after the final edit. While review is unmet, gate commands are deferred
(their status is unknown, stated as such): fix the review first, and the gate
runs the commands on the next evaluation. Command failures remain separate: fix
red typecheck or tests before finalizing the review.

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
