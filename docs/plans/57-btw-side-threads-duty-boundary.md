# 57 — OpenCode `/btw` side threads: duty-boundary design

**Kind:** thinking/direction plan. **Status:** PROPOSAL (design prepared 2026-12-29 at user request; user explicitly deferred all code changes — "i dont want to touch code yet, I want to prepare the right design to deal with it"). Do not implement from this document without promoting it to APPROVED with user sign-off.

## Purpose and decision summary

**Correction 2026-12-29 (after user catch "the command already exists (/btw)"):** `/btw` the **command and one-shot Q&A feature already ships in published v2.6.7** (and is installed and runnable today). Commit `7fafc0befc` did **not** invent `/btw` — its title is `turn /btw into side threads you can follow up in`; it added a **second, persistent session-backed side-thread mechanism** (`Session.createSide`) alongside the existing one-shot `session.generate` path. These two mechanisms have **different ODF blast radii**, detailed in the next section.

- **Mechanism 1 (live today on v2.6.7): one-shot `/btw` via `session.generate`** runs on the **main session's own `sessionID`**. It creates no child/side session and fires no gate — so `isChild` and the 4 duty sites are **not** involved. Its one live ODF interaction was that ODF's `session.hook("generate", ...)` injected the full constitution into `/btw`'s system prompt — **fixed on 2026-12-29** (see section "Mechanism 1 — live v2.6.7 blast radius and fix").
- **Mechanism 2 (post-v2.6.7 `dev` only): persistent side-thread sessions via `Session.createSide`** (landed in `7fafc0befc`, after release commit `6ad66a71a2`) create separate session rows that:

- have `parentID: undefined` and `fork: { sessionID: <main session>, boundary }` on `Session.Info`, and
- cannot edit files (`SessionSide.refused` blocks `edit` and non-`explore` subagents) or own a review artifact.

