/**
 * Guardrail logic: match tool calls against protected paths and dangerous
 * shell commands. Pure functions — the OpenCode hook wiring lives in
 * src/adapters/opencode/index.ts, the DSH wiring in src/adapters/dsh/,
 * and the Pi wiring in src/adapters/pi/.
 */

import { posix } from "node:path";
import { matchGlobPatterns } from "./command-utils.js";
import type { OpenCodePermission } from "./registry.js";
import type { Profile, ResolvedConfig } from "./types.js";

export type GuardDecision = "allow" | "warn" | "deny";

export interface GuardResult {
  decision: GuardDecision;
  reason?: string;
  /** The config glob or dangerous-command label that matched, if any. */
  matchedPattern?: string;
}

/** Tools whose args carry a target file path. */
export const FILE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "patch"]);

/** Tools whose args carry a shell command. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "shell"]);

const PATH_ARG_KEYS = ["filePath", "path", "file"] as const;
const COMMAND_ARG_KEYS = ["command", "cmd", "script"] as const;

/** One token plus whether it came from inside quotes (prose, never an operator). */
export interface ShellToken {
  text: string;
  quoted: boolean;
}

/** One simple shell command: resolved command head plus argument tokens. */
export interface ShellCommand {
  base: string;
  args: readonly ShellToken[];
}

