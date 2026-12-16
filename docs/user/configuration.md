# Configuration

Create `.dev-framework.yml` in your project root. Two paths:

- **Conversational (default):** run `df-init` in the project. It scaffolds
  the templates, writes a detected config, trial-runs it, and hands the
  wizard brief to the agent — which reads your Makefile, CI, and
  CONTRIBUTING, maps the real verification commands (wrappers like
  `make check`, never reconstructed bare tools), asks at most 3 genuinely
  user-only questions, and ends at a config + `hardening.md` diff for your
  review. Never merge unreviewed.
- **Scripted:** `df init` from a shell (see the [Quickstart](../../README.md#quickstart))
  auto-detects your language and writes a matching config — then adjust
  it. `init` also trial-runs the detected test/typecheck once and
  reports PASS/FAIL per command, so guesses arrive verified or flagged.
  Same scaffold, no conversation; conflicts need `--overwrite-existing` or
  `--skip-existing`.

Trust model for the agentic path: the agent proposes, the shared
enforceability bar checks the draft (blocking profile plus at least one
real check — the same bar `df-goal` applies, so no vacuous config can
pass), and you review the diff and commit. No party trusted alone.

What follows is the full commented reference. The authoritative schema
lives in [`../plans/03-config-spec.md`](../plans/03-config-spec.md); this
page shows it in usable form.

```yaml
profile: standard

commands:
  typecheck: "go build ./..."
  test: "go test ./..."
  lint:
    ".go": "golangci-lint run {dir}"

protect:
  - ".env*"
  - "deploy/prod/**"

gate:
  run_typecheck: true
  run_tests: true
  block_on_failure: true
  # standard/strict default: sessions that changed files must produce a
  # peer-review artifact (.dev-framework/review.md)
  # before the completion gate passes. Substance is enforced, not just
  # existence: at least 200 chars / 30 words, no unfinished template
  # markers or unfilled checklists — a "looks good" checkbox fails.
  # Freshness is enforced too: name every changed file and write the review
  # after the latest session edit; an older same-file review is stale.
  require_review: true

  # Optional: glob patterns the gate treats as unchanged (scratch notes,
  # generated output). Ignored files skip gate steps, review duty, and the
  # pass-cache fingerprint. Session additions via df-ignore filter
  # identically; flat-key equivalent: gate_ignore: "scratch/**".
  # ignore:
  #   - scratch/**

  # Optional: named project-specific acceptance checks. Run sequentially
  # after the typecheck/test steps; a failure fails the gate but other
  # steps still run. Timeouts are per-check seconds (default: gate timeout).
  # acceptance:
  #   - name: api-contract
  #     command: "./scripts/verify-api-contract.sh"
  #   - name: migration-safety
  #     command: "./scripts/check-migrations.sh"
  #     timeout: 120

  # Optional: accepted pre-existing failures (legacy-red adoption).
  # `df baseline --write` records the current (check × file) pairs into
  # .dev-framework/baseline.json; the gate passes with a naming note on
  # accepted pairs and blocks on anything new. v1 honors `lint` only —
  # any other check name fails closed at load. stale: notify (default)
  # reports fixed entries, "fail" blocks on them; prune: manual (default)
  # keeps entries until `df baseline --prune`, "auto" removes them when
  # fixed. Commit the file; review each reason like code.
  # baseline:
  #   file: .dev-framework/baseline.json
  #   checks: [lint]

  # Optional: finding attribution (companion-provided formats). The
  # check runs as a gate step; on failure the producer's findings are
  # blamed — session findings block, foreign ones notify. A list of
  # scoped entries is supported (see commands.md, "Multiple
  # attribution blocks"); shown here in single-block form.
  # attribution:
  #   findings: true
  #   check: "semgrep scan --error --config auto"
  #   producer: "semgrep scan --sarif --quiet --config auto"
  #   format: sarif
  #   # No --baseline-commit: blame notices pre-session findings, while
  #   # Semgrep's baseline rewrites the worktree on clean repos and skips
  #   # unstaged edits.
  #   # Sanitized variants (plan 50, opt-in): semgrep-json-sanitized /
  #   # sarif-sanitized drop snippet/message evidence and rule URLs,
  #   # rendering a synthesized pointer message instead.

  # Optional: finding rows before the overflow line on a blocked summary
  # (default 10). The full text is always above the block, so the budget
  # only changes how many rows render, never what is visible.
  # Flat-key equivalent: gate_findings_budget: 10.
  # findings_budget: 10

# Optional: template-update policy. Globs match deployment-relative paths;
# listed files are left alone entirely — never reported as drift, never
# written. Convenient for trees you maintain yourself. Empty (default)
# updates everything. Flat-key equivalent:
# update_exclude: ".opencode/skills/my-skill/**".
# update:
#   exclude:
#     - .opencode/skills/my-skill/**

# Optional: pre-flight task list. When set, edit tools are denied
# (standard/strict) until the agent writes its findings to
# .dev-framework/preflight.md. As a backstop, the completion gate also
# blocks finishing with changed files until the artifact exists — however
# the edits were made (edit tools, shell redirects, scripts).
# preflight:
#   - "Summarize the current strategy configuration and its intent"
#   - "Load the most recent backtest results and record headline metrics"

on_edit:
  lint: true

# Optional: delegate per-file linting to pre-commit when available
# precommit: auto

# Optional: explicit rule files (replace bundled; use mode: append to extend)
# rules:
#   - docs/team-rules.md
# Append form (keeps the bundled rules, adds project files after them):
# rules:
#   mode: append
#   files:
#     - .dev-framework/hardening.md

# Optional: project style guide appended to the constitution.
# Auto-discovers STYLE.md / CONTRIBUTING.md / docs/STYLE.md when not set.
# style_guide: STYLE.md
```

## Commands

Recurring lint/format commands run on every edited file, so prefer
invoking the local tool directly when it is an installed project
dependency and the installation layout is known:

```yaml
commands:
  lint:
    ".ts": "node node_modules/@biomejs/biome/bin/biome lint {file}"
```

The POSIX alternative:

```yaml
commands:
  lint:
    ".ts": "./node_modules/.bin/biome lint {file}"
```

Guidance:

- Prefer direct local invocation for recurring commands when the tool is
  installed and the layout is known; keep `npx` as the portable fallback
  when layout or install state is uncertain.
- The Node package-entrypoint form is for conventional `node_modules`
  installations, not Plug'n'Play or arbitrary package-manager layouts.
- The `.bin` form is POSIX-specific unless a platform-equivalent path is
  supplied.
- Target recurring lint/format commands, not one-time installation
  commands.
- Preserve the exact linter arguments, `{file}`/`{dir}` behavior,
  timeout, and exit-code enforcement.
- Verify the selected binary path in your own repository.

Auto-detection keeps portable `npx` defaults and never silently rewrites
your commands.

## Notes

- **Profiles** (`off` / `advisory` / `standard` / `strict`) set the
  defaults: `advisory` warns where `standard`/`strict` deny, and the gate
  only blocks when `block_on_failure` is true (`standard`/`strict`
  default). See [`enforcement.md`](enforcement.md).
- **Constitution.** The bundled rules ship with the plugin. Override them by
  dropping Markdown files into `.dev-framework/rules/`,
  by setting explicit `rules`, or by letting the plugin auto-discover your
  `STYLE.md` / `CONTRIBUTING.md`.
- **Legacy compatibility.** The previous config name
  (`.opencode-dev-framework.yml`) is still read when no `.dev-framework.yml`
  exists, and flat-key documents keep working under either name — but the
  neutral name with the native format above is preferred for new projects.
  Likewise the framework's private files used to live under
  `.opencode/opencode-dev-framework/` (review, preflight, runtime snapshot,
  local rules); that home is still read as a fallback, and all new files go
  to `.dev-framework/`.
- **Worked example.** [`../../examples/go-service/`](../../examples/go-service/)
  shows a complete Go-service config.
