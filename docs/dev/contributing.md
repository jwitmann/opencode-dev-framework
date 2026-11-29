# Contributing

`AGENTS.md` (repo root) governs AI coding agents working in this repository.
This page is the human contributor guide: validation, local development, commit
style, and repository hygiene.

## Validate before finishing any change

```bash
npm install
npm run check        # fix with: npm run check:fix
npm run lint:md      # for touched Markdown
npm run typecheck
npm run test
npm run build        # verify dist/ is produced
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

## Commit style and repository hygiene

- Use present-tense messages (`feat: …`, `fix: …`, `docs: …`, `perf: …`,
  `review: …`, `test: …`, `chore: …`).
- Never commit `dist/`, `node_modules/`, or lockfiles (the release commit
  is the deliberate exception for the lockfile).
- Keep `README.md` accurate and update `docs/plans/05-implementation-checklist.md`
  when a checklist task is done. `docs/plans/` is process history — read
  `00-restart-brief.md` first when resuming work, don't rewrite it.