/**
 * Parser predicates hoisted to module scope (plan 33 WP-15): pure
 * functions of their input with no per-call state, so allocating them
 * per `extractRedirectTargets` call was pure overhead.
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
/** Tokens that end one simple command and start another. */
const isCommandBoundaryToken = (t: ShellToken | undefined): boolean =>
  t !== undefined && !t.quoted && /^(?:&&|\|\||\n|[;|&()!`])$/.test(t.text);
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const isEnvAssignment = (t: string): boolean => ASSIGNMENT_RE.test(t);
const SHELL_KEYWORDS: ReadonlySet<string> = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "for",
  "in",
  "case",
  "esac",
  "function",
  "select",
]);
/**
 * Wrappers that pass through to the real command. Each maps to the options
 * that consume a following argument, so `sudo -u root cp a .env` still finds
 * `cp` as the command head. Assignment prefixes (`VAR=val`) are skipped in
 * `skipCommandPrefixes`, not here.
 */
const WRAPPER_ARG_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: new Set([
    "-u",
    "--user",
    "-g",
    "--group",
    "-h",
    "--host",
    "-p",
    "--prompt",
    "-C",
    "--close-from",
    "-T",
    "--command-timeout",
    "-r",
    "--role",
    "-t",
    "--type",
    "-U",
    "--other-user",
  ]),
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  nice: new Set(["-n", "--adjustment"]),
  command: new Set(),
  nohup: new Set(),
  stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
  time: new Set(["-f", "--format", "-o", "--output"]),
  xargs: new Set([
    "-a",
    "--arg-file",
    "-d",
    "--delimiter",
    "-E",
    "--eof",
    "-I",
    "--replace",
    "-L",
    "--max-lines",
    "-n",
    "--max-args",
    "-P",
    "--max-procs",
    "-s",
    "--max-chars",
    "--process-slot-var",
  ]),
};
const SHELL_BASES: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "ash",
  "fish",
]);
const MAX_SHELL_NESTING = 8;
const cmdBase = (t: string): string => posix.basename(t);
// A few shell commands take plain argv paths as write targets (no
// redirect involved): `cp`/`mv`/`install` write their last operand,
// `sed -i` rewrites every file operand, `ed`/`ex` edit their first.
const ARG_WRITERS_LAST: ReadonlySet<string> = new Set(["cp", "mv", "install"]);
const ARG_WRITERS_FIRST: ReadonlySet<string> = new Set(["ed", "ex"]);
const isInPlaceFlag = (text: string): boolean =>
  text === "--in-place" ||
  text.startsWith("--in-place=") ||
  /^-[A-Za-z]*i(?:[A-Za-z]+|\..*)?$/.test(text);
const FIND_EXEC_MARKERS: ReadonlySet<string> = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const GIT_GLOBAL_ARG_OPTIONS: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--super-prefix",
  "--config-env",
  "--attr-source",
]);

export interface DangerousCommand {
  /** Short name of the flagged command, e.g. "git push". No verdict claim. */
  what: string;
  /** Why it is flagged, e.g. "pushing is a deliberate user action". */
  why?: string;
  /** Token-aware matcher over one simple command. */
  matches: (command: ShellCommand) => boolean;
}

/**
 * Dangerous shell commands that guardrails flag. Reasons carry no verdict;
 * `enforce` adds "blocked" or "allowed with a warning" per protect_mode.
 */
export const DANGEROUS_COMMANDS: DangerousCommand[] = [
  {
    what: "git push",
    why: "pushing is a deliberate user action",
    matches: ({ base, args }) => base === "git" && gitSubcommand(args) === "push",
  },
  {
    what: "recursive force delete (rm -rf)",
    matches: ({ base, args }) => base === "rm" && isRecursiveForceRm(args),
  },
  {
    what: "git reset --hard",
    why: "it discards work",
    matches: ({ base, args }) => {
      const rest = base === "git" ? gitSubcommandArgs(args, "reset") : undefined;
      return rest !== undefined && hasFlagBeforeDoubleDash(rest, (text) => text === "--hard");
    },
  },
  {
    what: "git clean -f",
    why: "it deletes untracked files",
    matches: ({ base, args }) => {
      const rest = base === "git" ? gitSubcommandArgs(args, "clean") : undefined;
      if (rest === undefined) return false;
      const force = hasFlagBeforeDoubleDash(
        rest,
        (text) => text === "--force" || (/^-[^-]/.test(text) && text.includes("f")),
      );
      const dryRun = hasFlagBeforeDoubleDash(
        rest,
        (text) => text === "--dry-run" || (/^-[^-]/.test(text) && text.includes("n")),
      );
      return force && !dryRun;
    },
  },
  {
    what: "mkfs",
    why: "it formats filesystems",
    matches: ({ base }) => /^mkfs(?:\.|$)/.test(base),
  },
  {
    what: "dd with of=",
    why: "it can overwrite devices/files",
    matches: ({ base, args }) => base === "dd" && args.some((arg) => arg.text.startsWith("of=")),
  },
];

function gitSubcommandIndex(args: readonly ShellToken[]): number | undefined {
  let i = 0;
  while (i < args.length) {
    const text = args[i]?.text ?? "";
    if (text === "--") {
      i += 1;
      break;
    }
    if (!text.startsWith("-")) break;
    i += 1;
    if (GIT_GLOBAL_ARG_OPTIONS.has(text) && i < args.length) i += 1;
  }
  return i < args.length ? i : undefined;
}

function gitSubcommand(args: readonly ShellToken[]): string | undefined {
  const index = gitSubcommandIndex(args);
  return index === undefined ? undefined : args[index]?.text;
}

function gitSubcommandArgs(
  args: readonly ShellToken[],
  name: string,
): readonly ShellToken[] | undefined {
  const index = gitSubcommandIndex(args);
  if (index === undefined || args[index]?.text !== name) return undefined;
  return args.slice(index + 1);
}

function hasFlagBeforeDoubleDash(
  args: readonly ShellToken[],
  predicate: (text: string) => boolean,
): boolean {
  for (const arg of args) {
    if (arg.text === "--") return false;
    if (predicate(arg.text)) return true;
  }
  return false;
}

function isRecursiveForceRm(args: readonly ShellToken[]): boolean {
  let recursive = false;
  let force = false;
  for (const arg of args) {
    const text = arg.text;
    if (text === "--") break;
    if (text === "--recursive") {
      recursive = true;
      continue;
    }
    if (text === "--force") {
      force = true;
      continue;
    }
    if (text.startsWith("-") && !text.startsWith("--") && text !== "-") {
      if (text.includes("r") || text.includes("R")) recursive = true;
      if (text.includes("f")) force = true;
    }
  }
  return recursive && force;
}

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

/**
 * File paths named by patch-text headers (`*** Add File`, `*** Update File`,
 * `*** Move to`, `*** Delete File`), in header order without deduplication.
 * Shared by DSH `apply_patch` (`input`) and OpenCode `patch` (`patchText`).
 */
export function extractPatchPaths(text: unknown): string[] {
  if (typeof text !== "string") return [];
  const paths: string[] = [];
  for (const match of text.matchAll(
    /^\*\*\* (?:Add File|Update File|Move to|Delete File): (.+)$/gm,
  )) {
    const path = match[1]?.trim() ?? "";
    if (path !== "") paths.push(path);
  }
  return paths;
}

/**
 * All file paths a file-tool call targets (deduplicated, in order): for
 * `{ patchText }` (OpenCode `patch`) every patch header target; otherwise
 * the single `extractFilePath` value. Used by OpenCode guard/lint seams so
 * multi-file `patch` never bypasses path-based checks.
 */
export function extractFilePaths(args: unknown): string[] {
  if (typeof args === "object" && args !== null) {
    const patchText = (args as Record<string, unknown>).patchText;
    if (typeof patchText === "string") {
      return [...new Set(extractPatchPaths(patchText))];
    }
  }
  const filePath = extractFilePath(args);
  return filePath === undefined ? [] : [filePath];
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
 * the command. ANSI-C `$'…'` and locale `$"…"` prefixes are dropped by
 * the tokenizer, and the span is read as POSIX single/double quotes — accepted
 * as rare.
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
    if (ch === "$" && (command[i + 1] === "'" || command[i + 1] === '"')) {
      // ANSI-C / locale quote prefix: the `$` is not part of the word.
      i += 1;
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
    if (ch === "`") {
      flush();
      tokens.push({ text: "`", quoted: false });
      i += 1;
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

/** Strip heredoc bodies before shell-syntax scanning. */
function stripHeredocs(command: string): string {
  return command.replace(HEREDOC_RE, "");
}

/** Index after a redirect operator and its (single) target token. */
function nextAfterRedirect(tokens: readonly ShellToken[], operatorIndex: number): number {
  const next = tokens[operatorIndex + 1];
  return next !== undefined && !isOperatorToken(next) ? operatorIndex + 2 : operatorIndex + 1;
}

/** A bare fd word (`2`) immediately followed by a redirect operator (`2>file`). */
function isFdRedirectPrefix(tokens: readonly ShellToken[], index: number): boolean {
  const token = tokens[index];
  const next = tokens[index + 1];
  return (
    token !== undefined &&
    /^\d+$/.test(token.text) &&
    next !== undefined &&
    isOperatorToken(next) &&
    !isCommandBoundaryToken(next)
  );
}

/** Advance past one wrapper's option flags (and the args those flags consume). */
function skipWrapperOptions(
  tokens: readonly ShellToken[],
  start: number,
  argOptions: ReadonlySet<string>,
): number {
  let i = start;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === undefined || isOperatorToken(token)) break;
    const text = token.text;
    if (text === "--") {
      i += 1;
      break;
    }
    if (!text.startsWith("-")) break;
    i += 1;
    if (text.includes("=")) continue;
    if (argOptions.has(text) && i < tokens.length) {
      const arg = tokens[i];
      if (arg !== undefined && !isOperatorToken(arg)) i += 1;
    }
  }
  return i;
}

