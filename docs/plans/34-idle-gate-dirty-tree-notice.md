# Plan 34 — Notify and stop for dirty files the session did not change (rev 4)

## 0. Status

Plan only; no product-code changes in this task. Revs 1–3 are superseded. In
particular, rev 3's reuse of the clean-tree `skipped` path was wrong: it skipped
weakening detection and other verification behavior instead of narrowly removing an
unactionable review demand.

## 1. Problem and rule

`ses_da1cf587` (`/home/jerome/finnomena`) was a Q&A session with no edits. It idled
with a pre-existing uncommitted `.gitignore` hunk and received `blocked 1/3`, then
`2/3`, demanding a specialist battery and a fresh review artifact. The agent could not
resolve that situation: committing, stashing, or ignoring someone else's uncommitted
work is a user decision.

The rule is therefore:

> **Git is dirty. Did this session make those changes?**
>
> - **Yes, or attribution is uncertain:** keep the existing completion gate unchanged.
> - **No:** name the uncommitted files, explain that they predate/are outside this
>   session's changes, ask the user to commit, stash, or explicitly ignore them, and
>   stop the gate chain. Do not demand a review artifact, run specialists, launch
>   verification commands, or increment blocks. Do not claim the tree passed or was
>   verified.

This is not per-file blame and does not use Git history, mtimes, or command-string
classification. It only distinguishes activity observed in the current session from
dirt it did not produce.

## 2. Behavior

### Foreign dirty tree

For an automatic idle evaluation in a blocking profile (`block_on_failure: true`):

1. Discover the normal post-ignore `changedFiles` union.
2. Evaluate contract weakening before considering the new outcome. Any weakening
   follows the existing weakened-verdict path.
3. If the current session has **no observed mutating activity**, return a distinct
   non-blocking **dirty-tree notice**, not `pass`, `blocked`, `standdown`, or the
   clean-tree `skipped` outcome.
4. The notice lists the files and says: "Uncommitted working-tree changes are not
   attributed to this session. No completion verification or peer review was run.
   Commit or stash changes you own, or explicitly configure an ignore for scratch
   output." The agent must not perform those actions itself.
5. Leave the shared tracker, pass cache, review state, block counts, stuck snapshots,
   and specialist-dispatch state untouched. Record the notice in runtime/status so the
   outstanding dirty-tree state remains visible rather than silently passing.
6. Deliver at most one user-facing notice per session and normalized changed-path set.
   Repeated idles may update status but must not start continuations or repeatedly nag.
   A changed path set may produce one new notice.

OpenCode/DSH must not use `synthetic`, `prompt`, `steer`, or follow-up for this
outcome. Pi may use its non-generating UI notification seam. Where an adapter has no
user-visible, non-generating delivery seam, v1 uses the warn log plus status/runtime
and says so honestly; it must not disguise a log-only outcome as a chat notification.
Each adapter gets an explicit notice branch before generic pass/standdown cleanup and
runtime stamping. Manual `verifyGate` remains the full inspection path.

### Session changes or uncertain attribution

Nothing changes: weakening, pre-flight, review-first, review artifact requirements,
commands, pass-cache validation, failures, blocks, and standdown retain their current
ordering and semantics. Advisory and explicit nonblocking configurations also remain
unchanged; the notice applies only where today's review-first path would otherwise
block an automatic idle.

Framework lifecycle operations are not session code authorship. Their writes remain
visible as working-tree state, but running framework status/verify/init/profile/update
facilities must not by itself make the session the author of application changes.

## 3. Minimal activity tracking

Add a small per-session activity record containing only coverage and a mutating-
activity flag — no paths, command strings, Git authorship, durable history, or
content fingerprints.

- OpenCode records activity using the `sessionID` already present on tool hooks.
- Direct file-edit tools mark the session as mutating. Read-only tools do not.
- Shell, delegation, and unknown/custom execution surfaces are not presumed harmless
  in v1: if their effects cannot be attributed confidently, attribution is uncertain
  and the existing gate remains. This does not change their current behavior; it only
  limits where the new notice is available.
- No ancestry roll-up: a delegation tool invoked by the session marks the
  invoker uncertain through the normal tool-effect rule (anything not a known
  file or neutral tool is uncertain), which is what keeps delegated work on
  the existing gate. A child created without any tool invocation by the parent
  (host fork) is invisible to attribution; the resulting notice is fail-safe
  (the user is told, nothing is auto-passed).
- Only a session observed from its actual start can accumulate affirmative no-activity
  coverage. Existing sessions at plugin setup, reload/move/resume/fork, missing hook
  coverage, or missing state are uncertain and retain the existing gate.
- Record potential activity synchronously at hook entry, before config reload,
  ancestry lookup, guard evaluation, or any other await. Recording is independent of
  the active profile and does not inherit path-extraction or tracker-add failures.
- Clear per-session records on session teardown. DSH/Pi use their native logical
  session identity; when tool activity and completion identity cannot be joined,
  attribution is uncertain.

This is deliberately a conservative eligibility check, not a general proof-tracking
system. Uncertainty costs the old gate, never a silent pass.

## 4. Fail-before tests

1. **Incident:** no session mutations + pre-existing `M .gitignore` → one notice,
   zero blocks, no review battery, no commands, no continuation; tracker/cache/state
   unchanged; today's code produces `blocked 1/3`.
2. Session edited the same dirty file → existing full gate and review demand.
3. Session edited a different file while other dirt exists → existing full gate;
   the notice never reclassifies its own work as foreign.
4. Attribution missing/uncertain, including reload or first-context-only observation
   → existing full gate.
5. Foreign dirt + weakened contract → existing weakened verdict, never notice.
6. Foreign dirt + unmet pre-flight → existing pre-flight behavior; the notice must not
   bypass it accidentally. If the final design intentionally exempts non-author
   sessions, that exception must be explicit here and in user docs rather than an
   artifact of branch placement.
7. Advisory or `block_on_failure: false` → existing command/report behavior.
8. Manual `verifyGate` → existing full contract.
9. Notice → same path set → suppressed repeat; notice → new path → one new notice;
   notice → subsequent session mutation → normal gate at block `1/max_blocks`.
10. Each adapter: notice emits no continuation, no runtime stamp, no specialist or
    settlement cleanup, and no pass-cache/tracker/block/state mutation.
11. Shell/delegation/unknown-tool cases follow the conservative rule above; direct
    read-only tools and framework lifecycle operations do not create false authorship.
    In particular: session shell call + Git dirty + **no `filesystem.changed` event** →
    existing full gate, never the foreign-dirt notice.

## 5. Docs and delivery

Update the working-tree wording, enforcement/adapter docs, runtime counters/status,
and `.vcc-brain/specs/review-artifact.md` to name the non-author exception honestly.
Document residual host-observation limits in `docs/plans/08-notes.md`.

Deliver in small slices: wording/docs first; core + OpenCode notice next; DSH and Pi
only after their session identity/delivery behavior is covered by tests. Absent adapter
attribution always retains today's gate. Run the normal project verification and review
cadence for implementation; this planning revision itself is docs-only.
