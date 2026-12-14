import { describe, expect, it } from "vitest";
import { runCommand } from "../src/core/host";

describe("runCommand cancellation (plan 33 WP-13)", () => {
  it("a pre-aborted signal spawns nothing and resolves cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    // An unresolvable binary would exit 127 if spawned: `cancelled`
    // proves the spawn never happened.
    const result = await runCommand(["definitely-not-a-real-binary-xyz"], {
      signal: controller.signal,
    });
    expect(result.cancelled).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
  });

  it("an abort mid-run kills the child and resolves cancelled, not failed", async () => {
    const controller = new AbortController();
    const pending = runCommand([process.execPath, "-e", "setTimeout(() => {}, 30000);"], {
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    const result = await pending;
    expect(result.cancelled).toBe(true);
    expect(result.timedOut).toBe(false);
    // Cancellation is neither failure nor success-by-exit-code: the flag
    // carries the meaning, so exit 0 here must never read as a pass.
  });

  it("a normal run resolves without the cancelled flag", async () => {
    const result = await runCommand([process.execPath, "-e", "console.log('hi');"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("hi");
    expect(result.cancelled).toBeUndefined();
    expect(result.timedOut).toBe(false);
  });

  it("timeout still reports timeout, not cancellation", async () => {
    const result = await runCommand([process.execPath, "-e", "setTimeout(() => {}, 5000);"], {
      timeout: 0.05,
    });
    expect(result.timedOut).toBe(true);
    expect(result.cancelled).toBeUndefined();
  });

  it("a child killed by signal reports the signal, not a bare exit code", async () => {
    // Self-signalled, so no external killer is needed: `code` arrives as
    // null and exits as 1, which used to read as "the suite failed".
    const result = await runCommand([
      process.execPath,
      "-e",
      "process.kill(process.pid, 'SIGTERM');",
    ]);
    expect(result.signal).toBe("SIGTERM");
    expect(result.exitCode).toBe(1);
    expect(result.timedOut).toBe(false);
    expect(result.cancelled).toBeUndefined();
  });

  it("a normal exit carries no signal", async () => {
    const result = await runCommand([process.execPath, "-e", "process.exit(2);"]);
    expect(result.signal).toBeUndefined();
    expect(result.exitCode).toBe(2);
  });

  it("an aborted command never resolves as an empty success", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runCommand([process.execPath, "-e", "console.log('hi');"], {
      signal: controller.signal,
    });
    // Empty output with exit 0 looks exactly like success — only the
    // flag distinguishes it, so it must always be set on this path.
    expect(result.stdout).toBe("");
    expect(result.cancelled).toBe(true);
  });
});