/**
 * Skip command-prefix syntax — keywords, assignments, wrappers, and leading
 * redirects — to the index of the command head that actually executes.
 * Returns a boundary/operator token index when the segment has no command.
 */
function skipCommandPrefixes(tokens: readonly ShellToken[], start: number): number {
  let i = start;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === undefined || isCommandBoundaryToken(token)) return i;
    if (isOperatorToken(token)) {
      i = nextAfterRedirect(tokens, i);
      continue;
    }
    if (isFdRedirectPrefix(tokens, i)) {
      i = nextAfterRedirect(tokens, i + 1);
      continue;
    }
    const text = token.text;
    if (SHELL_KEYWORDS.has(text) || text === "{" || text === "}") {
      i += 1;
      continue;
    }
    if (isEnvAssignment(text)) {
      i += 1;
      continue;
    }
    const argOptions = WRAPPER_ARG_OPTIONS[cmdBase(text)];
    if (argOptions !== undefined) {
      i = skipWrapperOptions(tokens, i + 1, argOptions);
      continue;
    }
    return i;
  }
  return i;
}

/** Token indices that are the head of a simple command. */
function commandHeadIndices(tokens: readonly ShellToken[]): Set<number> {
  const heads = new Set<number>();
  for (let i = 0; i < tokens.length; i += 1) {
    if (i !== 0 && !isCommandBoundaryToken(tokens[i - 1])) continue;
    const head = skipCommandPrefixes(tokens, i);
    const token = tokens[head];
    if (token !== undefined && !isCommandBoundaryToken(token) && !isOperatorToken(token)) {
      heads.add(head);
    }
  }
  return heads;
}

