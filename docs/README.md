# Documentation

Three doors, pick yours:

- **Use the plugin** — choose your adapter manual:
  [`user/opencode.md`](user/opencode.md), [`user/dsh.md`](user/dsh.md),
  or [`user/pi.md`](user/pi.md).
  All three share the same [configuration](user/configuration.md),
  [command contracts](user/commands.md),
  [enforcement contract](user/enforcement.md),
  [upgrade/removal lifecycle](user/lifecycle.md), and
  [gate troubleshooting](user/troubleshooting.md). Start with the adapter's
  installation section in the [README](../README.md#two-editions), then its manual.
  Sharing a repository? See [`user/team-setup.md`](user/team-setup.md).
- **Hack on the plugin** — build it, understand the architecture, run the
  suite, cut a release. Start with
  [`dev/contributing.md`](dev/contributing.md), then
  [`dev/architecture.md`](dev/architecture.md) and
  [`dev/releasing.md`](dev/releasing.md). AI coding agents additionally follow
  [`AGENTS.md`](../AGENTS.md).
- **Project history** — [`plans/`](plans/00-restart-brief.md) is the
  historical implementation log (master plan, hook mapping, config spec,
  dogfood receipts, release notes). It records *how the plugin was built*,
  not how to use it — start above, not here.

## Map

- `../README.md` — front door: the two editions (pure ODF vs ODF with
  Semgrep) and the per-package READMEs.
- `../packages/odf-core/README.md` — pure ODF: what it does,
  installation, quickstart, concept map, and the adapter comparison.
- `../packages/odf-semgrep/README.md` + `../packages/odf-semgrep/docs/` —
  companion: install, the Semgrep recipe, attribution wire-up.
- `user/opencode.md`, `user/dsh.md`, `user/pi.md` — parallel adapter manuals: host setup,
  registration, enforcement mechanics, limitations, and host-specific
  troubleshooting.
- `user/configuration.md`, `user/commands.md`, `user/enforcement.md`,
  `user/lifecycle.md`, `user/troubleshooting.md` — shared user contracts;
  adapter-specific behavior belongs in the manuals above.
- `user/hardening.md`, `user/team-setup.md`, `user/verified-goals.md`,
  `user/custom-checks.md` — focused shared workflows and worked examples.
- `dev/` — contributor docs (architecture overview, contributing, releasing).
- `plans/` — process history. Frozen except for new dated entries; the
  authoritative references inside it are
  [`plans/03-config-spec.md`](plans/03-config-spec.md) (config schema) and
  [`plans/04-hook-mapping.md`](plans/04-hook-mapping.md) (hook mapping).
- `../examples/` — copy-paste project configs (`go-service/` today).
