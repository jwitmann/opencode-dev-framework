# Host-expansion survey — research only

**Status 2026-11-29:** Pi is the sanctioned next adapter candidate; the detailed
evidence-spike and implementation plan is [`29-pi-adapter.md`](29-pi-adapter.md).
Pi is not supported until that plan's live acceptance matrix passes. OpenCode and
DSH remain the supported product. No other host adapter or BAS feature port is
scheduled.

## Decision rule

Do not add hosts for feature parity. ODF remains focused on **in-process**
extension APIs. Another ODF adapter becomes worth considering only when that
architectural fit exists **and** the maintainer actually adopts the host or a
concrete user request includes installation, live dogfooding, and ongoing support.
Supporting every harness would create maintenance and verification cost without
user value.

Command-hook hosts should instead extend the existing
`anticomputer/dev-framework` engine (BAS). It already owns external hook execution,
JSON dialects, packaging, trust/install flows, specialist agents, and minimal
per-session state. If an ODF feature would be valuable on those hosts, prefer
porting it into that engine rather than creating a second external-process
engine inside ODF. No such port is currently scheduled.

If ODF ever expands, **Pi is the strongest in-process fit**. **Gemini CLI is the
strongest command-hook candidate** found in this survey, but that work belongs in
`anticomputer/dev-framework` under this boundary; the same routing applies to
Antigravity and Kimi Code.

## Extension models matter

There are two materially different adapter shapes:

1. **In-process extension APIs** can reuse ODF's long-lived `HookState`,
   registry, event subscriptions, tools, and commands directly. OpenCode and
   DSH already use this model; Pi does too.
2. **Plugin-packaged command hooks** run external programs with JSON input and
   output. They can reuse the pure core, but need host-specific envelope
   adapters and durable state for data that is memory-only in the current
   adapters.

For a one-shot command-hook adapter, durable-state work includes changed-file
tracking, block/no-progress accounting, the initial anti-weakening snapshot,
session-scoped ignores, and optionally the clean-pass cache. Tool-envelope
extraction, reviewer packaging, installation/trust, and live verification are
separate per-host work. TUI modals and native-goal integration do not translate
automatically.

MCP, rules, skills, custom commands, or a marketplace alone do **not** make a
host suitable. ODF needs lifecycle interception, pre-tool denial where
promised, post-edit feedback, and a bounded completion-continuation mechanism.

## Candidates

| Host | Verified extension surface | Assessment |
| ---- | -------------------------- | ---------- |
| **Pi** | In-process TypeScript extensions; `tool_call` can block or mutate input, `tool_result` can modify results, commands/tools are registerable, and settlement/turn events support continuation | Best architectural fit after OpenCode/DSH. Pi 1.7.0 is installed and model discovery works; plan 29 is ready for a fresh-session evidence spike. No adapter is implemented or supported yet. |
| **Gemini CLI** | Synchronous command hooks: `SessionStart`/`BeforeAgent`, denying `BeforeTool`, contextual `AfterTool`, and `AfterAgent` response rejection with retry | Strongest command-hook fit. Spikes would still be needed for packaging, real envelopes, retry bounds, reviewers, and durable session state. |
| **Kimi Code** | Installable plugins bundle command hooks, agents, skills, prompts, MCP, and slash commands. `PreToolUse` and `Stop` can block; Stop starts a continuation turn. Post-tool events are observation-only | Technically credible command-hook adapter. Hook errors fail open, plugins are per-user rather than project-scoped, and remote sessions run hooks only on the local carrier. Stop-loop bounds and reviewer packaging need spikes. |
| **Antigravity** | Plugins package synchronous command hooks; workspace-level configuration is also supported. `PreToolUse` supports deny/ask and argument overwrite; invocation hooks inject context; Stop supports `decision: continue`. Post-tool output is observation-only | Strong on paper, with native completion continuation and workspace packaging. App/CLI/IDE parity, hook failure semantics, retry caps, and the observation-only post-edit path need explicit scoping and spikes. |
| **Goose** | Open Plugins bundles skills and hooks; `PreToolUse` and `Stop` can block, while most other lifecycle events are advisory | Technically viable with a smaller blocking surface. Not scheduled without usage. |
| **Copilot CLI** | `sessionStart`, `preToolUse`, `postToolUse`, and `agentStop`; pre-tool allow/deny/modify and stop `decision: block` | Core enforcement is feasible, including native completion blocking. No current product reason to build it. |
| **Claude Code** | Plugins bundle hooks, agents, and skills; `SessionStart`, `PreToolUse`, `PostToolUse`, and `Stop` | Feasible with native reviewer restrictions. The host overrides Stop hooks after eight consecutive blocks without progress; external state is still required. |
| **Codex CLI** | Plugin manifests can bundle `SessionStart`, `PreToolUse`, `PostToolUse`, and `Stop` hooks | Possible but deliberately degraded: hooks require trust and may be off by default, and official docs say tool hooks are not a complete enforcement boundary. |
| **Cursor** | Plugins/hooks cover pre-tool, post-edit, and stop/follow-up flows across Agent/CLI surfaces | Feasible but a broad support matrix: IDE, CLI, cloud behavior, trust, and fail-open defaults need explicit scoping. |