/** Argument tokens of the simple command at `head`, skipping redirects. */
function commandArgs(tokens: readonly ShellToken[], head: number): ShellToken[] {
  const args: ShellToken[] = [];
  let i = head + 1;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === undefined || isCommandBoundaryToken(token)) break;
    if (isOperatorToken(token)) {
      i = nextAfterRedirect(tokens, i);
      continue;
    }
    if (isFdRedirectPrefix(tokens, i)) {
      i = nextAfterRedirect(tokens, i + 1);
      continue;
    }
    args.push(token);
    i += 1;
  }
  return args;
}

/** Script argument of `sh -c` / `bash -lc` style invocations, if present. */
function nestedShellScript(args: readonly ShellToken[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === undefined) break;
    const text = token.text;
    if (text === "--") return undefined;
    if (!text.startsWith("-") || text.startsWith("--")) continue;
    if (text === "-c" || (/^-[A-Za-z]+$/.test(text) && text.slice(1).includes("c"))) {
      return args[i + 1]?.text;
    }
  }
  return undefined;
}

/** Commands embedded in `find -exec ...` / `-execdir` / `-ok` arguments. */
function findExecCommands(args: readonly ShellToken[]): ShellToken[][] {
  const commands: ShellToken[][] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (!FIND_EXEC_MARKERS.has(args[i]?.text ?? "")) continue;
    const nested: ShellToken[] = [];
    let j = i + 1;
    for (; j < args.length; j += 1) {
      const token = args[j];
      if (token === undefined) break;
      if (token.text === ";" || token.text === "+") break;
      nested.push(token);
    }
    if (nested.length > 0) commands.push(nested);
    i = j;
  }
  return commands;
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
 *
 * Coverage is heuristic by design: wrappers (`sudo cp`, `env X=1 tee`),
 * `sh -c`/`eval` scripts (bounded depth), and argv writers are recognized;
 * variable expansion (`$f`), globbing, and arbitrary interpreter writes are
 * not.
 */
export function extractRedirectTargets(command: string): string[] {
  return extractRedirectTargetsFromText(command, 0);
}

function extractRedirectTargetsFromText(command: string, depth: number): string[] {
  return extractRedirectTokens(tokenizeShell(stripHeredocs(command)), depth);
}

