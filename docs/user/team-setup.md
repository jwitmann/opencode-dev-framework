# Team setup

Small ownership and rollout guidelines for sharing ODF in a repository. Host
installation and profile wiring remain in the [OpenCode](opencode.md) and
[DSH](dsh.md) manuals.

## Commit the contract, not session state

| Files or setting | Team policy |
| ---------------- | ----------- |
| `.dev-framework.yml`, `.dev-framework/hardening.md`, custom constitution rules, and custom reviewer briefs | Normally commit these after review. They define the commands, rules, and evidence standard everyone should share. |
| `.dev-framework/baseline.json` | Commit after review. It records accepted pre-existing failures; the gate names them every run and blocks on anything new. Review each `reason` like code — a `TODO` placeholder names itself in the gate note until edited. |
| `.dev-framework/.gitignore` | Keep the scaffolded file (created by `df init`, `df-update`, and `df baseline --write`; `df status` reports when it is missing). It carves the committed subset — baseline, hardening, itself — out of local-only session state. |
| `.opencode/agents/`, `.opencode/skills/`, and `.dsh/skills/` | Choose an explicit scaffolding policy. Commit them for consistent, reviewable agents and skills, or ignore and regenerate them during project setup. Avoid mixing policies accidentally within one category. |
| `.dev-framework/review.md`, `preflight.md`, `runtime-status.json`, `review-freshness.json`, their legacy equivalents, and logs | Normally keep these local and ignored. They describe one session or machine rather than the durable project contract. |
| Session `df-ignore` patterns | Keep them session-local unless a pattern is genuinely project-wide. Store permanent exceptions deliberately in the reviewed project config, never to hide one contributor's scratch files. |

Review generated configuration before committing it. Do not share secrets,
machine-specific absolute paths, or a detected command that passed only on the
maintainer's workstation.

## Roll out enforcement deliberately

1. **Initialize once.** A maintainer runs `df-init`, reviews the detected config
   and hardening draft, and confirms that every command represents the project's
   real checks.
2. **Share the chosen contract.** Commit the durable configuration and the
   selected scaffolding policy. If scaffolding is ignored, regenerate it during
   contributor setup instead of assuming another checkout has identical files.
3. **Start with evidence.** Use `advisory` until the commands and protected scope
   are trusted. Move to `standard` when failures should block; choose `strict`
   only when changed-file lint must also pass at the completion gate.
4. **Verify each checkout.** Use `df-status` and `df-runtime` to confirm the
   active profile, loaded adapter, and template state rather than inferring them
   from committed files alone.
5. **Upgrade deliberately.** Follow the [lifecycle guide](lifecycle.md), run
   `df-update`, and read the report. Overwritten files are recoverable from
   `.dev-framework/backup/`; trees you maintain yourself stay out via
   `update.exclude`. Template upgrades must not silently lose project-specific
   edits or touch user configuration.

Treat later changes to commands, rules, profiles, or permanent ignores as project
changes: review them with the same care as the code they verify.
