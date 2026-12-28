# Enforcement

The host-independent enforcement contract for OpenCode, DSH, and Pi. Adapter
hooks, rendering, and host limitations live in the dedicated
[OpenCode](opencode.md), [DSH](dsh.md), and [Pi](pi.md) manuals.

## Profiles

| Profile    | Guardrails | Gate failures | Lint on edit | Pre-flight | Review required | Notes |
| ---------- | ---------- | ------------- | ------------ | ---------- | --------------- | ----- |
| `off`      | disabled   | not reported  | no           | no         | no              | Plugin registers no hooks at all. |
| `advisory` | warn       | warn          | yes          | warn only  | warned, not blocked | Nothing blocks; everything is logged. |
| `standard` | deny       | error         | yes          | deny edits | blocks completion | The default when a config file exists. |
| `strict`   | deny       | error         | yes          | deny edits | blocks completion | Also lints changed files in the gate; per-edit lint behavior is adapter-specific. |

## Shared layers

| Mechanism | Shared contract |
| --------- | --------------- |
| Constitution and duty roster | Inject the project quality bar and the session's verification duties. This makes obligations legible; it does not replace the executable gates. |
| Pre-flight gate | In `standard`/`strict`, deny edit tools until the required upfront research artifact exists. This is a genuine pre-edit hard block. As a backstop, the completion gate blocks finishing with changed files until the artifact exists, however the edits were made. |
| Protected paths and dangerous commands | Evaluate project guardrails before the tool runs. `standard`/`strict` deny; `advisory` warns without blocking. |
| Per-edit lint | Track the edited file and run the linter command declared for its extension. Overlapping same-file edits drain through trailing cycles until a quiescent cycle has checked the final observed bytes. Whether feedback is report-only or fails the tool call depends on the adapter. |
| Completion gate | Run the configured typecheck, tests, acceptance checks, changed-file lint where required, and review-artifact validation against the final tree. In blocking profiles the cheap review duty evaluates first: when review alone blocks, gate commands are deferred (their status is unknown, stated as such) and re-run on the next evaluation after the review is fixed — fix review first, then verify. |
| Review artifact | Require substantive coverage of every changed file, no unfinished template markers, and freshness for the reviewed content: a same-content rewrite (e.g. a scanner resetting the worktree) does not stale a fresh review, while a real covered edit does. Detectable artifact problems are reported together. |
| Verified goal | Wrap the host's native goal system with the same final-tree verification contract; it does not replace the completion gate. |

