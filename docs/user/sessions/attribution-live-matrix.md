# Worked session 10: attribution live matrix — absent refuses, present blames

Plan 48 slice 4 verification (2026-12-12): the companion-absent /
companion-present composition matrix on all three hosts, plus the
end-to-end blame split on a real fixture. Companion-first install
order everywhere present runs.

## Setup

- Repo at `ea15190` (slices 0–3 committed) plus the six slice-4 docs
  files uncommitted in the working tree.
- Fixture `/tmp/odf-live/fixture`: single-`tsconfig.json` tree,
  `src/old.ts` with a committed type error (baseline commit
  `66b0df0`), `src/new.ts` + `src/clean.ts` uncommitted additions.
- Absent profiles load core only; present profiles list the
  companion before core. Models: `kimi-for-coding` throughout.
- Evidence logs: `/tmp/odf-live/` (`dsh-absent.log`,
  `dsh-present.log`, `dsh-absent-invoke.log`, `oc-absent-cmd.log`,
  `oc-present-help.log`, `pi-absent.log`, `pi-present-cmd.log`,
  `pi-present-tools.log`, `e2e-foreign.log`, `e2e-mixed.log`,
  `dsh-cmds-absent.log`, `dsh-cmds-present.log`,
  `fixture-init-tsc.log`; drivers `driver.mjs`,
  `driver-commands.mjs`, `driver-pi-commands.mjs`).

## Absent: nothing registered, nothing written

OpenCode, core only — `/df-init-tsc` did not run as a server-side
command and nothing was written:

```text
`/df-init-tsc` did not run as a server-side command because the attribution companion plugin is absent from this project — and nothing was written.
```

Pi, core only — no init command, no constitution:

```text
(1) DF-INIT: NONE

(2) DF-STATUS: ABSENT

(3) CONSTITUTION: NONE
```

DSH, core only — no `df-init-*` host commands, no `df-help` output
(`AVAILABLE: NONE`, `HELP: NONE`); the in-session agent cannot see
slash commands in its context, so the exact registration boundary
was pinned deterministically instead (see below).

## Present: all three producers registered

Pi, companion first — all seven `dev_framework_*` tools live; `/df-help`
lists `/df-init-semgrep` (agent-summarized; the driver below shows the
full three). DSH and Pi registration driven directly against the real
built `dist` with stub host contexts, both modes:

```text
# DSH adapter — absent
commands=df-baseline,df-goal,df-help,df-ignore,df-init,df-profile,df-runtime,df-status,df-update,df-verify
# (help lists no df-init-* producer)

# DSH adapter — present (companion register.js imported first)
commands=df-baseline,df-goal,df-help,df-ignore,df-init,df-init-eslint,df-init-semgrep,df-init-tsc,df-profile,df-runtime,df-status,df-update,df-verify

# Pi extension — absent
commands=df-baseline,df-help,df-ignore,df-init,df-profile,df-runtime,df-status,df-update,df-verify

# Pi extension — present
commands=df-baseline,df-help,df-ignore,df-init,df-init-eslint,df-init-semgrep,df-init-tsc,df-profile,df-runtime,df-status,df-update,df-verify
```

OpenCode uses the same single-sourced conditional (`getInitFlow` at
`adapters/opencode/index.ts:1385,1495,1601`); the live absent run
above is its absent cell, the DSH/Pi drivers its present mechanism.

## End to end: trial, block, gate honors blame

`driver.mjs` runs the real `evaluateCompletion` (built `dist`, real
`tsc`, real `git blame`, companion-first import). Foreign-only tree —
PASS with the notice:

```text
decision=pass
opencode-dev-framework finding attribution — 1 foreign findings below predate this session and do not block:
- TS2322 at src/old.ts:1:14 — Type 'string' is not assignable to type 'number'. [blaming commit 66b0df026a4ba800685bd83ffdf54ac53e822b54 (author-time 1797078699)]
```

Mixed tree (committed `old.ts` + session `new.ts`) — BLOCK,
session-attributed only:

```text
decision=blocked
attribution: failed (exit 1)

Session-attributed findings (blocking):
- TS2322 at src/new.ts:1:14 — Type 'string' is not assignable to type 'number'. [blame unavailable]

Foreign findings (shown for context, not blocking):
- TS2322 at src/old.ts:1:14 — Type 'string' is not assignable to type 'number'. [blaming commit 66b0df026a4ba800685bd83ffdf54ac53e822b54 (author-time 1797078699)]

Uncommitted files with blocking findings (commit them, or ignore scratch via df-ignore):
- src/new.ts
```

A live `opencode run /df-init-tsc` against the already-wired fixture
confirmed the `skipped-present` path (block left in place, nothing
rewritten) and the gate firing the attribution check; the plan-mode
agent correctly diagnosed the remaining red causes (missing local
`tsc` toolchain, stale review artifact) without touching the tree.

## What this proves

Absent and present differ only by companion import order — one
registry, three adapters, no per-host composition logic. The gate
honors the wired block exactly as the pre-move baseline did: foreign
findings inform, session findings block.
