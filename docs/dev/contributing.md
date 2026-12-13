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

Build from the checkout with `npm run build` after source changes. The build is
atomic by construction: `tsc` emits into `dist.staging`, every exported entry is
imported and checked there, and only then is the tree renamed over `dist/`
(`scripts/build-staging.mjs`). A live host watches `dist/`, so emitting in place
would expose it to a half-written module graph — the "failed to load plugin"
WARN, or a TUI error about a missing export. A failed emit or a staged tree that
does not import leaves the current `dist/` exactly as it was, so a broken build
never becomes a broken runtime.

`npm run verify:dist` (the last step of the root build) re-checks the swapped
tree: every exported JS entry must import, the root export must be a V2 plugin
definition, and `tui.tsx`'s named imports must exist in the built modules they
name. CI runs the same check after both workspace builds.

Adapter mounting, reload, cache/service restart, and local profile wiring are
documented in the [OpenCode](../user/opencode.md#mount) and
[DSH](../user/dsh.md#mount) manuals. Use the relevant adapter's troubleshooting
section when a rebuilt checkout does not change runtime behavior.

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
