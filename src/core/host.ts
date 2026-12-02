/**
 * Host abstraction: how the plugin executes external commands.
 *
 * Unit tests inject a stubbed `RunCommand`; production wiring uses the
 * `runCommand` implementation below, which is compatible with both Node.js
 * and Bun (OpenCode loads plugins under Bun).
 */

import { spawn } from "node:child_process";

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** True when the process was killed because it exceeded the timeout. */
  timedOut: boolean;
  /**
   * True when the command was aborted via `signal` (plan 33 WP-13).
   * Cancellation is distinct from failure and success: callers must check
   * this flag before `exitCode`/`timedOut`. An aborted command never
   * resolves as an empty success, exit 127, or an ordinary red gate.
   */
  cancelled?: boolean;
}

export interface RunCommandOptions {
  cwd?: string;
  /** Timeout in seconds. The process is killed (SIGTERM) when exceeded. */
  timeout?: number;
  /**
   * AbortSignal threading cancellation (plan 33 WP-13). A pre-aborted
   * signal spawns nothing; an abort mid-run kills the child (SIGTERM).
   * Either way the promise resolves with `cancelled: true` — it never
   * rejects, matching the never-reject contract.
   */
  signal?: AbortSignal;
}

export type RunCommand = (command: string[], options?: RunCommandOptions) => Promise<CommandResult>;

/**
 * Live abort check (plan 33 WP-13). Reads `.aborted` fresh on every call:
 * unlike an inline `signal?.aborted === true` comparison placed after an
 * early return on the same expression (which TypeScript narrows to
 * `false`), this helper never goes stale under narrowing. An abort that
 * lands between two checks is always visible to the next call.
 */
export function isAbortedSignal(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

/**
 * Execute a command without a shell, capturing stdout/stderr.
 *
 * Never rejects: spawn failures resolve with exitCode 127 so callers can
 * treat "tool missing" like any other command failure.
 */
export const runCommand: RunCommand = (command, options = {}) =>
  new Promise((resolve) => {
    const [cmd, ...args] = command;
    let settled = false;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn>;
    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // The child may already be gone; finish still records the abort.
      }
      finish({ stdout, stderr, exitCode: 0, timedOut: false, cancelled: true });
    };

    const finish = (result: CommandResult) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (options.signal !== undefined) {
        options.signal.removeEventListener("abort", onAbort);
      }
      resolve(result);
    };

    // A pre-aborted signal spawns nothing: cancellation before work must
    // not cost a process (plan 33 WP-08/WP-13 pre-abort exits).
    if (isAbortedSignal(options.signal)) {
      finish({ stdout: "", stderr: "", exitCode: 0, timedOut: false, cancelled: true });
      return;
    }

    try {
      child = spawn(cmd, args, { cwd: options.cwd });
    } catch (error) {
      finish({ stdout, stderr: String(error), exitCode: 127, timedOut });
      return;
    }
    if (options.signal !== undefined) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (options.timeout !== undefined && options.timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, options.timeout * 1000);
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      finish({ stdout, stderr: stderr + String(error), exitCode: 127, timedOut });
    });
    child.on("close", (code) => {
      finish({ stdout, stderr, exitCode: code ?? 1, timedOut });
    });
  });
