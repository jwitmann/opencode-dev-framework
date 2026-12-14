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
   * The signal that killed the child, when it died by signal rather than by
   * exiting. `exitCode` is then the synthesized `1` (`code ?? 1`), so this is
   * the only way to tell "the test suite failed" from "the test suite never
   * finished" — reporting the former for the latter is a false claim.
   *
   * Set only where the host reports it (core `runCommand`, DSH). Pi's host
   * exec exposes `128 + signum` in the exit code and no signal name; naming
   * one would be a guess, so that path reports the code and says nothing
   * more. Pi *does* populate this through the core runner it falls back to
   * when the host has no `exec`.
   */
  signal?: string;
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
 * Live abort check (plan 33 WP-13). Reads `.aborted` fresh on every call —
 * callers must re-read it after each await rather than caching the boolean.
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
    child.on("close", (code, signal) => {
      finish({
        stdout,
        stderr,
        exitCode: code ?? 1,
        timedOut,
        ...(signal !== null ? { signal } : {}),
      });
    });
  });
