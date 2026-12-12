import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult, RunCommand } from "opencode-dev-framework/dist/core/host.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { probeProducerVersion } from "../src/init/attribution-init.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "odf-probe-version-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function stubRun(handler: (command: string[]) => CommandResult): RunCommand {
  return vi.fn(async (command: string[]) => handler(command));
}

const VERSION: CommandResult = {
  stdout: "v9.39.1\n",
  stderr: "",
  exitCode: 0,
  timedOut: false,
};

describe("probeProducerVersion", () => {
  it("prefers a directly runnable binary", async () => {
    const run = stubRun(() => VERSION);
    await expect(probeProducerVersion(dir, run, "eslint")).resolves.toEqual({
      ok: true,
      prefix: "eslint",
      version: "v9.39.1",
    });
  });

  it("falls back to npx --no-install when the direct probe fails", async () => {
    const run = stubRun((command) => {
      if (command[0] === "eslint") return { ...VERSION, exitCode: 127 };
      return VERSION;
    });
    await expect(probeProducerVersion(dir, run, "eslint")).resolves.toEqual({
      ok: true,
      prefix: "npx --no-install eslint",
      version: "v9.39.1",
    });
  });

  it("falls back when the direct probe times out", async () => {
    const run = stubRun((command) => {
      if (command[0] === "eslint") return { ...VERSION, timedOut: true };
      return VERSION;
    });
    await expect(probeProducerVersion(dir, run, "eslint")).resolves.toMatchObject({
      ok: true,
      prefix: "npx --no-install eslint",
    });
  });

  it("fails closed joining both errors when neither probe works", async () => {
    const run = stubRun((command) => {
      if (command[0] === "eslint") return { ...VERSION, timedOut: true };
      return { ...VERSION, exitCode: 1, stderr: "not installed" };
    });
    const result = await probeProducerVersion(dir, run, "eslint");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("timed out");
      expect(result.error).toContain("exit 1");
    }
  });

  it("probes in the target directory, not the process cwd", async () => {
    const seen: Array<{ command: string[]; options?: unknown }> = [];
    const run = (async (command: string[], options?: unknown) => {
      seen.push({ command, options });
      return VERSION;
    }) as RunCommand;
    await probeProducerVersion(dir, run, "eslint");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.command).toEqual(["eslint", "--version"]);
    expect(seen[0]?.options).toMatchObject({ cwd: dir });
  });
});