function extractRedirectTokens(tokens: readonly ShellToken[], depth: number): string[] {
  const targets: string[] = [];
  const commandHeads = commandHeadIndices(tokens);
  for (let i = 0; i < tokens.length; i += 1) {
    const tokenInfo = tokens[i];
    if (tokenInfo === undefined) continue;
    const token = tokenText(tokenInfo);
    const quoted = tokenInfo.quoted;
    // Quoted spans are prose, never operators — but a quoted/escaped word in
    // command position still executes (e.g. `\cp a .env`, `"tee" out.md`).
    if (commandHeads.has(i)) {
      const base = cmdBase(token);
      const args = commandArgs(tokens, i);
      if (depth < MAX_SHELL_NESTING && SHELL_BASES.has(base)) {
        const script = nestedShellScript(args);
        if (script !== undefined) {
          targets.push(...extractRedirectTargetsFromText(script, depth + 1));
        }
        continue;
      }
      if (depth < MAX_SHELL_NESTING && base === "eval") {
        const script = args.map(tokenText).join(" ");
        if (script !== "") {
          targets.push(...extractRedirectTargetsFromText(script, depth + 1));
        }
        continue;
      }
      if (depth < MAX_SHELL_NESTING && base === "find") {
        for (const nested of findExecCommands(args)) {
          targets.push(...extractRedirectTokens(nested, depth + 1));
        }
        continue;
      }
      const operands = args.map(tokenText).filter((next) => !next.startsWith("-") && next !== "");
      if (base === "tee") {
        // `tee` writes every non-flag operand that follows it.
        for (const next of operands) {
          if (next === "tee") break;
          targets.push(next);
        }
        continue;
      }
      if (ARG_WRITERS_LAST.has(base) || ARG_WRITERS_FIRST.has(base)) {
        const pick = ARG_WRITERS_LAST.has(base) ? operands.at(-1) : operands[0];
        if (pick !== undefined) targets.push(pick);
        continue;
      }
      if (base === "sed" && args.some((arg) => isInPlaceFlag(arg.text))) {
        // First non-flag operand is the script; the rest are files.
        let skippedScript = false;
        for (const next of operands) {
          if (!skippedScript) {
            skippedScript = true;
            continue;
          }
          targets.push(next);
        }
        continue;
      }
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
 * Check a file path against the protected globs through the shared
 * `matchGlobPatterns` semantics (basename fallback for slash-less patterns,
 * shared matcher cache). Returns the matching pattern, or undefined.
 */
export function matchProtectedPath(
  config: ResolvedConfig,
  filePath: string,
  directory?: string,
): string | undefined {
  return matchGlobPatterns(config.protect, filePath, directory);
}

/** Check a shell command against the dangerous-command list. */
export function matchDangerousCommand(command: string): DangerousCommand | undefined {
  return matchDangerousTokens(tokenizeShell(stripHeredocs(command)), 0);
}

function matchDangerousTokens(
  tokens: readonly ShellToken[],
  depth: number,
): DangerousCommand | undefined {
  const heads = commandHeadIndices(tokens);
  for (let head = 0; head < tokens.length; head += 1) {
    if (!heads.has(head)) continue;
    const token = tokens[head];
    if (token === undefined) continue;
    const base = cmdBase(token.text);
    const args = commandArgs(tokens, head);
    const match = DANGEROUS_COMMANDS.find(({ matches }) => matches({ base, args }));
    if (match !== undefined) return match;
    if (depth >= MAX_SHELL_NESTING) continue;
    if (SHELL_BASES.has(base)) {
      const script = nestedShellScript(args);
      if (script !== undefined) {
        const nested = matchDangerousTokens(tokenizeShell(stripHeredocs(script)), depth + 1);
        if (nested !== undefined) return nested;
      }
    } else if (base === "eval") {
      const script = args.map(tokenText).join(" ");
      if (script !== "") {
        const nested = matchDangerousTokens(tokenizeShell(stripHeredocs(script)), depth + 1);
        if (nested !== undefined) return nested;
      }
    } else if (base === "find") {
      for (const nestedTokens of findExecCommands(args)) {
        const nested = matchDangerousTokens(nestedTokens, depth + 1);
        if (nested !== undefined) return nested;
      }
    }
  }
  return undefined;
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
    return enforce(config, `${tool} command (${dangerous.what})`, dangerous.what, dangerous.why);
  }
  return { decision: "allow" };
}

/** Shell command and redirect targets already derived from the same args. */
export interface PreparsedShell {
  /** Shell command already extracted from the same args. */
  command?: string;
  /** Redirect targets already parsed from that command. */
  redirectTargets?: string[];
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
    const filePaths = extractFilePaths(args);
    for (const filePath of filePaths) {
      const verdict = decideFileGuard(config, filePath, directory, hostPermissions, tool);
      if (verdict.decision !== "allow") {
        return verdict;
      }
    }
    return { decision: "allow" };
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
 * `permission.evaluate` event to the guardrail verdict. Maps the engine shapes:
 * - action `"edit"` (covers edit/write/patch and Code Mode `file()`/`Bun`
 *   writes via `FileWrite.authorize`) with `resources` = ALL target file
 *   paths — every entry is checked, never just `resources[0]`.
 * - action `"shell"` with `resources` = per-command-segment strings from
 *   `ShellPermissions.requests` — every segment is checked.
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
    for (const resource of resources) {
      const result = checkToolCall(config, "edit", { filePath: resource }, directory, undefined);
      if (result.decision !== "allow") {
        return result;
      }
    }
    return null;
  }
  if (action === "shell") {
    for (let i = 0; i < resources.length; i += 1) {
      const segment = resources[i];
      if (segment === undefined) continue;
      const result = checkToolCall(
        config,
        "bash",
        { command: segment },
        directory,
        undefined,
        i === 0 ? preparsed : undefined,
      );
      if (result.decision !== "allow") {
        return result;
      }
    }
    return null;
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
