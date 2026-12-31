/**
 * OpenCode persistent `/btw` side-thread discriminator (plan 57 — in-process).
 *
 * Pure, read-only predicate for the DB-derived `/btw` side marker in a
 * `context` hook's `messages`: a system message with `tools.add` containing
 * the `handoff` tool. No HTTP, no service registration files, no passwords,
 * no filesystem or environment access.
 *
 * Why `handoff` in `messages` is exact in OpenCode v2.7.0 (upstream refs):
 * - `packages/core/src/session/context.ts:239` computes `side` from SQLite
 *   (`!!session.fork && (yield* store.sideParent(sessionID)) !== undefined`),
 *   the same `$opencode_experimental_side` + `fork_session_id` predicate
 *   behind `side/metadata` and the permission engine's `side` flag.
 * - `packages/core/src/tool/model-policy.ts:20` hides `handoff` unless
 *   `side` is true ("A /btw side thread, the only place handoff works").
 * - `context.ts:257-261,299` extracts `handoff` into `added` ONLY when
 *   `side` is true, and `runner/llm.ts:366` passes `added` to `baseTranscript`
 *   at `SessionSide.ownStart(messages)`.
 * - `model-request.ts:135-143` (`replay`) synthesizes an in-memory
 *   `Message.make(Message.tools({ add: added.tools }))` system message into
 *   request `messages` at `ownStart`, BEFORE `context` hooks receive
 *   `messages` (`model-request.ts:542`) and before `ToolState.apply` (:583).
 *   Promise `context` hooks receive `event` without schema stripping
 *   (`packages/plugin/src/promise/adapter.ts:730`, `core/src/plugin/hooks.ts:94-105`).
 *
 * Never copied to manual forks: this message is synthesized per request
 * from live DB state and is never a stored `SessionMessageTable` row, so
 * `projectFork` copying rows cannot copy it onto a manual `/fork`. A manual
 * fork of a side thread has `side = false` (`Session.fork` default `side =
 * false`, `packages/core/src/session.ts:335,380`), so `store.sideParent` is
 * undefined and no marker is emitted — even though the fork DOES copy the
 * stored `<side-thread>` notice text.
 *
 * Survives compaction: `SessionSide.ownStart` (`side.ts:47-51`) returns the
 * notice index while present and `0` once compaction replaces it, and
 * `llm.ts:366` still passes `added` — so every primary model step of a side
 * thread whose permission policy offers `handoff` carries the marker.
 *
 * Known current-v2.7.0 absence case (`handoff` policy-denied or transformed
 * away): `tool.ts:638-645` filters `snapshot.definitions` by permission
 * policy BEFORE `context.ts:257` selects `handoff` into `added`. When
 * agent/session/top-level rules deny `handoff` (`handoff: "deny"`,
 * `tools: { handoff: false }`, wildcard-deny rules without a `handoff`
 * allow) or a plugin `tool.transform` removes it, `added` is empty and NO
 * marker is emitted on any step. Public `Session.Info` strips
 * `$opencode_experimental_side` (`info.ts:50`), so such a side thread is
 * indistinguishable from a manual fork in-process and keeps full gate and
 * review duty for its lifetime (fails closed, never guessed exempt).
 *
 * Positive-only helper: returns `true` ONLY when the marker is present.
 * Absence is NOT a negative classification here — callers must treat
 * absence as "not known to be side" (duty-bound, never exempt) so manual
 * forks, policy-denied side threads, and pre-first-step side threads are
 * never wrongly exempted.
 */

export function hasSideThreadToolsMarker(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  for (const message of messages) {
    if (typeof message !== "object" || message === null) continue;
    const m = message as { role?: unknown; tools?: unknown };
    if (m.role !== "system" || typeof m.tools !== "object" || m.tools === null) continue;
    const add = (m.tools as { add?: unknown }).add;
    if (!Array.isArray(add)) continue;
    for (const entry of add) {
      if (typeof entry !== "object" || entry === null) continue;
      if ((entry as { name?: unknown }).name === "handoff") return true;
    }
  }
  return false;
}
