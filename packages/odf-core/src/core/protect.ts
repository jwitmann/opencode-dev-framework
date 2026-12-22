/**
 * Guardrail logic: match tool calls against protected paths and dangerous
 * shell commands. Pure functions — the OpenCode hook wiring lives in
 * src/adapters/opencode/index.ts, the DSH wiring in src/adapters/dsh/,
 * and the Pi wiring in src/adapters/pi/.
 */

import { basename, isAbsolute, relative } from "node:path";
import { compileGlobMatchers } from "./command-utils.js";
import type { OpenCodePermission } from "./registry.js";
import type { Profile, ResolvedConfig } from "./types.js";

export type GuardDecision = "allow" | "warn" | "deny";

export interface GuardResult {
  decision: GuardDecision;
  reason?: string;
  /** The config glob or command pattern that matched, if any. */
  matchedPattern?: string;
}

/** Tools whose args carry a target file path. */
export const FILE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "patch"]);

/** Tools whose args carry a shell command. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "shell"]);

const PATH_ARG_KEYS = ["filePath", "path", "file"] as const;
const COMMAND_ARG_KEYS = ["command", "cmd", "script"] as const;

/** One token plus whether it came from inside quotes (prose, never an operator). */
interface ShellToken {
  text: string;
  quoted: boolean;
}

/**
 * Parser predicates hoisted to module scope (plan 33 WP-15): pure
 * functions of their input with no per-call state, so allocating them
 * per `extractRedirectTargets` call was pure overhead. `collectOperands`
 * stays per-call — it closes over the per-command token array.
 */
const tokenText = (t: ShellToken): string => t.text;
const isSeparator = (t: string): boolean => /^(?:&&|\|\||\n|[;|&()!<>]+)$/.test(t);
const isBareRedirect = (t: string): boolean => /^(?:\d*>>?\|?|&>>?\|?)$/.test(t);
/**
 * Two-character operator shapes worth keeping paired. Every other operator
 * character stands alone so a glued redirect after `)`, `;`, or `|`
 * (`(echo x)>.env`) still surfaces as its own token.
 */
const OPERATOR_PAIRS: ReadonlySet<string> = new Set([
  "&&",
  "||",
  ">>",
  "<<",
  ">|",
  ">&",
  "<&",
  "&>",
  "<>",
]);
/**
 * True for operator tokens only: a quoted word spelled `|` or `>` is prose,
 * never an operator. Operator tokens are emitted only from unquoted spans by
 * `tokenizeShell`.
 */
const isOperatorToken = (t: ShellToken | undefined): boolean =>
  t !== undefined && !t.quoted && (isSeparator(t.text) || isBareRedirect(t.text));
// Wrappers that pass through to the real command: `sudo tee`, `env A=B
// tee`, `VAR=val tee`, `/usr/bin/tee`. A bare `tee` elsewhere (prose,
// array contents) is not a command.
const isWrapper = (t: string): boolean =>
  /^(?:sudo|command|env|nice|nohup|stdbuf|time|xargs)$/.test(t) ||
  /^[A-Za-z_][A-Za-z0-9_]*=/.test(t);
const cmdBase = (t: string): string => t.split("/").pop() ?? t;
// A few shell commands take plain argv paths as write targets (no
// redirect involved): `cp`/`mv`/`install` write their last operand,
// `sed -i` rewrites every file operand, `ed`/`ex` edit their first.
const ARG_WRITERS_LAST: ReadonlySet<string> = new Set(["cp", "mv", "install"]);
const ARG_WRITERS_FIRST: ReadonlySet<string> = new Set(["ed", "ex"]);

export interface DangerousCommand {
  pattern: RegExp;
  /** Short name of the flagged command, e.g. "git push". No verdict claim. */
  what: string;
  /** Why it is flagged, e.g. "pushing is a deliberate user action". */
  why?: string;
}

/** Dangerous shell commands that guardrails flag. Reasons carry no verdict;
 * `enforce` adds "blocked" or "allowed with a warning" per protect_mode. */
export const DANGEROUS_COMMANDS: DangerousCommand[] = [
  { pattern: /\bgit\s+push\b/, what: "git push", why: "pushing is a deliberate user action" },
  {
    pattern: /\brm\s+(-\w*r\w*f\w*|-\w*f\w*r\w*)\b/,
    what: "recursive force delete (rm -rf)",
  },
  { pattern: /\bgit\s+reset\s+--hard\b/, what: "git reset --hard", why: "it discards work" },
  {
    pattern: /\bgit\s+clean\s+-\w*f\w*/,
    what: "git clean -f",
    why: "it deletes untracked files",
  },
  { pattern: /\bmkfs\b/, what: "mkfs", why: "it formats filesystems" },
  { pattern: /\bdd\s[^|]*\bof=/, what: "dd with of=", why: "it can overwrite devices/files" },
];