Copilot CLI, Claude Code, and Codex CLI are also supported by the current
`anticomputer/dev-framework`; that project is useful implementation evidence,
but the capabilities above were checked against official host documentation.

Antigravity here means **Google Antigravity**. The separate
[`gravity-code`](https://github.com/gravity-code-hq/gravity-code) project is a
local orchestrator for coding agents such as OpenCode and Pi, not a direct ODF
adapter target; enforcement belongs in the underlying host.

## Unverified or insufficient surfaces

- **Qwen Code:** do not infer current hook support merely from Gemini lineage.
- **Aider, Continue, Cline, Amp, and Crush:** no equivalent blocking lifecycle
  surface was established in this survey. Their MCP, rules, commands, or
  extension support is not enough by itself.
- Any future host must be assessed from its current official documentation and
  real hook envelopes, not from marketplace claims alone.

## ODF features that could transfer to BAS

Port **policy and evidence**, not host plumbing. BAS already has constitution
injection, profiles, protected paths, per-edit format/lint, completion
typecheck/tests, block caps, specialists, and minimal file-backed state. TUI
parity is irrelevant: ordinary CLI and text output are sufficient for every
candidate below.

| Candidate | Fit and qualification |
| --------- | --------------------- |
| Substantive, fresh review artifact with changed-file coverage and aggregated diagnostics | Strongest meaningful addition: makes peer review required evidence rather than optional guidance. Can use Git's changed-file set, BAS's edit-marker timestamp, review artifact, and existing block counter; no in-process `HookState` needed. |
| Optional pre-flight research gate | Clean fit through the existing pre-tool hook. The artifact itself is the evidence; advisory warns while blocking profiles deny edits until it exists. |
| Project-specific acceptance checks | Extends the gate beyond typecheck/tests/lint for migration, API, generated-code, or architecture contracts. BAS's flat dotted config keys can express named checks without changing engine class. |
| Report-only `df verify` | Reuses the gate verdict before the Stop boundary without mutating retry state or requesting continuation. Provides the useful part of ODF's verify tool through an ordinary shell command. |
| Generated session-duty roster | Extends BAS's existing session-start banner with exact configured checks, review/pre-flight duties, docs-only scope, unchanged-tree behavior, and block budget. |

No-progress stand-down, mid-session weakening detection, dangerous-shell policy,
and agent-led initialization are possible follow-ups, not default candidates.
They add state or policy tradeoffs and need a concrete observed use case.

Do not port OpenCode's idle/synthetic/event/permission hooks, DSH's Cordis,
steer, approval, subagent, or preset wiring, in-memory `HookState`, custom
in-process tools, or a universal native-goal wrapper. BAS's existing host
feedback channels already provide their equivalents. Template-drift mirrors are
also unnecessary where BAS does not copy framework scaffolding into projects.

These are research candidates, not commitments. A concrete use case should choose
a feature first; no port is currently scheduled.

## Spike required before any future commitment

A host moving from "possible" to "supported" needs, at minimum:

1. Real session/edit/shell/completion envelopes captured from that host.
2. A primitive-by-primitive enforcement matrix, including documented degraded
   paths and host-owned block caps.
3. A durable-session-state design where hooks are short-lived processes.
4. Reviewer delegation and read-only restriction packaging.
5. Install, update, trust, and uninstall behavior.
6. Stubbed unit coverage plus live dogfooding on the actual host.

No spike is currently scheduled.

## Official references

- Pi: <https://pi.dev/docs/latest/extensions>
- Gemini CLI: <https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/index.md>
  and <https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md>
- Kimi Code:
  <https://www.kimi.com/code/docs/en/kimi-code-cli/customization/hooks> and
  <https://www.kimi.com/code/docs/en/kimi-code-cli/customization/plugins>
- Antigravity: <https://antigravity.google/docs/hooks> and
  <https://antigravity.google/docs/plugins>
- Goose: <https://goose-docs.ai/docs/guides/context-engineering/hooks>
- Copilot CLI:
  <https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference>
- Claude Code: <https://docs.anthropic.com/en/docs/claude-code/plugins> and
  <https://docs.anthropic.com/en/docs/claude-code/hooks>
- Codex CLI: <https://developers.openai.com/codex/plugins/build/> and
  <https://developers.openai.com/codex/hooks>
- Cursor: <https://cursor.com/docs/reference/plugins> and
  <https://cursor.com/docs/hooks>