Adapter-specific hook names, feedback strength, and continuation timing are in
the [OpenCode contracts](opencode.md#contracts),
[DSH contracts](dsh.md#contracts), and [Pi contracts](pi.md#contracts), not in
this shared contract.

### Reading a failed gate step

Each step line states the outcome, and a failure names where its output went:

```text
test: failed (exit 1) — output: .dev-framework/gate-output/8f3c1a90/test-4d2b7e01.log
typecheck: failed (killed by SIGTERM — no completed run)
lint:src/a.ts: skipped (deleted)
attribution: skipped — out-of-scope (no changed files in scope)
```

Two distinctions exist because conflating them misled: a step whose process died
by a signal has no exit code of its own, so it says so instead of claiming a
failing run, and a timed-out step says `timed out`. **Both still fail the gate** —
the wording is descriptive, never a verdict input. A signal name is reported only
where the host gives one: OpenCode's command runner and DSH do, while Pi's
host-exec path surfaces just `128 + signum`, so a killed step there reads
`failed (exit 143)` rather than a guessed signal.

Every failed step is captured — commands, acceptance checks, per-file lint —
except attribution steps: a scanner's stdout is finding evidence, which the
format's sanitized variant governs, so it is never copied into a framework
file.

Each failing evaluation writes its own run directory (the `8f3c1a90` above),
pruned after an hour on the next failing evaluation. A run-scoped path is
immutable evidence for the evaluation that named it: two concurrent
evaluations — two sessions in one project, or a `/df-verify` beside an idle
gate — can never delete or overwrite each other's file. Output capture is best
effort and never affects a verdict: on a read-only tree the step still fails
and no path is named.

## Harness differences

Same core, same config, same profiles — different wiring where the hosts
differ. No harness is the "real" one; each is stronger somewhere:

| Area | OpenCode | DSH | Pi |
| ---- | -------- | --- | --- |
| Completion gate | Synthetic continuation at the idle boundary (re-prompt round-trip) | **Blocks termination pre-terminal; failure work continues in the same turn** | **Bounded settlement continuation** (`agent_before_settle` + one `custom_message` entry, exactly one more provider request) |
| Per-edit lint | Logged against the landed edit | **Fails the tool call (`block`) — agent retries same turn** | Appended to the result as model-facing feedback (`isError` in standard/strict) |
| Guard `warn` | Logged (advisory never blocks) | Logged, or **prompts the human as `ask`** when the `approval` seam is injected | Logged (advisory never blocks) |
| Redirect targets (`a > file`) | Not guard-checked | **Guard-checked** (wider than OpenCode) | **Guard-checked** (same core seam as DSH) |
| denial identity | Reason text | Reason text + structured `{name, code}` | Reason text |
| Skills | `.opencode/skills` (native) | `.dsh/skills` (installed by `df-init`, kept current by `df-update`) | `.opencode/skills` via the package manifest (declare + enable in `pi config`) |
| Reviewer agents | `.opencode/agents` specialists run as subagents (least-privilege `permissions` frontmatter: no edits, no shell except test-grounder) | **Adapter-dispatched DSH children on review-blocks** (one per kind, run concurrently under `odf-reviewer` read-only preset where registered; awaited inside `turn-stopping` and their findings fold into that same review-block steer; customize briefs via `.dev-framework/agents/`); inline steer when the seam is absent | **Adapter-dispatched `pi` subprocesses on review-blocks** (one per kind; read-only `--tools` allowlist; findings fold into the continuation; customize via `.dev-framework/agents/`); inline review when unavailable |
| Goals | `/df-goal` wraps native `/goal` | `df-goal` creates the host goal with the same verification contract | `/df-goal` registers when a compatible provider is loaded (verified `@timmyjl12/pi-goal`, checks-only); see [verified goals](verified-goals.md#pi-status) |
| Install | One command (`opencode plugin add`) | `dsh plugin add` + `df install-dsh` (bundle auto-wires the base entry) | One command (`pi install`, manifest-declared entry) |
| Review UI | Instant TUI modals, never feed the LLM | Host commands returning text | Host commands returning text |

Bold marks where DSH currently enforces harder — the host exposes
pre-terminal hooks, tool-call blocking, and human approval, so the
same verdict bites earlier and louder there. OpenCode keeps the edge
in install simplicity and instant review UI; Pi matches DSH's install
simplicity (one manifest-declared command) with OpenCode-style
post-edit feedback and its own settlement-continuation gate. All three
run the identical gate contract (typecheck, tests, acceptance, review artifact,
`max_blocks` budgeting).

Identical on all three: pre-execute deny hardness, pre-flight ordering and
semantics, block budgeting, `protect_off` scope, and the same command and
agent-tool contracts. Details:
[`docs/user/opencode.md`](opencode.md) (OpenCode),
[`docs/user/dsh.md`](dsh.md) (DSH),
[`docs/user/pi.md`](pi.md) (Pi).

## Foreign uncommitted changes (OpenCode)

An automatic blocking idle evaluation does not demand a peer-review battery for
changes it can affirm were not made by the idling session. With complete
session-start/tool observation, no mutating or uncertain tool activity, no
weakening, and no open pre-flight duty, a missing/stale review produces a
**dirty-tree notice** instead: it names the uncommitted files, says verification
and review did not run, and asks the user to commit, stash, or explicitly ignore
the files. It emits no continuation, runs no commands, advances no block count,
and does not clear tracker/cache/review state or claim a PASS.

Direct edits keep the normal gate. Shell, delegation, unknown tools, unresolved
ancestry, pre-existing/reloaded sessions, and missing observation are uncertain
and also keep the normal gate. Framework lifecycle tools do not create
application-code authorship by themselves. Manual `/df-verify`, advisory mode,
and `block_on_failure: false` retain full inspection behavior. DSH and Pi do not
yet supply affirmative attribution, so their behavior is unchanged.

## Mid-session weakening

The gate snapshots the enforceable contract at session start (profile,
blocking flags, review/lint requirements) and diffs the live config at every
evaluation. Turning duties down mid-session — a profile downgrade, disabling a
gate step, dropping `require_review` — yields a `"weakened"` verdict that blocks
like any other failure, and a weakened contract never replays a cached pass.
The snapshot is never re-baselined, including across profile switches, so a
downgrade reads as the weakening it is. Command-text edits are deliberately
excluded from the diff.

## Accepted failures (failure baseline)

A legacy-red repo can adopt the gate without fixing everything first:
`df baseline --write` records the current (check × file) failure pairs in
the committed `.dev-framework/baseline.json`, and the gate passes with a
note naming the accepted pair on every run — while blocking on anything
new (a new failing file or check). New errors inside an already-failing
file are not "new" at this granularity; line-level findings would require
per-tool output parsing.

Rules that keep the acceptance honest:

- **Print-first consent.** `df baseline` prints; only `--write` writes,
  and `df baseline --prune` removes stale entries but never adds. The
  file is reviewed like code — including the `reason` on each entry.
- **Lint-only in v1.** Any other check name fails closed at config load;
  accepting failing tests needs a separate, explicit decision.
- **Staleness is loud.** A fixed entry is reported every run until
  pruned. `stale: "fail"` turns the report into a block naming the prune
  command; `prune: "auto"` removes fixed entries (removal only, logged).
  Under `advisory` a fail degrades to a notice — advisory never blocks.
- **Red trees keep verifying live.** A baselined pass never populates
  the pass cache: every idle re-runs the gate, at full gate cost, so
  continuous proof replaces one-time acceptance. `advisory`/`off` never
  consult the baseline at all.

## Blocked-output findings

Every non-pass completion summary ends with a `Findings (N blocking):`
trailer: one row per blocking reason, capped at ten rows with an overflow
line, plus a `Rerun:` line for the single-failure case. It rides every
surface that reports the verdict — idle blocks, `/df-verify`, TUI toasts,
and stand-down summaries — so the extraction reads the same everywhere.

Row tags name the blocking layer:

- `- [gate] <step> <outcome>` — a failed gate step (`failed (exit N)`,
  `failed (killed by SIGTERM — no completed run)`, `timed out`,
  `no result`). Per-file lint steps render as `lint:<file>`,
  so the blame is file-scoped without opening the log.
- `- [review] artifact <state>` — the unmet review duty, plus uncovered
  files when the artifact exists but misses changes.
- `- [preflight] <task> not recorded` — one row per open pre-flight task.
- `- [weakened] <description>` — one row per mid-session contract
  weakening.

When the reasons exceed the row budget, the block shows the first rows
and a `- +M more (see full text above)` line — the full text is always
above the trailer, so nothing is hidden, only compacted. A trailing
`Rerun: <command>` names the exact command to re-run when the gate alone
is the reason, exactly one step failed, and that step ran a concrete
command; multi-failure and review/preflight/weakened blocks carry no
rerun line (re-running one thing would be a guess). The budget is tunable
via `gate.findings_budget` (default 10); see the
[configuration reference](configuration.md).

## Secrets

Guardrails block secret *writes* — `.env`, key files, and your own globs via
protected paths — before the edit lands. They deliberately do not scrub secrets
out of tool outputs or model context: that would rewrite the evidence the gate
judges (see [Principles](../../README.md#principles)). Secret handling is a
dedicated toolset, not a guardrail feature.

Recommended: run [gitleaks](https://github.com/gitleaks/gitleaks) at the commit
boundary. With the plugin's pre-commit delegation enabled (`precommit: auto`),
the gitleaks pre-commit hook runs on changed files and secrets never enter the
repo — while the model keeps reasoning from verbatim output and nothing in the
loop needs a bypass. See the gitleaks README for the hook setup.

For the model-visible layer, dedicated plugins exist under names like
`opencode-secrets-protect`, `opencode-varlock`, and `opencode-secret-redactor` —
mentioned, not endorsed: runtime redaction is the approach above we deliberately
do not take.

## Common limits

- **Completion enforcement is bounded.** Failure work continues only inside
  `gate.max_blocks`; stand-down is loud, and the user can always close the
  session. The exact continuation mechanism is adapter-specific.
- **Zero progress stops spending budget.** Three consecutive blocked
  evaluations with the identical failure and no new edits stand down early
  instead of burning the rest of `gate.max_blocks`. Any new edit or changed
  failure resets the streak; a PASS clears it.
- **Pre-edit denials are different.** Pre-flight and guardrail denials stop the
  edit before it lands; they are not bounded continuations.
- **Cancellation is not a verdict.** Aborted automatic evaluations do not
  advance block/no-progress accounting, clear validated tracker state, populate
  the pass cache, or continue the session. A later live evaluation revalidates.
- **A cached pass never survives a restart.** The gate re-verifies the final
  tree from scratch. Session-scoped ignore patterns also live in process memory
  unless stored explicitly.
- **Formatting and linting are delegated.** The plugin runs the project commands
  you declare; it does not reimplement formatters or linters. Formatting
  ownership and per-edit feedback strength are adapter-specific; see the
  dedicated manuals.
