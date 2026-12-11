# opencode-dev-framework

[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/jwitmann/opencode-dev-framework) [![OpenCode V2](https://img.shields.io/badge/OpenCode-V2-111827)](https://opencode.ai/docs/plugins/) [![CI](https://github.com/jwitmann/opencode-dev-framework/actions/workflows/ci.yml/badge.svg)](https://github.com/jwitmann/opencode-dev-framework/actions) [![License: MIT](https://img.shields.io/npm/l/opencode-dev-framework.svg)](https://github.com/jwitmann/opencode-dev-framework/blob/main/LICENSE)

AI agents can say they're done without proving it. This project replaces
assertion with evidence: guardrails, per-edit lint feedback, a
completion gate that runs your real checks, and verified goals that
require a tool-result PASS on the final tree. Exit codes don't negotiate.

One shared enforcement core powers adapters for
[OpenCode](https://opencode.ai),
[DSH](https://www.deepseek.com/en/harness/)
(DeepSeek Harness, via Cordis), and [Pi](https://pi.dev)
(Pi coding agent, via the extension API), with
the same config, profiles, rules, and gates on all three.

Inspired by
[anticomputer/dev-framework](https://github.com/anticomputer/dev-framework),
which supports Copilot CLI, Claude Code, and Codex CLI; this is an
independent implementation.

## Core, plus a scanner companion

[**Pure ODF**](packages/odf-core/README.md) — everything above, no scanner involved: committed
config, `df baseline`, the foreign-dirty notice, the review artifact,
and your own gate commands (typecheck, tests, lint, plus any checker
you chain in — exit code is the contract). Install:
[`opencode-dev-framework` on npm](https://www.npmjs.com/package/opencode-dev-framework),
per host below.

Scanning with a baseline scanner (Semgrep, ESLint, any SARIF
producer)? Add the [**companion**](packages/odf-semgrep/README.md)
(`opencode-dev-framework-semgrep`, listed after core; not yet on npm):
it names the exact lines behind each finding — session-attributed
findings block (named in the block), foreign ones become a notice and
never block. Needs a scanner CLI pinned like any dev dependency;
without a translator, every `gate.attribution` format fails closed.

## Install

**On DSH:** requires DSH `0.2.2-rc.3` or newer (live-verified on `0.2.2-rc.5`).

```bash
dsh plugin --profile <name> add opencode-dev-framework
df install-dsh --profile <name>  # preset seam + verification
```

Full DSH reference: [`docs/user/dsh.md`](docs/user/dsh.md).

**On Pi:** requires Pi `1.7.0` or newer (live-verified on `1.7.0`).

```bash
pi install opencode-dev-framework
```

Then run `pi` from the project directory. Full Pi reference: [`docs/user/pi.md`](docs/user/pi.md).

**On OpenCode:** requires OpenCode `v2.x` (live-verified on `v2.0.26` and `v2.2.0`).

```bash
opencode plugin add opencode-dev-framework
```

Or declare it in `opencode.json`. Full OpenCode reference: [`docs/user/opencode.md`](docs/user/opencode.md).
| Scanner | none required | Semgrep CLI, pinned like any dev dependency |
| Attribution (`gate.attribution`) | fails closed (registry ships empty) | `sarif` / `semgrep-json` / `eslint-json` resolve through the companion |

## Packages

- [`packages/odf-core`](packages/odf-core/README.md) — pure ODF
  ([`opencode-dev-framework` on npm](https://www.npmjs.com/package/opencode-dev-framework)). Start here.
- [`packages/odf-semgrep`](packages/odf-semgrep/README.md) — scanner
  translators (Semgrep SARIF/JSON, ESLint JSON;
  `opencode-dev-framework-semgrep` on npm). Needs core.

User docs live in [`docs/user/`](docs/user/) (per-host references,
configuration, enforcement, the worked sessions). Contributor loop:
[`docs/dev/contributing.md`](docs/dev/contributing.md);
AI coding agents also follow [`AGENTS.md`](AGENTS.md).

## License

MIT
