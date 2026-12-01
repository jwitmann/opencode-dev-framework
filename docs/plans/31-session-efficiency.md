# Plan 31 — Session efficiency: redundant verification and review churn

**Status: proposed (2026-12-01). Not implemented.** Awaiting review (external
model). Slices are ordered cheapest-first; each is independently shippable.
Nothing here weakens the completion gate — every proposal keeps the gate's
independent re-run of the live tree.

## 1. Baseline evidence

Session `5910a8a1` (`operator-memory`, 96 turns, ~22k transcript lines),
audited 2026-12-01 from `~/.dsh/sessions/.../session.v4.jsonl.zstd`:

- **1350 `bash` calls**, of which **~610 are `grep -n` / `sed -n` inspections**
  vs 93 dedicated `grep`-tool + 16 `glob` calls. Shell used as a file reader.
- **~200 verify-ish runs.** Worst case `t66`: ~40× `bun run check packages/pi`
  in one turn, including `| tail` / `| head` / `| grep` triple-runs of the
  same gate and `> /dev/null; echo EXIT=$?` followed by a second full run to
  view errors. `t4`: 4 failed markdownlint invocations before reading
  `package.json` for the real command.
- **1005 edits**, concentrated (`checkpoint-map.ts` 43×, `pi/src/index.ts`
  62× total) — tiny-edit → full-gate → tiny-edit loop.
- **457 reads** with hot-file re-reads (`context-handler.ts` 22×).
- **35 writes to `.dev-framework/review.md`** (the gate's freshness rule
  firing per commit).
- **No "tested docs" waste found**: docs-only turns (`t19/t25/t32–34/t36/t63`)
  correctly ran `lint:md` only.

Conclusion: the waste is agent habit (redundant full gates, shell-as-reader),
not missing framework features. The gate's own cost is fixed; all savings
come from fewer self-inflicted reruns.

## 2. Already landed (wording, not mechanism)

- `8d40884`: verify ladder + inspect guidance in `rules/30-testing-discipline.md`
  and `AGENTS.md` (narrowest check → one full gate run per batch to a log,
  `grep` the log; docs-only → `lint:md` only; inspect with `grep`/`read`).
- `bb91eef`: review-artifact skeleton in `rules/40-delegation.md` (Scope naming
  every file / battery ledger / Verification), making small reviews
  legitimately short.

Expected effect: less improvisation, cheaper review passes. Limits: text
steers, it doesn't enforce; a session under pressure still thrashes; the
gate's own suite cost is untouched.

## 3. Proposal A — tree-hash gate cache (recommended if wording is not enough)

**Idea.** Memoize PASS results keyed on everything that determines the
outcome. Same tree + same config + same commands → same result, so a cache
hit *is* the verification, not a waiver.

- **Key**: hash of tracked-worktree content + gate config (resolved commands,
  profiles, ignores) + command versions worth pinning. Any product edit
  changes the hash → automatic miss → full run.
- **Hit behavior**: report cached PASS with provenance
  (`cached PASS, tree <sha> verified at <time>`), still subject to the review
  freshness rule — the cache covers *commands*, never the *review artifact*.
- **Miss behavior**: run the full gate, store PASS only (never cache FAIL —
  failures must always re-run live so fixes are observed, not assumed).
- **Scope**: session in-memory first (no cross-session invalidation to get
  wrong); disk persistence only as a later slice with explicit invalidation
  rules.

**Why it fits this project.** The house rule is "no mechanisms that need an
escape hatch — only improvements that are unconditionally good." A hash-keyed
PASS cache qualifies: it cannot turn FAIL into PASS, and stale-PASS-by-
construction is impossible (hash equality *means* the identical tree). It
removes the `t66` waste even when the agent ignores the ladder wording.

**Edge cases that must be handled, not hand-waved:**

1. **Out-of-tree test state.** `t16` showed deepseek failures from stale
   `/tmp/vcc-brain-dsh-test-state/...` — tests whose outcome depends on files
   outside the worktree. The hash must either cover declared state dirs or
   the cache must be bypassed for suites that touch out-of-tree state.
   Wrong choice here converts flakes into false PASSes.
2. **Untracked files.** `git status` untracked-but-unignored files
   (e.g. new test files not yet `git add`ed) must be in the hash, or the
   cache blesses a tree the hash doesn't describe.
3. **Environment.** If gate commands depend on env (model IDs, API keys,
   `--model` flags), material env inputs join the key or the cache is
   session-scoped only (same process env for the session lifetime — one
   reason to start in-memory).
4. **Time-dependent tests.** Suites with wall-clock / flaky behavior must
   never be served from cache on the *completion* path — or equivalently,
   only cache the deterministic static subset (typecheck, lint, format) and
   always run tests live. Conservative slice: cache static checks first,
   tests stay live until flakiness data justifies more.

## 4. Proposal B — changed-file-scoped verify

**Idea.** A `df verify --scoped` (or equivalent) that maps `git status` →
affected packages and runs only those, reserving the full matrix for
pre-finish. Less compute per iteration by construction rather than by
discipline.

- **Risk**: cross-package effects missed by the mapping (the exact thing the
  full gate catches). **Mitigation**: scoped runs are explicitly
  non-conclusive; the completion gate's full run remains the only PASS that
  counts at the boundary. This makes B a speed aid, never a verdict change.
- B composes with A: scoped results are cacheable under the same hash rule.

## 5. Proposal C — review prefill on block

**Idea.** When the gate blocks on review freshness, it composes the §2
skeleton with **Scope pre-filled** from the changed-file list; the agent
fills battery + verification. Removes the blank-page tax that makes rewrites
feel expensive, and makes unnamed files structurally visible at creation
time rather than at the next block.

## 6. Rejected — addendum / "covers up to `<sha>`" reviews

Considered and rejected (discussed 2026-12-01): let intermediate commits
append "covers up to `<sha>`" instead of rewriting fresh.

- **For**: legitimizes the addendum pattern agents already reach for;
  small deltas genuinely add no new surface.
- **Against**: moves the trust boundary from "agent re-proves coverage" to
  "agent self-certifies the delta; gate trusts or re-checks." Gate-side
  acceptance needs new validation logic (is the sha an ancestor of HEAD?
  does the diff contain only covered paths? — itself a review judgment),
  i.e. new mechanism, new bypass surface, new maintenance. SHAs rot under
  amend/rebase/squash and concurrent sessions; addenda invite rubber-stamping
  ("covers up to X, no new surface" × every commit); audit value degrades
  into sha-chain archaeology.
- **Cheaper substitute already landed**: the §2 skeleton makes a fresh
  rewrite ~15 lines for small changes, and the gate already says not to
  re-run specialists whose scope hasn't changed — enforcing that line
  recovers most of the cost with zero rule change.

## 7. Measurement plan (decides whether A–C get built)

- **Baseline** (this session): 1350 bash / ~200 verify-ish runs / 1005 edits /
  457 reads / 35 review writes.
- **Method**: same three counts on the next comparable multi-turn session
  (plus a `bash grep/sed` vs dedicated-tool split).
- **Decision rule**: if full-`check` runs approach one-per-batch and
  shell-inspects drop toward dedicated tools, wording won — defer A–C. If
  thrash persists, build **A first** (only proposal that works when the agent
  ignores advice), then B, then C.
