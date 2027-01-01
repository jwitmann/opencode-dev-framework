# 58 — DSH reviewer `allowedAgentPresets` owned by `df install-dsh`

**Kind:** detailed implementation plan. **Status:** APPROVED (user decisions 2027-01-01: default-on for `dsh-tui`; legacy hand-maintained rows removed once proven live). Implemented 2027-01-01.

## Goal

`df install-dsh` owns exposing `agent_preset: "odf-reviewer"` on the model-facing
`subagent` tool in `dsh-tui` profiles, without hand-edited preset rows and without
the retired `sync-vcc-preset.mjs`. ODF's automatic review battery
(`startActivation` with `agentPreset`) and the `adapters/dsh` reviewer preset
registration are unchanged.

## Contract

- Option `InstallDshOptions.withReviewerAllowlist?: boolean` (default `true`;
  CLI `--no-reviewer-allowlist` opts out). Rows are emitted only when the preset
  seam `agentPresets` is included AND the profile uses
  `@deepseek-harness-tui/dsh-tui` (matched on YAML-parsed entry `name` prefix
  `/^@deepseek-harness-tui\/dsh-tui(\/|$)/` or profile `package.json` deps).
- `buildManagedBlock(entryName, seams, extraEntries?)` appends `extraEntries`
  inside the `- insert:` list; omitting `extraEntries` (or passing `[]`) is
  byte-identical to the previous output. Both normal and `bundleMode` branches
  build their entries via the same `buildReviewerAllowlistEntries` helper, and
  `bundleMode`'s `!presetIncluded` early
  return cannot skip allowlist changes because the rows require `presetIncluded`.
- Three rows (`odf-subagent-preset-{standard,ptc,cordis}`) via
  `name: "@deepseek-harness-tui/dsh-tui/preset-patch"` for presets `standard`,
  `ptc`, `cordis` only (`chat` and `minimal` do not mount `tool-subagent`).
- `tool-subagent` row config replaces inner preset config wholesale, so each row
  starts from stock defaults (`provider: spawn`, `toolName: subagent`,
  `modelSelection: true`, `modelDiscovery: true`), merges existing user
  `preset-patch` `tool-subagent` config from clean `--dump-config` **stdout**
  (`exitCode === 0` only), and writes deduplicated `allowedAgentPresets` (existing
  entries plus `odf-reviewer`). ODF's own `odf-subagent-preset-*` rows and
  `disabled` rows are excluded so user edits are never overwritten by stale ODF
  output. `agentPreset` is never added; if existing user config sets it (or sets
  non-array `allowedAgentPresets`), that preset is skipped with a warning. On a
  `dsh-tui` profile with non-zero probe exit or invalid YAML sequence (`parseDocument`
  `doc.errors` checked), zero allowlist rows are emitted plus a loud warning
  rather than stock-only rows that would clobber user settings. One shared
  `tag:yaml.org,2002:js` tag (`resolve`/`identify`/`stringify`) round-trips `!!js`
  values with `logLevel: "silent"` (no warnings or `__jsExpr` mapping leak).
- Non-managed `cordis.patch.yml` content (including compaction rows) is never
  rewritten (`upsertManagedBlock` normalizes blank-line separation and places the
  block at EOF while keeping every non-managed line and relative order intact).
  Non-`dsh-tui` manual `subagent` allowlisting is out of scope.

## Verification (2027-01-01)

- Node v24.22.3, vitest 4.1.10: 10 new tests in
  `packages/odf-core/tests/install-dsh.test.ts` (4 failed on initial pre-change
  code in `/tmp/odf-install-dsh-red.log` and 4 hardening regression tests failed
  before their fixes in `/tmp/odf-install-dsh-red2.log`; 2 absence/byte-identity
  guards pass before and after); 22/22 pass in that file and full
  `check`/`lint:md`/`lint:dup`/`typecheck`/`test`/`build`/`bench --no-build` all exit 0
  (1,678 core + 312 attribution tests; logs `/tmp/odf-verify-*.log`).
- Live `dsh-tui` rollout on host `@deepseek-ai/dsh@0.4.0-rc.2`,
  `@deepseek-harness-tui/dsh-tui@0.22.2`, `dsh-compaction-vcc@2.3.0`:
  backed up `cordis.patch.yml` to
  `~/.dsh/profiles/dsh-tui/cordis.patch.yml.bak.odf-allowlist-20270101-124222`,
  applied via
  `installDshProfile` with `distFile` pointing at the repo's built
  `packages/odf-core/dist/adapters/dsh/index.js` (entry `name` unchanged), removed
  the legacy `subagent-odf-preset-{standard,ptc,cordis}` rows, and verified
  `dsh --profile dsh-tui --dump-config` contains only the 3 ODF `preset-patch` rows
  with all compaction rows still present.
- Fresh-process runtime proof (separate PTY `dsh --profile dsh-tui` process,
  2027-01-01, model `kimi-coding/k3.2-flash`): root session
  `ee97b22e-99bd-4299-a425-29dad764c9c4` `request/header` advertises `subagent`
  `agent_preset` with `enum: ["odf-reviewer"]`; child session
  `d856d9f7-b98c-49a7-a28c-1ed440e14943` has header `agentPreset: "odf-reviewer"`
  and `turn/end`. Receipt:
  `.dev-framework/live-tui-probe/probe-allowlist-report.json`. A further
  `installDshProfile` run on the cleaned live profile returned `changed: false`.
- Running user TUI sessions pick up the patch for newly mounted presets/sessions;
  restart DSH to refresh an already-running TUI process.