The rest of this document designs the duty boundary for **Mechanism 2** (Mechanism 1's fix is already implemented above and no longer part of the pending proposal):

1. **Exclude Mechanism 2 persistent side threads from ODF's *duty ownership* only**: completion-gate execution (`experimental.idle` hook and idle event net) and review-artifact ownership (`childArtifactDenial` at both the permission hook and `tool.execute.before`).
2. **Do NOT exclude `/btw` from guardrails or existing hooks that do not check `isChild`**: protected-path/dangerous-command checks, constitution context injection, and pre-flight stay untouched (they already apply to child subagents).
3. **Do NOT exempt editable manual forks by proxy**: `session.fork()` branches also carry `Info.fork`, but they CAN edit files. Excluding all `Info.fork` sessions via `parentID ?? fork.sessionID` (rejected Option A) would exempt real code edits from the gate.
4. **Loop-integrity invariant justifying the exclusion**: a `/btw` thread cannot produce an unreviewed code edit. Its only paths to code change are the host's `handoff` tool (user-approved handoff into the main session, which is duty-bound and gated) or the user editing in another session. If upstream ever relaxes `SessionSide.refused` for `/btw`, this exclusion's precondition is invalidated and must be revisited.
5. **Fail closed toward duty, never toward exemption**: any unknown, missing API, or lookup failure on side status resolves to `isChild: false` (duty-bound top-level, today's behavior) and is **not** cached as a positive exemption — mirroring `resolveChildSession`'s existing fail-closed-to-top-level contract.

## Two distinct `/btw` mechanisms (verified 2026-12-29)

| | Mechanism 1 — classic one-shot `/btw` | Mechanism 2 — persistent side-thread sessions |
|---|---|---|
| Shipped in published v2.6.7 (`6ad66a71a2`)? | **Yes** — `packages/tui/src/feature-plugins/prompt/btw.tsx` at `6ad66a71a2` (slash `btw`, command `session.aside`, id `opencode.btw`) | **No** — `7fafc0befc` is after `6ad66a71a2` |
| Still on `dev` (`b28e98c2ef`)? | **Yes** — native TUI `packages/cli-rs/crates/tui/src/plugins/btw.rs` still calls `session.generate` (`SessionGenerateInput`); adds alias `/side` (`54eb25ca2c`, also post-v2.6.7) | **Yes** — `Session.createSide` (`packages/core/src/session.ts:460-472`), REST `POST /api/experimental/session/:sessionID/side` (`handlers/session.ts:278-294`, operation id `experimental.session.side.create`), desktop native thread host module (`packages/desktop/apps/desktop/src/plugin_host/native/thread.rs` added by `7fafc0befc`) |
| Session identity | **Same `sessionID` as the main session** (`generate({ sessionID: route.sessionID, ... })`) | **New session row**: `parent_id = NULL`, `fork_session_id = parent.id`, `Info.fork` set, `Info.parentID` undefined |
| Prompt / loop | One-shot `llm.generate` on current context plus fixed instructions (`"Answer directly and concisely ... Do not call any tools and do not take any actions"`); runs **no tool loop** | Full runner loop via `result.prompt({ sessionID: thread.id, text: input.question })` plus persisted synthetic notice and a user prompt |
| Persistence | Builds user message in memory (`generate.ts:45-58`); publishes only `UsageRecorded` with `source: "generate"` (`generate.ts:106`) — **no turn appended to conversation history** | Durable session, messages, metadata (`SessionForked` projector + `result.synthetic` + `result.prompt`) |
| ODF session hooks fired | **`session.hook("generate")`** only (via `model-request.ts:695,701` — `context` hook is only used by `primary` at `model-request.ts:700`); **`experimental.idle` does NOT fire** (no runner loop) | **`session.hook("context")` and `experimental.idle` DO fire** (normal runner path), plus ODF `tool.execute.before` if tools were not host-blocked |
| Current ODF `isChild` involvement | **None** — same main session, no gate runs | `isChild` resolves `false` → wrong top-level duty treatment at all 4 `resolveChildSession` sites (`opencode/index.ts:457, 712, 836, 1691`) |

## Mechanism 1 — live v2.6.7 blast radius and fix

Because Mechanism 1 runs `session.generate` on the main session, its live ODF footprint on v2.6.7 today is narrow and specific — and **unrelated to the gate**:

- ODF registers constitution injection not only on `context` (`packages/odf-core/src/adapters/opencode/index.ts:350`) but also on `generate`, `compaction`, and `title` (`index.ts:405-417`, comment: *"Also hook other request kinds so the reminder is not missed on title/generate (no-op if model doesn't need it; cheap)"*).
- Every `/btw` call triggers that `generate` hook, so ODF **pushes the full constitution** (`state.constitution` — Activation Gate, Quality Bar, Match Patterns, Testing Discipline, Delegation / review battery) into `event.system` of the side-question model call.
- Two concrete effects:
  1. **Instruction tension**: `/btw`'s prompt explicitly instructs concise direct answers with no tools and no actions, while the appended constitution instructs full review batteries, test grounding before summary, and review-artifact duties. Upstream's own comment warns `session.generate` exposes session tools without a loop, so a model choosing to call a tool yields an empty-looking answer (`btw.tsx` / `btw.rs` header comment).
  2. **Token cost**: the full constitution is appended to every `/btw` question (and similarly to `title` / `compaction` generations today — pre-existing behavior, not `/btw`-specific).
- **No completion-gate impact today**: `experimental.idle` is only triggered from the runner (`packages/core/src/session/runner/llm.ts:222` at release commit), which `session.generate` never enters. No child session is created, so `resolveChildSession` is never called with a side session ID, no synthetic gate nag can target a `/btw` dialog, and nothing is persisted to session history.

**Implemented 2026-12-29 (final shape — structural auxiliary exclusion, not prompt matching):** ODF no longer registers constitution injection on `generate` (and subsequently also not on `title` session-name summarization) in `packages/odf-core/src/adapters/opencode/index.ts`. `context` (the agent loop) and `compaction` (the session's ongoing summary) get the constitution; all non-agent auxiliary calls are excluded uniformly, matching DSH and Pi.

- Superseded intermediate step (do not revive): a first commit briefly skipped constitution when `messages` text started with `/btw`'s English instruction sentence. User correctly rejected prompt-string sniffing as brittle coupling dressed up with a "harmless fallback". Replaced by this structural fix (amended in history before push).
- Why dropping `generate` wholesale is principled rather than collateral damage: upstream's own type contract (`@opencode/plugin` `promise/session.d.ts` `SessionRequestKind = "primary" | "compaction" | "title" | "generate"`, doc comment *"Auxiliary requests share the Session's hook identity but need to be told apart from the agent loop"*) marks `generate` as auxiliary, never the agent loop. Verified all three `session.generate` call sites in OpenCode v2.6.7 at `6ad66a71a2` — **none is an agentic work turn**:
  1. **`/btw` Q&A** (`btw.tsx` / `btw.rs`): one-shot answer, explicitly instructed not to call tools — constitution's review/delegation rules conflict directly.
  2. **Native `/goal` judge** (`packages/core/src/plugin/goal.ts:150-175`): `ctx.session.generate` renders the `JUDGE` prompt and passes `result.text` to `parseVerdict` to extract a strict JSON verdict (`{"verdict": ...}`). Injecting ODF's "run tests / write review.md / delegate reviewers" constitution into a strict-JSON classifier is *worse* than injecting it into `/btw` — it pollutes an output-format-constrained judge prompt.
  3. **Model cache warming** (`packages/core/src/plugin/warming.ts:115`): periodic cache-keepalive ping (`settings.prompt`), explicitly concerned in comments about cache reads vs cache rebuilds — not an agent turn.
- Main coding turns run the runner loop (`kind: "primary"`) and receive the constitution via `session.hook("context")` (`index.ts:350`), unaffected.
- Tests (`smoke.test.ts` + `constitution-injection.test.ts`, renamed from `constitution-title.test.ts`): assert `context`, `compaction`, `experimental.idle`, and `idle` hooks register while neither `generate` nor `title` does, and that `context` and `compaction` still append the constitution (and skip on `profile: off`). Proven fail-before on each prior revision and pass-after green.

## Evidence base (checked 2026-12-29)

- Upstream checkout `~/opencode` at `b28e98c2ef` (`dev`, pulled 2026-12-29), release reference commit `6ad66a71a2` (`chore(release): v2.6.7`, 2026-12-22). `git merge-base --is-ancestor` confirmed `7fafc0befc`, `8b06d4f822`, `0bbdc89b92`, and `6c979db475` are **after** `6ad66a71a2`.
- Installed binary: `/home/jerome/.opencode/bin/opencode` reports `2.6.7`. ODF dev install `node_modules/@opencode/plugin` is `2.4.4` (`package.json` range `^2.4.4`) — so the `fork` field must stay optional/structural for type compatibility.
- ODF source inspected on branch `main` (HEAD `348002b`):
  - `packages/odf-core/src/core/registry.ts` (`SessionParentInfo` at line 146, `walkChildSession` at 199, cache/in-flight maps at 128–143, eviction at 291).
  - `packages/odf-core/src/adapters/opencode/index.ts`: `childSessionGetter` (lines 104–119), `resolveChildSession` call sites at **457** (`experimental.idle` gate), **712** (`permission.evaluate` review-artifact denial), **836** (`tool.execute.before` review-artifact denial), and **1691** (idle event net).
  - `packages/odf-core/tests/child-sessions.test.ts` — existing stubbed coverage of all four sites plus cache/failure/eviction cases.
  - Grep over `packages/odf-core/src` confirmed no other consumers of `resolveChildSession` / `resolveIsChildSession` / `resolveSessionDepth` on OpenCode (DSH uses `isChildAgent`; Pi has its own child logic — both out of scope).

### Upstream source facts relevant to choosing a discriminator

| Surface | Fact (source location in `~/opencode` at `b28e98c2ef`) | Consequence for ODF |
|---|---|---|
| `Session.Info` (`packages/schema/src/session.ts:32-39`) | Has `parentID?` and `fork?: { sessionID, boundary }`, no `side` field | `fork` alone cannot separate `/btw` from manual forks |
| Row mapping (`packages/core/src/session/info.ts:20-28,50`) | `parentID: row.parent_id` (`null` for forks), `fork` from `fork_session_id` + `fork_boundary`; metadata passed through `SessionSide.readStored` | Side flag is stripped from `Info.metadata` |
| Side storage (`packages/core/src/session/side.ts:8-20`) | `$opencode_experimental_side` key stripped by `readStored` | Cannot read side flag from public `Info.metadata` |
| Fork creation (`packages/core/src/session.ts:372-386`) | Publishes `SessionEvent.Forked` with `side ? { metadata: { sideThread: true } } : undefined`; returns early (`if (side) return forked`) before `session.fork` hook | ODF's `session.fork` hook never sees Mechanism 2 side-thread creation |
| Forked event (`packages/core/src/session/projector.ts:147-149`, `packages/schema/src/session-event.ts:198-204`) | `side` lives in `event.metadata.sideThread` during experimental phase; comment states `EventTable` omits metadata and it must move into `event.data` before graduating/replay; schema `Forked` has no `side` field | Do NOT build a durable identity on `session.forked` `metadata.sideThread`: it is transient, unpersisted across restarts, and explicitly scheduled to move |
| Side metadata REST route (`packages/server/src/handlers/session.ts:306-313`, `packages/protocol/src/groups/session.ts:351`) | `GET /api/experimental/session/:sessionID/side/metadata` returns `{ mainSessionID, agent, model }` or `null`; `session.sideParent` checks `fork_session_id` AND `metadata` side flag (`packages/core/src/session/store.ts:202-212`) | Exact discriminator (returns `null` for manual forks and non-side sessions), backed by persisted DB state — survives restart |
| Plugin `SessionDomain` (`packages/plugin/src/promise/session.ts:242-263`) | Picks `SessionApi` (`get`, `context`, `prompt`, `synthetic`, …) plus `Pick<ExperimentalSessionApi, "wait" \| "instructions">` — does **not** expose `side.metadata` / `side.list` today | Exact REST route is outside typed `ctx.session` on `dev` today; check again at release cut |

## Non-goals and non-segregation rules

- No parallel "side-thread" tracking map, cache, hook registration, or gate branch in `opencode/index.ts` or `gate.ts`.
- No OpenCode `/btw` strings, URLs, or HTTP calls in `packages/odf-core/src/core/` (`registry.ts` stays host-agnostic).
- No behavior change for DSH or Pi.
- Mechanism 2 architecture introduces no change to released v2.6.7 runtime behavior (v2.6.7 has no persistent `createSide` sessions; the only change touching live v2.6.7 is the already-implemented removal of ODF's auxiliary `generate` constitution hook above).
- No upstream engagement (per standing rule: read upstream source only, never file/comment upstream).

## Chosen architecture: resolve `dutyExempt` once per session inside the existing child-session walk

All 4 ODF duty sites already funnel through ONE predicate and ONE per-session cache:

`childSessionGetter` → `resolveChildSession(sessionID, sessionGetter)` → `childSessionCache`.

Extend the **structural lookup payload**, not the call sites:

1. In `packages/odf-core/src/core/registry.ts`:
   - Add an optional structural field to `SessionParentInfo`, e.g. `dutyExempt?: boolean` (or `side?: boolean` mapped in the adapter — naming `dutyExempt` keeps core free of OpenCode feature names; `SessionParentInfo` comment states: `true` only when positively confirmed this session owes no review/gate duty on its tree).
   - In `walkChildSession`, after `first` resolves (and `first.dutyExempt === true` is confirmed), return and cache `{ isChild: true, depth: 1 }` through the existing commit path (or leave `depth: null` — decide at implementation; `depth` is only logged in adapter skip messages, verified by grep of `child.depth` uses at lines 465, 713, 837, 1697).
   - If the adapter cannot positively confirm side status on this lookup, return `dutyExempt: undefined` (or omit) and follow the **normal `parentID` walk unchanged** — so manual forks and ordinary sessions behave identically to today.
2. In `packages/odf-core/src/adapters/opencode/index.ts`:
   - `childSessionGetter` (or a small side-status helper it closes over) resolves positive side status and returns `{ parentID, dutyExempt }`.
   - Because side status must be decided **before** `resolveChildSession` commits to `childSessionCache` (otherwise a premature `{ isChild: false }` would pin the side thread as duty-bound for process lifetime), the side lookup runs **inside the `getSession` callback's first hop** (or `walkChildSession` awaits an optional side-check callback passed on the `SessionParentInfo` resolver — simplest is `sessionGetter` returning a Promise that includes `dutyExempt` for the first hop).
   - Caching semantics:
     - Positive `dutyExempt: true` → cached via `childSessionCache` (side flag is immutable for the life of the DB row).
     - Positive non-side (`side.metadata` explicitly returns `null`) → cached via normal walk.
     - Side lookup transport error / non-2xx / unexpected shape → treat `dutyExempt` as `undefined` AND avoid committing that negative verdict to the permanent cache (reuse the existing pattern at `registry.ts:224-229` of returning a verdict without caching on indeterminate ancestry, so a transient blip retries on the next boundary instead of pinning either way). Exact mechanism: either a `cacheable` hint on `ChildSessionResolution` internal to `walkChildSession` or keep an adapter-level cache ONLY for positive `true` results consulted by `sessionGetter` — decide in implementation plan review, keeping ONE cache as default goal.
3. Why this is non-segregating:
   - All 4 existing `resolveChildSession` call sites (`index.ts:457, 712, 836, 1691`) work **without edits**.
   - Existing `session.deleted` eviction (`registry.ts:291`) and test-reset clear (`registry.ts:313`) clear side verdicts automatically (provided any adapter-local positive cache is also wired there, if one exists).
   - DSH/Pi and manual forks are untouched by construction.

## Discriminator selection ladder (evaluate in order once `/btw` lands in a release)

1. **Typed plugin `SessionDomain` method** (best case at release): if upstream adds `sideMetadata` / `side.metadata` / `listSides` to `SessionDomain` (or a `side` boolean on `Session.Info`), use it. Zero raw HTTP, typed inputs/outputs, one cached lookup per session lifetime.
2. **Adapter-level `session.side.metadata` REST read via the host client's fetch/options**: only if `SessionDomain` still omits it at release. Prefer reusing host client request plumbing / base URL + auth already on `ctx` (check `Context` in `@opencode/plugin/promise/plugin` at that time — do NOT hardcode ports; your box has had servers on multiple ports) over constructing URLs by hand. Budget-bound and timeout-bound so an unreachable endpoint never stalls the idle gate (timeout/abort → `dutyExempt` indeterminate → top-level duty, uncached).
   - Note: this endpoint is `/api/experimental/...`; treat non-2xx or schema drift as indeterminate (never as proof of non-side, and never as proof of side).
3. **Message/context marker fallback** (`metadata.notice === "side-thread"`, constant `SessionSide.NOTICE_KIND` in `packages/core/src/session/side.ts`, written on the first synthetic message by `createSide` at `packages/core/src/session.ts:464-469`): persisted in messages and set before the first user prompt runs, but only pursue if both above are unavailable AND a typed `ctx.session` read returns message `metadata` reliably for an old resumed side thread (must be verified in a live check on a real release — do not assume from `SessionContext` types). Adds message-read cost per new session; cache positive only.
4. **Rejected heuristics**: title prefix (user-editable), `fork` alone (catches manual forks), `$opencode_experimental_side` on `Info.metadata` (stripped upstream), `session.forked` event `metadata.sideThread` alone (transient publish metadata, not persisted, schema scheduled to change).

## Edge cases to preserve

- **Plugin reload / late attach**: if ODF reloads mid-side-thread and never saw creation events, the discriminator still answers from persisted DB/REST state (ladders 1–3), never from an in-memory set populated only on creation events. This is the main reason NOT to rely on `session.forked` event metadata.
- **Server restart**: side threads persist in SQLite with `$opencode_experimental_side`; `session.side.metadata` queries the DB, so resumed side threads after a restart are still recognized.
- **Manual forks (`Info.fork` present, side flag false)**: must still run the completion gate and be treated as top-level for `childArtifactDenial` — pinned by an explicit regression test.
- **Subagent inside/under a side thread**: `/btw` can spawn `explore` subagents. Those subagents have `parentID` set to the side thread ID, so the existing `parentID` walk already marks them `isChild: true` without consulting side status — as long as the first-hop callback returns their `parentID` correctly even when `dutyExempt` is omitted.
- **Profiles (`off`, `advisory`, `standard`, `strict`)**: side threads skip at the same pre-profile child-skip line (`index.ts:457` precedes `profile === "off"` check — behavior stays consistent: duty skip precedes gate config evaluation, `childArtifactDenial` keeps its advisory-vs-blocking logging branch at `index.ts:714-719`).

## Test plan (fail-before / pass-after, stubbed host only)

Extend `packages/odf-core/tests/child-sessions.test.ts` (and unit tests for `walkChildSession`):

1. `walkChildSession` returns `isChild: true` when first hop carries `dutyExempt: true` (or agreed field), without walking `fork.sessionID` chains needlessly; caches once.
2. Session with `fork: { sessionID: "main" }`, `parentID` undefined, and **positive non-side** discriminator (`dutyExempt: false` / omitted after completed check) → `{ isChild: false }` and **still runs the completion gate** (pins manual-fork non-exemption).
3. Side session (`dutyExempt: true`) on `experimental.idle` with dirty tree → no gate commands, no `session.synthetic` continuation, skip logged once per cached session.
4. Side session writing `.dev-framework/review.md` via edit or shell redirect → denied by `childArtifactDenial` in both permission and `tool.execute.before` paths (and advisory profile logs rather than denies, matching existing `childArtifactDenial` behavior).
5. Side lookup throws / times out / returns malformed result → session treated as top-level (gate runs or review write allowed per existing top-level rules) AND verdict is **not** cached as exempt; a subsequent healthy lookup recognizes the side thread and skips.
6. Parent chain behavior for an `explore` child whose `parentID` is the side thread is unchanged (`isChild: true`).
7. `session.deleted` eviction clears any cached side verdict.

## Verification ladder when implementation is eventually approved

- Narrow: `npx vitest run tests/child-sessions.test.ts` in `packages/odf-core` (confirm new tests fail on unmodified code, pass after).
- Full docs/code battery per `AGENTS.md` and private instructions: `npm run check` (`check:fix` if needed), `npm run lint:md`, `npm run lint:dup`, `npm run typecheck`, `npm run test`, `npm run build` (verify `dist/` + `verify:dist`), review battery + fresh `.dev-framework/review.md` before final summary.
- Optional live check once OpenCode next release is installed: PTY/live session where a real `/btw` side thread is opened on a dirty tree, verify in OpenCode session log (`session.synthetic` / ODF debug log `completion gate skipped: child session owes no review duty` with the side thread's `sessionID`) and verify a manual `/fork` session still triggers the gate. (Never use live runs on model calls without explicit `--model` per private instructions.)

## Open questions to settle at promotion time (none block design approval)

1. Internal field name on `SessionParentInfo`: `dutyExempt` (feature-neutral, core-friendly) vs `side` (specific, slightly less generic). Lean `dutyExempt`.
2. Exact uncached-on-indeterminate mechanism inside `walkChildSession` (small `cacheable` flag on internal resolution result vs returning `{ isChild: false }` with `cache: false`). Both preserve one external API (`resolveChildSession` unchanged signature).
3. Whether `@opencode/plugin` devDependency lockfile should be bumped to the `/btw`-carrying release as part of that future implementation PR (recommended: yes, together with typecheck on `SessionDomain` to catch any renamed side method — lockfiles are committed intentionally only with explicit user release/change approval).