/** Extract the target file path from tool args, if present. */
export function extractFilePath(args: unknown): string | undefined {
  if (typeof args !== "object" || args === null) {
    return undefined;
  }
  for (const key of PATH_ARG_KEYS) {
    const value = (args as Record<string, unknown>)[key];
    if (typeof value === "string" && value !== "") {
      return value;
    }
  }
  return undefined;
}

/** Extract the shell command from tool args, if present. */
export function extractCommand(args: unknown): string | undefined {
  if (typeof args !== "object" || args === null) {
    return undefined;
  }
  for (const key of COMMAND_ARG_KEYS) {
    const value = (args as Record<string, unknown>)[key];
    if (typeof value === "string" && value !== "") {
      return value;
    }
  }
  return undefined;
}

/**
 * Heredoc span: `<<`/`<<-` marker (not a `<<<` herestring) through the line
 * that is exactly the delimiter. The body is stdin to the command, not shell
 * syntax — scanning it for redirects turns code (`->`, `> 120`) into phantom
 * file targets. Untouched when unterminated. The strip runs on the raw
 * command before tokenizing, so a literal `<<DELIM` inside quoted prose
 * still matches when a later bare `DELIM` line exists — accepted as rare.
 */
const HEREDOC_RE =
  /(?<!<)<<-?(?!<)[ \t]*(["']?)(\S+)\1[ \t]*\r?\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\r?$|\r?\n)/g;

/**
 * Length of a backslash-newline line continuation at `i` (0 when none).
 * The shell removes both characters; keeping them would fabricate a `"\n"`
 * token and break the word around it.
 */
function lineContinuationLength(command: string, i: number): number {
  if (command[i] !== "\\") return 0;
  if (command[i + 1] === "\n") return 2;
  if (command[i + 1] === "\r" && command[i + 2] === "\n") return 3;
  return 0;
}

/**
 * Read one quoted span starting at `start` (the opening quote). Single
 * quotes are literal until the closing quote; double quotes honor the
 * escapes that can hide a closing quote (`\"`, `\\`) and drop a
 * backslash-newline continuation. Unterminated spans run to the end of
 * the command. ANSI-C `$'…'` quoting is treated as POSIX single quotes
 * (no `\'` escapes) — accepted as rare.
 */
function readQuotedSpan(
  command: string,
  start: number,
  quote: string,
): { text: string; next: number } {
  let text = "";
  let i = start + 1;
  while (i < command.length) {
    const ch = command[i] ?? "";
    if (quote === '"') {
      const continued = lineContinuationLength(command, i);
      if (continued > 0) {
        i += continued;
        continue;
      }
      if (ch === "\\" && i + 1 < command.length) {
        const escaped = command[i + 1] ?? "";
        if (escaped === '"' || escaped === "\\") {
          text += escaped;
          i += 2;
          continue;
        }
      }
    }
    if (ch === quote) {
      return { text, next: i + 1 };
    }
    text += ch;
    i += 1;
  }
  return { text, next: command.length };
}

/**
 * Tokenize a shell command for redirect analysis. Quotes may open mid-word
 * (`--format='%H > x'`), so a quote is literal wherever it appears: quoted
 * and escaped spans join the surrounding word and never become operators.
 * Unquoted newlines are command boundaries (a `\n` separator token); known
 * two-character operators stay paired and other operator characters stand
 * alone, so glued redirects (`2>file`, `(echo x)>.env`) split into separate
 * tokens. A backslash-newline continuation is removed like the shell does.
 */
function tokenizeShell(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let text = "";
  let quoted = false;
  let started = false;
  const flush = (): void => {
    if (started) {
      tokens.push({ text, quoted });
      text = "";
      quoted = false;
      started = false;
    }
  };
  let i = 0;
  while (i < command.length) {
    const ch = command[i] ?? "";
    if (ch === "'" || ch === '"') {
      const span = readQuotedSpan(command, i, ch);
      text += span.text;
      quoted = true;
      started = true;
      i = span.next;
      continue;
    }
    const continued = lineContinuationLength(command, i);
    if (continued > 0) {
      i += continued;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      text += command[i + 1] ?? "";
      quoted = true;
      started = true;
      i += 2;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      flush();
      tokens.push({ text: "\n", quoted: false });
      i += ch === "\r" && command[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      i += 1;
      continue;
    }
    if (/[;|&()!<>]/.test(ch)) {
      flush();
      const pair = ch + (command[i + 1] ?? "");
      if (OPERATOR_PAIRS.has(pair)) {
        tokens.push({ text: pair, quoted: false });
        i += 2;
        continue;
      }
      tokens.push({ text: ch, quoted: false });
      i += 1;
      continue;
    }
    text += ch;
    started = true;
    i += 1;
  }
  flush();
  return tokens;
}

/**
 * Extract probable file-write targets from a shell command: filenames after
 * output redirections (`>`, `>>`, with optional fd/`&` prefixes, glued or
 * spaced) and operands of `tee` in command position. Heredocs (`<<`) and
 * herestrings (`<<<`) carry input, never a target, so they are ignored.
 * Token-based and deliberately over-collecting within a command tail: a
 * false negative would reopen a write path. Quote-aware wherever a quote
 * appears — including glued mid-word (`--format='%H > x'`) — so quoted
 * operators never become phantom targets (callers track every target as a
 * changed file, not just exact artifact matches).
 */
export function extractRedirectTargets(command: string): string[] {
  const targets: string[] = [];
  // Heredoc bodies are stdin, not shell: strip them before tokenizing so
  // code inside (`->`, `> 120`) never becomes a phantom file target.
  const scannable = command.replace(HEREDOC_RE, "");
  // Operators and separators stay visible as tokens so `tee` is only
  // honored in command position (not inside quoted prose).
  const tokens = tokenizeShell(scannable);
  const collectOperands = (from: number): string[] => {
    const operands: string[] = [];
    for (let j = from; j < tokens.length; j++) {
      const nextToken = tokens[j];
      if (nextToken === undefined) break;
      if (isOperatorToken(nextToken)) break;
      const next = tokenText(nextToken);
      if (!next.startsWith("-") && next !== "") operands.push(next);
    }
    return operands;
  };
  const hasInPlaceFlag = (from: number): boolean => {
    for (let j = from; j < tokens.length; j++) {
      const nextToken = tokens[j];
      if (nextToken === undefined || isOperatorToken(nextToken)) break;
      const next = tokenText(nextToken);
      if (next === "-i" || next === "--in-place" || /^-i./.test(next)) return true;
    }
    return false;
  };
  for (let i = 0; i < tokens.length; i++) {
    const tokenInfo = tokens[i];
    if (tokenInfo === undefined) continue;
    const token = tokenText(tokenInfo);
    const quoted = tokenInfo.quoted;
    const prevInfo = i === 0 ? undefined : tokens[i - 1];
    const prev = prevInfo === undefined ? "" : tokenText(prevInfo);
    // Quoted spans are prose, never operators — but a quoted/escaped word in
    // command position still executes (e.g. `\cp a .env`, `"tee" out.md`).
    const atCommand = i === 0 || isOperatorToken(prevInfo);
    const base = cmdBase(token);
    if (base === "tee" && (atCommand || isWrapper(prev))) {
      // `tee` writes every non-flag operand that follows it.
      for (const next of collectOperands(i + 1)) {
        if (next === "tee") break;
        targets.push(next);
      }
      continue;
    }
    if (atCommand && (ARG_WRITERS_LAST.has(base) || ARG_WRITERS_FIRST.has(base))) {
      const operands = collectOperands(i + 1);
      const pick = ARG_WRITERS_LAST.has(base) ? operands.at(-1) : operands[0];
      if (pick !== undefined) targets.push(pick);
      continue;
    }
    if (atCommand && base === "sed" && hasInPlaceFlag(i + 1)) {
      // First non-flag operand is the script; the rest are files.
      let skippedScript = false;
      for (const next of collectOperands(i + 1)) {
        if (!skippedScript) {
          skippedScript = true;
          continue;
        }
        targets.push(next);
      }
      continue;
    }
    if (!quoted && isBareRedirect(token)) {
      const nextInfo = tokens[i + 1];
      const nextText = nextInfo === undefined ? "" : tokenText(nextInfo);
      if (nextText !== "" && !isOperatorToken(nextInfo)) targets.push(nextText);
    }
  }
  return targets;
}

/**
 * Check a file path against the protected globs. Returns the matching
 * pattern, or undefined. Patterns without a slash also match basenames at
 * any depth (so `.env*` protects `config/.env.local` too). Matchers are
 * compiled once per config via the shared `compileGlobMatchers` cache.
 */
export function matchProtectedPath(
  config: ResolvedConfig,
  filePath: string,
  directory?: string,
): string | undefined {
  let candidate = filePath;
  if (directory !== undefined && isAbsolute(filePath)) {
    candidate = relative(directory, filePath);
  }
  candidate = candidate.replace(/^\.\//, "");
  const name = basename(candidate);

  for (const { pattern, match } of compileGlobMatchers(config.protect)) {
    if (match(candidate)) {
      return pattern;
    }
    if (!pattern.includes("/") && match(name)) {
      return pattern;
    }
  }
  return undefined;
}

/** Check a shell command against the dangerous-command list. */
export function matchDangerousCommand(command: string): DangerousCommand | undefined {
  return DANGEROUS_COMMANDS.find(({ pattern }) => pattern.test(command));
}

/**
 * Check whether the host OpenCode config already denies this tool.
 *
 * OpenCode's native `permission` config is a tool-to-mode object (e.g.
 * `{ edit: "deny", bash: "deny" }`). The plugin consults it only to avoid
 * double-blocking: if OpenCode already globally denies the tool a call
 * targets, the plugin stands down and lets OpenCode enforce the denial itself.
 *
 * The mapping from this plugin's tool names to OpenCode's permission keys is:
 * - file tools (edit/write/patch) -> `edit`
 * - shell tools (bash/shell) -> `bash`
 *
 * Only a literal `"deny"` mode stands the plugin down. OpenCode's `bash` may
 * instead be an object map (per-command), whose keys are ambiguous, so we
 * conservatively keep guarding there — at worst redundant noise, never a
 * crash or a missed block. Any non-object input (array, string, undefined) is
 * ignored, falling back to the plugin's own evaluation.
 */
function hostDenies(tool: string, hostPermissions: OpenCodePermission | undefined): boolean {
  if (
    hostPermissions === undefined ||
    typeof hostPermissions !== "object" ||
    Array.isArray(hostPermissions)
  ) {
    return false;
  }
  const key = FILE_TOOLS.has(tool) ? "edit" : SHELL_TOOLS.has(tool) ? "bash" : undefined;
  if (key === undefined) {
    return false;
  }
  return hostPermissions[key] === "deny";
}

function enforce(
  config: ResolvedConfig,
  what: string,
  matchedPattern: string,
  why?: string,
): GuardResult {
  const where = `(matched "${matchedPattern}")`;
  const detail = why !== undefined ? `: ${why}` : "";
  if (config.protect_mode === "deny") {
    return { decision: "deny", reason: `${what} is blocked ${where}${detail}`, matchedPattern };
  }
  return {
    decision: "warn",
    reason: `${what} ${where} — allowed with a warning (warn mode)${detail}`,
    matchedPattern,
  };
}

/**
 * Decide a file-path guard without touching tool args (plan 25 slice 4).
 * Harness-agnostic seam: the OpenCode adapter reaches it via `checkToolCall`,
 * the DSH adapter calls it directly with its own envelope extraction
 * (`file_path`, `apply_patch` headers). Same verdicts, same reason text —
 * one logic, two wirings.
 */
export function decideFileGuard(
  config: ResolvedConfig,
  filePath: string,
  directory?: string,
  hostPermissions?: OpenCodePermission,
  tool = "edit",
): GuardResult {
  if (config.profile === "off" || config.protect_off) {
    return { decision: "allow" };
  }
  if (hostDenies(tool, hostPermissions)) {
    return { decision: "allow" };
  }
  const pattern = matchProtectedPath(config, filePath, directory);
  if (pattern !== undefined) {
    return enforce(config, `${tool} on protected path "${filePath}"`, pattern);
  }
  return { decision: "allow" };
}

/**
 * Decide a shell-command guard without touching tool args (plan 25 slice 4).
 * Same sharing contract as `decideFileGuard`.
 */
export function decideShellGuard(
  config: ResolvedConfig,
  command: string,
  hostPermissions?: OpenCodePermission,
  tool = "bash",
): GuardResult {
  if (config.profile === "off" || config.protect_off) {
    return { decision: "allow" };
  }
  if (hostDenies(tool, hostPermissions)) {
    return { decision: "allow" };
  }
  const dangerous = matchDangerousCommand(command);
  if (dangerous !== undefined) {
    return enforce(
      config,
      `${tool} command (${dangerous.what})`,
      dangerous.pattern.source,
      dangerous.why,
    );
  }
  return { decision: "allow" };
}

/**
 * Evaluate a tool call against the guardrail config.
 *
 * Returns `allow` when protection is disabled (`off` profile or
 * `protect_off: true`), when the tool is not guarded, or when nothing
 * matched. Otherwise returns `deny` or `warn` per `protect_mode`.
 *
 * The optional `preparsed` carries a command string and redirect targets
 * the caller already derived from the same `args` (one hook parses once
 * and shares with both its artifact duty and this seam). Same-source
 * only: passing strings derived from anything else would evaluate a
 * different call. Omitted fields fall back to deriving from `args`,
 * so verdicts are identical with or without it.
 */
export interface PreparsedShell {
  /** Shell command already extracted from the same args. */
  command?: string;
  /** Redirect targets already parsed from that command. */
  redirectTargets?: string[];
}

export function checkToolCall(
  config: ResolvedConfig,
  tool: string,
  args: unknown,
  directory?: string,
  hostPermissions?: OpenCodePermission,
  preparsed?: PreparsedShell,
): GuardResult {
  if (config.profile === "off" || config.protect_off) {
    return { decision: "allow" };
  }

  if (FILE_TOOLS.has(tool)) {
    const filePath = extractFilePath(args);
    if (filePath === undefined) {
      return { decision: "allow" };
    }
    return decideFileGuard(config, filePath, directory, hostPermissions, tool);
  }

  if (SHELL_TOOLS.has(tool)) {
    const command = preparsed?.command ?? extractCommand(args);
    if (command === undefined) {
      return { decision: "allow" };
    }
    const shellVerdict = decideShellGuard(config, command, hostPermissions, tool);
    if (shellVerdict.decision !== "allow") {
      return shellVerdict;
    }
    // Shell writes bypass file-tool hooks by design (redirects, tee, cp/mv
    // overwrite the target without tripping an edit tool). DSH/Pi already
    // tier redirect targets through the file guard; the OpenCode backstop
    // reaches the same seam here so one logic covers all three wirings.
    const targets = preparsed?.redirectTargets ?? extractRedirectTargets(command);
    for (const target of targets) {
      const fileVerdict = decideFileGuard(config, target, directory, hostPermissions, tool);
      if (fileVerdict.decision !== "allow") {
        return fileVerdict;
      }
    }
    return { decision: "allow" };
  }

  return { decision: "allow" };
}

/**
 * Phase 25 (permission spike, items 25.1/25.2): adapt a native
 * `permission.evaluate` event to the guardrail verdict. Maps the observed engine shapes (spike 25.1, OpenCode v2.0.26 —
 * recorded in docs/plans/08-notes.md, never guessed):
 * - action `"edit"` (covers edit/write/patch tools) with `resources[0]` =
 *   the target file path (repo-relative).
 * - action `"shell"` (covers bash/shell tools) with `resources[0]` = the
 *   shell command string.
 *
 * Returns the guardrail verdict (`deny`/`warn`) or `null` when the mapper
 * abstains (unknown action, empty resources, protection off, or no match) —
 * `null` leaves the engine verdict untouched so the engine default wins.
 * Never returns `allow`: the mapper can only deny, warn, or abstain, so it
 * can never weaken host/engine enforcement.
 */
export function toPermissionGuard(
  config: ResolvedConfig,
  action: string,
  resources: ReadonlyArray<string>,
  directory?: string,
  preparsed?: PreparsedShell,
): GuardResult | null {
  if (config.profile === "off" || config.protect_off) {
    return null;
  }
  if (resources.length === 0) {
    return null;
  }
  if (action === "edit") {
    const result = checkToolCall(config, "edit", { filePath: resources[0] }, directory, undefined);
    return result.decision === "allow" ? null : result;
  }
  if (action === "shell") {
    const result = checkToolCall(
      config,
      "bash",
      { command: resources[0] },
      directory,
      undefined,
      preparsed,
    );
    return result.decision === "allow" ? null : result;
  }
  return null;
}

/**
 * What a guard *evaluation failure* (not a verdict — an exception) does.
 * Profile-dependent like every other enforcement decision: advisory and
 * off report and allow; standard/strict fail closed (unknown =
 * untrusted). Pure for testability. (`off` never reaches evaluation —
 * the kill switch returns first — but mapping it to allow keeps the
 * helper safe under any future call ordering.) Shared by all three
 * adapters — OpenCode (permission.evaluate + execute.before), DSH, and Pi
 * (previously a per-adapter twin in DSH/Pi).
 */
export function guardErrorDecision(profile: Profile): "allow" | "deny" {
  return profile === "advisory" || profile === "off" ? "allow" : "deny";
}
