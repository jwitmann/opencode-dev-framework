# Upgrade, disable, and remove

The normal lifecycle for an existing installation. Package commands and profile
wiring are adapter-specific: use the [OpenCode](opencode.md#upgrade-and-removal),
[DSH](dsh.md#upgrade-and-removal), or [Pi](pi.md#upgrade-and-removal) section
alongside this checklist.

## Upgrade an existing installation

1. **Read the release notes.** Check [`CHANGELOG.md`](../../CHANGELOG.md) for
   behavior changes, new requirements, and adapter-specific fixes.
2. **Upgrade the host package.** Use the command in the adapter manual. For a
   local source checkout, update and rebuild that checkout instead of mixing it
   with a cached registry package.
3. **Refresh adapter wiring where required.** Follow the adapter manual for any
   profile or optional-service re-detection step. Pi needs no wiring step —
   start a new `pi` process. Installations without profile
   wiring can continue to the restart.
4. **Restart the adapter runtime.** A running OpenCode serve backend, DSH
   process, or `pi` session can continue using the old code even after the package changes.
5. **Apply project template drift.** In each initialized project, run
   `df-update`. The invocation is the consent: it backs up overwritten files
   to `.dev-framework/backup/`, applies all drift at once, ensures the
   framework `.gitignore` (session state stays ignored), and reports. Trees
   you maintain yourself stay out via `update.exclude`. Your project
   configuration is never in the template set.
6. **Confirm live state.** Use `df-status` and `df-runtime` to confirm the active
   profile, expected adapter hooks, and template state. Run `df-verify` when you
   want an explicit gate verdict; an unchanged tree may legitimately skip the
   completion steps.

Do not weaken a project's checks merely to make an upgrade pass. A red gate after
an upgrade is evidence to investigate, not an upgrade step to bypass.

## Temporarily disable enforcement

Set the project profile to `off` with `df-profile off`, or set `profile: off` in
`.dev-framework.yml`. This disables plugin hooks without removing the package,
project configuration, custom rules, or scaffolding. Use `advisory` instead when
you still want lint and gate findings reported without blocking.

Profile changes affect enforcement immediately. Restore the intended profile
deliberately; do not leave a session or repository weaker than its agreed
contract. See [Enforcement](enforcement.md#profiles) for profile semantics and
[mid-session weakening](enforcement.md#mid-session-weakening).

## Remove the plugin

First remove the host registration using the adapter manual. Restart the host
runtime so the old adapter cannot remain active in memory.

Removing the package does **not** delete project files. This preserves
configuration, custom constitution rules, hardening guidance, reviewer briefs,
and host scaffolding for a future reinstall. Review those files separately if
you want to remove them; do not recursively delete an entire configuration tree
just to uninstall the package.

Framework-private artifacts such as `review.md`, `preflight.md`, runtime status,
review-freshness bookkeeping, and logs are operational state rather than plugin registration. They can remain
for audit and troubleshooting without keeping the adapter active.

## Recover from a failed upgrade

- Check `df-status` and `df-runtime` before changing configuration. Confirm that
  the expected version and adapter seams are actually loaded.
- Read the shared [logs and diagnostics](troubleshooting.md#logs-and-diagnostics).
- Use [OpenCode troubleshooting](opencode.md#troubleshooting) for duplicate
  registrations, stale package caches, missing TUI commands, or a stale serve
  backend.
- Use [DSH troubleshooting](dsh.md#troubleshooting) for a pended `odf-gates`
  entry, missing profile services, or a host/TUI compatibility lag.
- Use [Pi troubleshooting](pi.md#troubleshooting) for a stale `dist`
  build (rebuild, then start a new `pi` process), a broken
  `.dev-framework.yml` (loud load error, no enforcement), or a
  disposable-home reinstall to isolate the install from real settings.
- Re-run the template update after runtime health is restored. A clobbered
  customization recovers from `.dev-framework/backup/` (single backup: the
  last update's overwritten files).

If enforcement is silent, treat that as a failed upgrade until the adapter's
live state proves otherwise. A missing gate is not a passing gate.
