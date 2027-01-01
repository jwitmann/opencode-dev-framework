# 54 — DSH session efficiency audit and candidate improvements

**Kind:** thinking/direction plan. **Status:** PROPOSAL (discussion draft, 2026-12-28; several items subsequently decided or implemented — see the status map at the end of this file rather than treating every item as still open).

## Purpose and scope

Capture the concrete DSH inefficiencies and improvement candidates found by inspecting recent local DSH session transcripts, so we can discuss which (if any) to act on and where each fix belongs. This document is **not** an implementation plan; items below stay options until explicitly approved.

**Explicitly excluded:** the reasoning-effort suggestion (#6 from the in-chat readout). The user ruled it irrelevant on 2026-12-28 and it is intentionally omitted from the candidates.

### Evidence base and verification provenance

- **Source corpus:** `/home/jerome/.dsh/sessions/*/*/session.v4.jsonl.zstd` — decompressed and parsed directly (event-level JSONL), not sampled via keyword search.
- **Sample:** all 85 session transcripts active between 2026-12-24 and 2026-12-28: 25 root sessions (`delegationDepth: 0`) and 60 depth-1 subagent sessions (`delegationDepth: 1`), ~4,750 tool calls across the corpus (3,754 in root sessions).
- **Versions at observation time (checked 2026-12-28):**
  - DSH CLI on this box: `0.4.0-rc.1` (`dsh --version`). The Dec 24–28 window straddles the 2026-12-27 upgrade from `0.3.0-rc.2` to `0.4.0-rc.1`; findings about DSH host behavior may therefore mix the two releases and would benefit from a quick post-upgrade-only re-check before host changes.
  - Installed `dsh-compaction-vcc`: `2.0.1` (`/home/jerome/.dsh/profiles/dsh-tui/node_modules/dsh-compaction-vcc/package.json`).
  - This repo at audit time: commit `08570ea`.
- **Profile config referenced:** `/home/jerome/.dsh/profiles/dsh-tui/cordis.patch.yml` (`contextWindow: 1048576` for `k3.2-flash`, host `compaction-vcc` layer, per-preset `compaction` groups at `thresholdRatio: 0.4`, ODF managed block loading `packages/odf-core/dist/adapters/dsh/index.js`).
- **Existing contracts respected:**
  - `.vcc-brain/specs/dsh-post-execute-reports.md` — **Updated 2027-01-01:** supersedes the earlier `source.kind: user` rule below. Routine pass reports now ride inline on `tool/result` `content` (never `additionalContexts` user messages), still delivered to the model.
  - Standing user rule (private brain instructions): UI presentation may follow OpenCode, features never regress to OpenCode; never drop/gate off DSH's extra capabilities.

---

## 1. Auto-compaction on subagent/terminal turns + nested checkpoint bloat

**Candidate owners:** `dsh-compaction-vcc` (compiler/trigger), DSH profile presets, possibly DSH host compaction wiring.

**Evidence:**

- **Prevalence:** 18 of 25 root sessions had `compaction/start` (45 events total in roots); 38 of 60 depth-1 subagent sessions compacted (41 events; 35 compacted exactly once). Subagent sessions average ~1.5 turns, ~9 steps, and 6.7 minutes wall time.
- **Timing:** median `compaction/summary` lands **65 ms after `turn/end`**. Compaction summaries carry the `自动压缩` label, which `dsh-compaction-vcc/src/region.js:348` emits whenever `sourceCommandId === undefined` (non-`/compact` path). The `compaction/start` markers in the samples inspected had `turn: null` (standalone region compaction rather than a turn-owned compaction).
- **Unused outputs:** in **30 of 83** matched compaction summaries, **zero subsequent `assistant/message` events** exist anywhere later in that session's log (23 of 39 subagent compactions, 7 of 44 root compactions). Roughly **1.1 MB** of checkpoint text was written for those 30 cases with no later model call in the same session log consuming it. Caveat: a later resume into a *new* seeded session would not appear as an assistant message in the old log, so "never consumed in that file" is not proof of zero resume value.
- **Threshold mismatch:** the profile's `thresholdRatio: 0.4` on a 1,048,576-token context window implies ~419k tokens before pressure compaction. Yet sampled compactions fired around ~50k–160k model `totalTokens` with `turn: null` markers. **They are not threshold-pressure compactions, so raising `thresholdRatio` alone will not stop them.**
- **Checkpoint size and nesting:** 83 checkpoint user messages (`source.kind` / text prefix `This is an automatically generated checkpoint`) had mean **78.4 KB**, median **25.4 KB**, and max **547.2 KB**. **30 of 83** contained nested `<compacted-checkpoint>` / repeated checkpoint-header text, i.e. prior checkpoints being compiled into later checkpoints. One sample compressed 2 nodes (~1,842 tokens) into ~1,796 tokens — ~46 tokens saved while appending a ~6.7 KB checkpoint + RECALL guide message.
- **Counterpoint (what works):** when a checkpoint is consumed, context shrinks well. Comparing the last `assistant/message` `totalTokens` before compaction with the first one after, context decreased in **50 of 54** pairs (median delta **−51,116 tokens**). The engine is not broken at compaction; the trigger timing and recursive inclusion are the issue.

**Options to discuss:**

1. **Compiler fix in `dsh-compaction-vcc`:** exclude prior checkpoint wrappers/boilerplate from the compilable span (replace with the existing `[checkpoint N]` marker reference, which the plugin already emits for elided checkpoints). Add a minimum-net-savings guard so tiny spans (~46-token savings) don't generate multi-KB checkpoint wrappers.
2. ~~Preset/profile `auto: false` on `odf-reviewer`~~ — **withdrawn after code trace (2026-12-28):** ODF's `reviewerPresetDefinition()` (`packages/odf-core/src/adapters/dsh/index.ts:939-963`) mounts only FS-read and search tools (no `compaction` plugin at all), yet `odf-reviewer` children logged 11 compactions. Also `dsh-compaction-vcc` `auto: false` (`src/index.js:707-716`) only unregisters `agent/pre-step` pressure and `agent/request-finish` overflow listeners — it does **not** gate `compactNow`. And manual edits inside the generated `vcc-presets` block get rewritten by `sync-vcc-preset.mjs` (lines 83-87).
3. **Trace the TUI `compact` action caller (read-only, prerequisite):** verified so far — `turn: null` markers (`region.js:199-203`) come only from `compactNow` (`index.js:959-966`, `owner: null`), which bypasses `thresholdTokens` and `auto`. `compactNow` was called with `sourceCommandId === undefined` (producing the misleading `自动压缩` label) from TUI's `createManualCompaction` (`@deepseek-harness-tui/dsh-tui/lib/bundle/chunks/extensions-WQIDLCQW.js:2977`, exposed as `channel.actions.compact`), whereas host `/compact` `command/run` fired only 9 times vs 83 compactions. Still unknown: which TUI action caller / keybind / external hook invokes `channel.actions.compact` ~65 ms after `turn/end` (and on subagent sessions). Do not touch `auto` until that caller is known, since disabling `auto` on host `compaction-vcc` would turn off real root-session pressure/overflow protection while leaving `compactNow` untouched.

**Open questions:**

- Which caller invokes TUI `channel.actions.compact` without a `sourceCommandId` after `turn/end`? That decides whether a TUI setting or plugin hook is the right lever.
- Do we ever resume compacted child sessions via new seeded sessions? That decides whether end-of-child compaction is ever valuable.

---

## 2. Overlapping review loops and subagent fan-out

**Candidate owners:** ODF DSH adapter (`packages/odf-core/src/adapters/dsh/index.ts`), ODF constitution templates (`rules/40-delegation.md`, skills).

**Evidence:**

- **60 depth-1 sessions came from only 10 parent sessions** (average 6 per parent; max 10).
- Two flavors ran:
  - **44** generic `standard`-preset subagents launched by the lead via the `subagent` tool, with prompt text carrying inline YAML (`mode: subagent`, `permissions: deny` on edit tools) — read-only behavior enforced by prompt instruction rather than the specialist preset.
  - **16** `odf-reviewer` preset children auto-dispatched by ODF's DSH adapter at review-blocks.
  - **4 of the 10 parents ran both flavors** on the same general review duty.
- **Runtimes and waiting:** child wall spans averaged **6.7 min** (max **78.5 min**). One parent (`31a64168`) had 4 children summing to **313 child-minutes**. The lead made **77 `wait_agent` calls** totaling **~21.2 minutes** of blocking wait (mean 16.5s, max 2.5 min).
- Context from `.vcc-brain/guides/dsh-0.4-alpha1-watch.md`: on DSH `0.4.0-rc.4+`, `dsh-tool-subagent` dropped `outputSchema`; ODF reviewers run without it and return text findings via `startActivation`, which reduces structured-result guarantees.

**Options to discuss:**

1. **Expose auto-dispatch receipts to the lead (ODF DSH adapter):** when the adapter dispatches `pattern-guardian`, `style-enforcer`, or `code-reviewer` at review-blocks, include their names, session IDs, and target diff hash in the review feedback / roster so the lead tracks those receipts instead of spawning a duplicate manual battery. (Matches the "Background delegation receipts" rule in `40-delegation`.)
2. **Diff-hash memoization of review dispatch:** skip dispatching specialist child sessions when the tracked diff content hash is unchanged from a review battery already run in this session; report the prior findings plus freshness note instead. Prevents fan-out loops while the lead tweaks unrelated files or waits on a review.
3. **Route lead-initiated reviewers through the reviewer preset:** if the lead still delegates reviewers itself, prefer the `odf-reviewer` preset (hard preset permissions) over generic `standard` with prompt-level YAML denies. Requires checking what tool surface/prompt ODF's dispatch injects vs what the lead passes to `subagent`.
4. **Single owner rule in constitution:** clarify in `rules/40-delegation.md` whether DSH lead sessions should delegate review specialists manually at all when DSH auto-dispatch is active, or only fill gaps reported missing from the auto battery.

**Investigation findings (2026-12-28, read-only code + transcript trace — supersedes the open question below):**

1. **Manual and auto-dispatch are both triggered by conflicting duties, and mostly on different passes:**
   - ODF DSH auto-dispatch (`src/adapters/dsh/index.ts:2168-2253`) fires **only on a turn-stopping review-block** (`reason === "review"`, standard/strict, non-docs-only scope), spawning up to 3 children (`pattern-guardian`, `style-enforcer`, `code-reviewer`) labeled `odf specialist review (<kind>)` with the `odf-reviewer` preset.
   - In the recent transcripts (parents `008b4d44`, `f3645210`, `b2dce981`, `cde893f7`), most manual `subagent` calls happened on *new* diffs during `40-delegation` step 3–4 cadence ("after a batch of edits" / "before declaring done") or `peer-review` skill step 2 (`.dsh/skills/peer-review/SKILL.md:44-46`: *"Delegate each as a subagent"*), which contradict the harness note in `40-delegation.md:11-16` telling DSH leads to expect adapter dispatch. The model follows `peer-review` / cadence first; a subsequent post-review edit (often `.vcc-brain/` notes) then stales `review.md` and hits the review-block, which fires a *second* ODF battery.
   - **Why manual batteries land on `standard` preset with inline YAML:** the DSH `subagent` tool schema has **no `agentPreset` parameter** (only `description`, `name`, `prompt`, `provider`, `model`, `reasoning_effort`), so a lead delegating via `subagent` cannot select `odf-reviewer` and hand-writes prompt-level read-only YAML instead.
2. **Auto-dispatch is fire-and-forget on timing, with delayed/redundant feedback folding:**
   - `startActivation` returns immediately (`delivery: "parent"`, `dsh/index.ts:1461-1471`); ODF **immediately steers** the lead (`Specialist review dispatched (...): their completion notices will arrive shortly — incorporate their findings...`, lines 2248-2251) **without waiting** for child results.
   - In parent `f3645210` the lead edited `.dev-framework/review.md` (including battery rows) **15.5s and 27.1s after** the ODF children spawned — long before the ~6-minute child reviews could finish.
   - ODF also collects `SPECIALIST_NOTICE_RE` completions into `specialistFindings` and folds them into a steer **only on a subsequent gate block** (`index.ts:1867-1903`, `2147-2153`). Across all non-checkpoint transcripts in the Dec 24–28 window, `Specialist review dispatched (` steers appeared **6 times (4 sessions)** but `Specialist findings (incorporate...):` folded steers appeared only **2 times (2 sessions)**. (Findings do still arrive natively in the lead's context via `Background subagent <name> finished ... Its closing message:` user messages — so the secondary fold mostly re-injects or misses, and contributes to repeated stale-review re-blocks.)
3. **Some auto-dispatches were wasted on bogus literal `$T`/`$DEST` tracker paths:**
   - `cde893f7` block 1 triggered ODF dispatch over changed files `$DEST/bun-cache`, `$DEST/project`, `$T/package.json`, etc., and ODF's specialist returned *"N/A: zero product or repository code changes"*.
   - Cause: post-execute tracking adds `extractRedirectTargets(command)` (`index.ts:1659-1687`) straight to `state.tracker` **without rejecting `$VAR/...` shell-variable tokens**. Redirects to `$T/...` are recorded as literal tracker filenames, remain unreviewed by name forever, and cause repeated stale-review blocks (and repeated ODF auto-dispatch on subsequent review blocks until scope signature reuse or diff changes).
   - **Fixed (2026-12-28):** `createChangedFileTracker().add` in `src/core/gate.ts` now rejects a normalized path starting with an unexpanded shell variable (`$VAR`, `${VAR}`, `$1`, `$$`, `$?` — checked on `candidate` after normalization so `./$T/x` cannot slip through) without adding it or bumping generation. Filtering at `tracker.add` rather than `extractRedirectTargets` deliberately leaves `decideShellGuard` (which also consumes `extractRedirectTargets`, `protect.ts:943`) untouched while protecting all three adapters' shared tracker funnel.

**Open questions (remaining after trace):**

- Whether on DSH manual pre-gate `subagent` review batteries should be discouraged in favor of inline review (reserving subagent batteries for ODF auto-dispatch) — vs disabling ODF auto-dispatch once a lead-run battery is recorded in a fresh review artifact. Note `subagent` tool schema cannot currently select `odf-reviewer`.

**Status update (2026-12-28, plan 56):** #1's DSH-only timing race was fixed in ODF (`delivery: "caller"` + awaited `receipt.result` inside `turn-stopping`, findings in the first review-block steer, notice regex scraping retired). #2's preset mismatch is addressed on the profile (`tool-subagent` `allowedAgentPresets` including `"odf-reviewer"`, written by `df install-dsh` `preset-patch` rows since plan 58 — replacing the retired `sync-vcc-preset.mjs` — default `subagent` inheritance unchanged), and #2's double-battery conflict addressed in bundled `40-delegation.md` (three-host harness rule treating manual and auto batteries as alternatives for the same diff) and `peer-review` skill template. Live DSH fold verification is owed in the next real session.

---

## 3. Review-freshness self-staling via `.vcc-brain/` updates

**Status (2026-12-28):** resolved locally in this repo via **1A + 1B**, with no ODF product-code change and no new config keys:

- **1A (config):** `.dev-framework.yml` adds `gate.ignore: [".vcc-brain/**"]` — an existing `config.gate.ignore` setting applied by `filterGateIgnored` before gate discovery and review coverage (`harness.ts:564-575, 1516-1534`). Per-edit lint checks top-level `config.exclude` (`lint.ts:121`), not `gate.ignore`, and `commands.lint` covers only `.ts`/`.tsx` anyway; whole-tree `lint:md` acceptance still checks `.vcc-brain/*.md` on any batch with non-ignored changes. Accepted trade-off: a `.vcc-brain`-only batch looks unchanged under `skip_unchanged` and skips gate-run `lint:md` (run `lint:md` manually on brain-only batches).
- **1B (ordering):** standing rule in `AGENTS.md` (`### Do`) and `.vcc-brain/vcc-brain.md` to update Brain/plan notes **before** writing `review.md` and running the final review battery / verify.
- No `.vcc-brain` hardcoding added to ODF code (respects the no-domain-rules rule); `review.exclude` and narrow freshness carve-outs below were **declined** for local use.

**Original candidate owner (superseded for local fix):** ODF core (`review.ts` / `gate.ts` freshness check, `config.ts` if adding an option) plus `rules/40-delegation.md` ordering.

**Evidence:**

- **17 of 25 root sessions** hit ODF completion-gate blocks; the most repeated failure mode was a substantive review artifact reported as stale.
- In the parsed gate-block `user/message` texts containing `Not mentioned:`, **`.vcc-brain/index/index.md` was named 16 times**, alongside other `.vcc-brain/` files (`.vcc-brain/catalog.md`, `.vcc-brain/specs/...`) and ordinary product files (`.gitignore`, `cmd/animerss/main.go`, `go.mod`, etc.).
- **Mechanism:** VCC Brain's tenets instruct the agent to update the Brain as part of finishing, and ODF tells the agent to write `review.md` fresh for this session's changes. The agent writes `review.md`, then updates `.vcc-brain/index/index.md` or `catalog.md`, mutating the working tree after the review snapshot. On the next stop attempt, plan 52's content-identity freshness sees uncovered new/changed paths and blocks.

**Options to discuss:**

1. **Instruction ordering only (lowest mechanism risk, not hard-enforced):** in `rules/30-testing-discipline.md` / `rules/40-delegation.md`, state explicitly: perform all Brain/memory and doc updates **before** writing `review.md` and running the final review pass; after `review.md` is written, touch nothing else. Cheap to ship, still relies on model compliance.
2. **Config-driven review exclusion (`review.exclude` or reusing an existing ignore setting if one exists):** allow excluding `.vcc-brain/` from "must be named in review.md" coverage. Constraint: per ODF philosophy (project's declared duties, opt-in/inert by default), make any path exclusion explicit in config rather than silently hardcoding `.vcc-brain/` for all users — or scope default handling carefully.
3. **Narrow brain-only freshness carve-out:** distinguish changes to `.vcc-brain/**` *after* a fresh review from changes to product/source files — i.e. keep freshness invalidation for product code, never ignore source changes just because a Brain file also changed. Needs careful spec wording against `docs/plans/52-content-identity-review-freshness.md` so it cannot hide product edits.

**Open questions:**

- Should Brain edits be excluded from *coverage mentions* only, or from *freshness invalidation* entirely? (Excluding from mention-checking while still requiring freshness timestamp/content identity to cover Brain changes would not fix this failure mode.)

---

## 4. Repeated `dev_framework_verify` runs on unchanged trees

**Candidate owners:** ODF `dev_framework_verify` tool implementation (`packages/odf-core/src/core/commands.ts` / adapter tool wrapper) and constitution wording.

**Evidence:**

- `dev_framework_verify` was called **112 times across 18 sessions** (one session called it **27 times**, another 15).
- Per-call duration (paired `tool/call` → `tool/result` timestamps): mean **23.7s**, median **8.7s**, max **300.4s** — roughly **44 minutes** of cumulative tool wall time across those 112 calls.
- **15 calls** executed with **no intervening `edit`, `write`, or `apply_patch` tool calls** since the previous `dev_framework_verify` call in the same session.
- Each call runs the full project verification contract (typecheck, all tests, lint/changed-file checks, review checks), and DSH's automatic `agent/turn-stopping` gate then runs the same duties again at stop time.
- Prompt incentive: the bundled `/df-goal` guidance in `40-delegation` says a `dev_framework_verify` FAIL is a verdict and never to declare a plan met without a tool-result PASS, which encourages models to poll `dev_framework_verify` mid-turn after incremental or even doc-only steps.

**Options to discuss:**

1. **Content-fingerprint memoization inside `dev_framework_verify` (best leverage, keeps safety):**
   - Compute an exact content hash over every input the gate verdict depends on: all tracked modified/added files, untracked non-ignored files (excluding `.dev-framework/` state), and gate config files.
   - If the fingerprint matches the last completed `dev_framework_verify` run in this project/session, return that result immediately labeled `CACHED (unchanged since <time>)`, preserving PASS or FAIL verbatim.
   - If fingerprint computation fails or is incomplete, **do not cache or return cached** — run the real commands (consistent with the rule that correctness prevails and budgets never manufacture passes). Never turn a cached FAIL into a pass, and never memoize past an actual edit.
2. **Prompt adjustment:** soften/clarify `40-delegation` so agents run `dev_framework_verify` once after finishing a batch (or rely on `turn-stopping`), rather than repeatedly mid-batch or after doc-only edits.

**Open questions:**

- Fingerprint coverage must match what the gate's commands can read. If project tests read external/generated fixtures outside tracked + untracked paths, memoization could miss an input change. Scoping the cache to within a single session and including gate env/config mitigates most of this — decide whether the extra complexity is worth it vs prompt-only nudge.

**Decision (2026-12-28): resolved by `docs/plans/55-verify-cache-write-through.md` (APPROVED).**
Option 1 above (memoizing/replaying PASS inside `dev_framework_verify`) was **rejected** on correctness grounds: an explicit verification tool must always run live commands and return real executed steps, and the shared cache fingerprint cannot cover external services, environment, or flaky tests. Also rejected was Option A from the design discussion (cache-hit-by-default with a `fresh` flag) and adding `reviewFirst`/`failureMemo` to manual verify. Chosen **B′ write-through**: `dev_framework_verify` (and `/df-verify` when a live session state exists) always executes the full gate live and never reads `passCache`, but writes a clean, stable PASS into the session's existing `passCache` so the immediately following automatic turn-stopping gate can reuse it on an unchanged content fingerprint. Prompt changes to `40-delegation`/`goal.ts` were left untouched.

---

## 5. Sandbox `allowed-once` escalation loops and `plugin_manager` over-permission

**Candidate owners:** user DSH profile / session sandbox policy, DSH `plugin_manager` tool policy (host or plugin layer).

**Evidence:**

- **72 `approval/asked` events** concentrated in 8 sessions. Pairing with decisions showed outcomes dominated by `allowed-once`.
- Breakdown by tool/reason prefix:
  - **57 sandbox escalations to `danger-full-access`:** 38 `bash`, 18 `write`, 1 `edit`.
  - **`plugin_manager` (15 total):** 4 `list_plugins`, 2 `list_bundles`, 5 `install_bundle`, and 4 other `plugin_manager` calls. Per the tool's own contract, *every* `plugin_manager` action — including read-only `list_plugins` / `list_bundles` — requires `danger-full-access` or per-call approval.
- Genuine user message in this corpus explicitly asking for relief: *"can we do soemthing about the sandbox? some config to allow some folder ?"*
- `plugin_manager` `list_*` payloads also appeared in the largest tool results: ~44 KB and ~50 KB JSON outputs (near the ~50 KB tool-result truncation ceiling), risking clipped catalogs and extra calls to re-fetch subsets.

**Options to discuss:**

1. **Do NOT add cross-repo project folders to global `additionalWritableRoots` (user rejected 2026-12-28).** `sandbox-policy` config `additionalWritableRoots` is a single profile-wide list appended for every Session on that profile (`dsh-sandbox-policy/lib/index.js:178-188`), so listing `~/operator-memory` or `~/dsh-compaction-vcc` there would permanently let sessions in unrelated repos write into them. For cross-repo handoffs, either keep per-call escalation (the boundary working as intended) or do the work in a session rooted in the target repo.
   - **Correct built-in mechanism for multi-folder writable scope — Workspace Environments:** DSH `0.4.0-rc.1` already grants extra writable directories per-session, not per-profile, via `sandboxPolicy.registerWritableRoot(session, directory)` (disposable Cordis effect, one live `Session` only; runtime-only, re-registered as turns start) from `dsh-session-environment` following the Workspace's environment resources (`dsh-workspace` README: `environments.setResources(project.defaultEnvironmentId, [...])`; new resources apply to following Sessions on their next turn). At TUI launch, `DSH_TUI_EXTRA_WORKSPACES` accepts a **JSON array of directory strings** (e.g. `DSH_TUI_EXTRA_WORKSPACES='["/path/a","/path/b"]'`) and syncs them as extra resources of that launch workspace (`dsh-tui/lib/bundle/dsh-adapter/plugin.js`, parser `parseWorkspaceExtraDirectories` in `chunk-XYWX4O2O.js`). Web's Edit workspace dialog also calls `setResources`. Note: adding a second *repo* to a workspace environment still intentionally grants write access to it **for sessions of that workspace** — use it deliberately per project, never for unrelated repos.
   - **Optional global runtime-only root (non-repo):** `~/.local/share/opencode` caused repeated `bash` escalations because OpenCode CLI probes write logs/session storage there. Adding only that shared tool-state dir to `additionalWritableRoots` is defensible if OpenCode probes are frequent; caveat: `~/.local/share/opencode` may also hold `auth.json`, so sandboxed processes in every workspace could overwrite it. Never whitelist `~/.dsh` broadly (contains `.credentials.yaml`).
2. **Withdrawn — `plugin_manager` read-only tier (user judged `danger-full-access` normal, 2026-12-28).** Source check (`dsh-plugin-manager/src/tools.ts:104-112`) confirmed `approveEscalation` runs unconditionally before `switch (args.action)` by design: one auditable policy for a privileged-preset tool whose mutations run Host code in-process outside the sandbox, stated explicitly in the tool description on every call. Only ~10 `list_*` prompts appeared across 85 sessions (only in plugin-management work). Leave as-is. Optional small DSH output-trim idea (pagination/trimming ~50 KB `list_*` JSON) remains unrequested and untouched.

---

## 6. Secondary: bash-heavy file reading and oversized tool outputs

**Candidate owners:** DSH tool ergonomics (`grep` on minified files / output budgets), agent workspace instructions (habit).

**Evidence:**

- Root sessions made **1,832 `bash` calls vs 548 `read` and 162 `grep` calls**.
- Of root bash commands, **~61% contained pipes**, **~1,240 contained `cat`/`sed`/`head`/`tail`**, and **~785 contained `grep`/`rg`** — despite workspace rules (AGENTS.md / constitution `30-testing-discipline`) instructing dedicated `grep`/`read` tools and warning about pipe exit codes.
- Tool-result character volume: `bash` **~7.35 MB**, `read` **~6.1 MB**, `grep` **~1.1 MB**. Results exceeding 30,000 chars: **36 bash, 28 read, 9 grep, 2 plugin_manager** (plus 5 `web_fetch` and 2 `vcc-brain-recall-session`). Several cluster near ~49.9k chars — single-line minified JS bundle chunks, large grep hits on `cordis.patch.yml` (43 KB result with only 30–222 matches), and 50 KB `plugin_manager` JSON.
- **Fair explanation for part of it:** DSH's installed packages ship large single-line minified bundles under `lib/bundle/chunks/*.js`. A line-based `read` returns the whole line (one giant line), so `bash` substring extraction becomes attractive when investigating DSH internals.

**Options to discuss:**

- **DSH `grep` / `read` ergonomics:** support column/context-character windows around matches for minified lines, and per-result byte summaries (head + key matches + omitted byte count) so agents don't pull 50 KB blobs into recent context.
- **Workspace habit nudge:** keep reminding to prefer `grep`/`read` for source text (saves context and avoids pipeline exit-code masking), without banning bash for genuinely binary/minified/log-decompression tasks.

---

## Checked and cleared: ODF post-execute pass reports

This was investigated as a suspected context-bloat source and **cleared as a model-context problem**:

- Filtering strictly to fresh `user/message` events (`source.kind === "user"`, text starting with `[odf post-execute]`) yielded **368 messages totaling ~38 KB** — mean **106 chars**, median **102 chars**, zero duplicate "passed for" lines inside the same message. (Earlier larger numbers were an artifact of compaction checkpoints quoting historical `[odf post-execute]` text inside 195 KB checkpoint messages.)
- The large majority ride inside an already-open tool-loop turn; only a small minority (22 in the broader substring count) landed after a tool-less assistant message or outside an open turn.
- **Standing rule (2026-12-28, superseded 2027-01-01):** previously `source.kind: user` was kept by user decision and only TUI folding was acceptable. On **2027-01-01** the user approved **Option 1**: pass reports still reach the model on every edit (never dropped/suppressed), but now append **inline to that edit's `tool/result` `content`** instead of `additionalContexts` `user/message` entries — because session `ba7ae73c-98e1-402e-a5f2-dcb66de3abf2` showed DSH batches those `additionalContexts` into end-of-step bursts of identical `source.kind: "user"` user bubbles/turns (132 pass user messages in that session, 8 all-identical bursts). See `docs/plans/08-notes.md` ("DSH post-execute pass reports ride inline on `tool/result` content") and `.vcc-brain/specs/dsh-post-execute-reports.md`.

---

## Where each piece of work would live (summary map)

| Item | ODF repo | DSH profile (`cordis.patch.yml`) | `dsh-compaction-vcc` repo | DSH host / TUI |
|---|---|---|---|---|
| 1. Compaction trigger/nesting | Local handoff written at gitignored `.dev-framework/handoff-dsh-compaction-vcc.md` | `auto` left on deliberately (compactions were `compactNow`, not pressure) | **Open:** per-compiler dedupe/nesting + min-savings guard (handoff not yet executed in that repo) | **Open:** trace TUI `channel.actions.compact` caller firing ~65 ms after `turn/end` |
| 2. Duplicate review fan-out | **Implemented:** plan 56 (`7838a32` synchronous `delivery: "caller"` fold into first review-block steer; `40-delegation` + `peer-review` template ownership rules) + `ba99e94` per-kind fallback briefs and `(session <childId>)` tags; `$VAR` tracker guard `8d6c120` | **Applied** (`df install-dsh` managed `preset-patch` rows in `cordis.patch.yml`, plan 58; `sync-vcc-preset.mjs` retired): `tool-subagent` `allowedAgentPresets` includes `'odf-reviewer'` (live-verified) | — | — |
| 3. Brain edits staling review | 1B ordering rule in `AGENTS.md` (`d1b98d5`) | Local `.dev-framework.yml` (gitignored): 1A `gate.ignore: [".vcc-brain/**"]` (live in this repo only; `exclude` untouched) | — | — |
| 4. Redundant `dev_framework_verify` | **Implemented plan 55 B′** (`651bf97`): manual verify always runs live; clean pass written into idle `passCache` so turn-stopping reuses it. Option A cached manual replay **rejected** (correctness first). | — | — | — |
| 5. Sandbox & plugin approvals | `$VAR` redirect tracking fix landed in `8d6c120` (phantom tracker paths) | `~/.local/share/opencode` added to `additionalWritableRoots` by user 2026-12-28 (hot-reloaded); cross-repo paths kept out per user decision | — | `plugin_manager` uniform `danger-full-access` **kept as-is** (recommendation withdrawn) |
| 6. Bash / big tool outputs | (light prompt reminder already present) | — | — | `grep` char-context, byte-budget summaries |
| Cleared: post-execute reports | **Implemented 2027-01-01 (user-approved Option 1):** reports moved from `additionalContexts` (`source.kind: user`) to inline `tool/result` `content` (`appendPostExecuteReports`), model still receives every report 1:1; no chat user bubbles | — | — | TUI-only folding (superseded for ODF reports — no `user/message` rows emitted anymore) |

## Remaining open items (post-decision state as of 2026-12-28)

1. **§1 compaction work (external to this repo):** execute `.dev-framework/handoff-dsh-compaction-vcc.md` in a session rooted in `dsh-compaction-vcc` (compiler prior-checkpoint full-body re-ingestion + `compactNow` min-net-savings guard), and separately trace the TUI `channel.actions.compact` caller that invokes `compactNow` right after `turn/end`. Never paper over it with `auto: false` (would disable real pressure protection and leave `compactNow` running).
2. **§6 optional DSH tool ergonomics:** long-line context snippets / byte-budgeted previews for grep and large outputs. Low priority, unrequested.
3. **Publishing / local refresh outside this checkout:** all ODF commits are local only (nothing pushed/released). New `dsh-tui` sessions pick up local `dist/` and profile config automatically; other projects' scaffolded `peer-review` skills update via `df-update` / `/df-update`, and npm consumers need a release. Live DSH PTY probe recipe is saved in `.vcc-brain/guides/dsh-tui-live-probe.md`.
