# Contributing

`AGENTS.md` (repo root) governs AI coding agents working in this repository.
This page is the human contributor guide: validation, local development, commit
style, and repository hygiene.

## Validate before finishing any change

```bash
npm install
npm run check        # fix with: npm run check:fix
npm run lint:md      # for touched Markdown
npm run lint:dup     # zero-tolerance clone gate on packages/*/src
npm run typecheck
npm run test
npm run build        # verify dist/ is produced
npm run bench        # gate-overhead benchmarks, all scenarios green
```

Run `npm run test` frequently during work; update tests with every behavior
change. Development runtime is Node.js v22 + npm (Bun loads the plugin at
runtime but is not installed here) — keep the code Bun-compatible: no
Node-only APIs, standard ESM imports. Unit tests use a stubbed
`HostContext`; never shell out to real tools in tests.

## Local loop

Build from the checkout with `npm run build` after source changes. Adapter
mounting, reload, cache/service restart, and local profile wiring are documented
in the [OpenCode](../user/opencode.md#mount) and [DSH](../user/dsh.md#mount)
manuals. Use the relevant adapter's troubleshooting section when a rebuilt
checkout does not change runtime behavior.

## Golden tests and benchmarks

Rendering-shaped output is pinned with golden fixtures
(`tests/__snapshots__/`): the test renders the full text, vitest compares
against the committed fixture. Bless a new or intentionally changed
fixture with `vitest -u`, then review every blessed line before
committing — the diff is the review. Never commit a fixture you have not
read.

`npm run bench` runs the gate-overhead benchmark suite (9 scenarios, all
green). A scenario broken by an intended change is updated to the new
text, never weakened.

## Commit style and repository hygiene

- Use present-tense messages (`feat: …`, `fix: …`, `docs: …`, `perf: …`,
  `review: …`, `test: …`, `chore: …`).
- Never commit `dist/`, `node_modules/`, or lockfiles (the release commit
  is the deliberate exception for the lockfile).
- Keep `README.md` accurate and update `docs/plans/05-implementation-checklist.md`
  when a checklist task is done. `docs/plans/` is process history — read
  `00-restart-brief.md` first when resuming work, don't rewrite it.
