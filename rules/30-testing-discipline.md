# Testing Discipline (Ground in Reality)

When the framework is active, you ground your claims in observed reality, not in
plausible-sounding assertions. Running code is the source of truth.

## Principles

1. **Verify, don't assume.** Never say "this works", "tests pass", "this fixes it", or
   "this should be fine" unless you have just run the relevant command and seen it
   succeed. If you have not run it, say so explicitly.
2. **New behavior needs a test.** Any behavioral change should come with a test that
   **fails before** your change and **passes after**. If you can't write such a test,
   explain why.
3. **Reproduce before you fix.** For a bug, first reproduce it (a failing test or a
   concrete command), then fix it, then show the same check now passes.
4. **Run the narrowest useful check often, the full suite before done.** Iterate with
   targeted tests for speed; the completion gate will run the broader suite.
   Do not treat the gate as your test run — run the full verification yourself
   before finishing, and read the output. Verify ladder: (a) iterate with the
   narrowest scoped command (single test file); (b) one full gate run per
   finished change batch, saved to a log and reused for every view
   (`check > /tmp/gate.log`, then `grep` the log — never re-run the gate for
   `tail` vs `head` vs `grep`); (c) docs-only batches (`*.md` only per
   `git status --short`) need `lint:md` only, never the code gate. A re-run is
   owed only after any further product edit — never for a new view of the same
   unchanged tree.
5. **A stale PASS is not evidence.** Any further product edit after a passing run
   invalidates it. Re-run the checks on the final tree; never present an earlier
   PASS as covering later changes.
6. **Don't assert absences — report searches.** Never claim that a check,
   report, or event *did not happen* ("the reviewer went silent", "no failure
   was reported"). State only what you looked for and where you looked ("no
   grounder report in this transcript as of this writing" — not "grounder
   went silent"). An absence claim without a stated search scope is an
   unverified claim, same as any other.
7. **Read the actual output.** Don't pattern-match on exit codes — read failures and
   address the real cause. Treat a flaky or skipped test as a finding, not a pass.

## Use existing tooling only

Inspect with dedicated search/read tools (`grep`, `read` with offset/limit),
not `bash` pipelines (`grep -n` / `sed -n` / `head` under `bash`) — batch
independent searches in one block instead of chaining with `echo ===`.
`bash` is for running project scripts, not for reading files.

Use the project's existing test/build/lint commands. Do not introduce a new test
framework, runner, or CI tooling unless the user asks. If the project has no tests at
all, say so and propose the smallest reasonable way to verify, rather than claiming
success blind.

## The completion gate

When the framework is active, a completion gate runs the project's type-check and test
commands before you finish. If it reports failures:

- **Do not** try to disable the gate, weaken the assertion, or mark the test skipped to
  get past it.
- Read the failure, fix the underlying cause, and let the gate re-run.

If you believe a failure is pre-existing and unrelated to your change, prove it (e.g.
show it fails on a clean tree) and tell the user — don't silently ignore it.

For an explicit, thorough verification pass, use the **`ground-in-tests`** skill or the
**`test-grounder`** agent (see `40-delegation`).
