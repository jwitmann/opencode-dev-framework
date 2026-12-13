import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearConfigCache, loadConfig } from "../src/core/config";
import { renderStatus } from "../src/core/format-status";
import { createChangedFileTracker } from "../src/core/gate";
import type { HookState } from "../src/core/registry";

describe("renderStatus format honesty", () => {
  let dir: string;
  let cleanup: () => void;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "df-status-"));
    cleanup = () => rmSync(dir, { recursive: true, force: true });
  });

  afterEach(() => {
    cleanup();
    clearConfigCache();
  });

  it("marks on_edit.format as reserved since no format runner exists", () => {
    writeFileSync(
      join(dir, ".opencode-dev-framework.yml"),
      ["profile: standard", "commands:", "  format: gofumpt -w {file}", ""].join("\n"),
    );
    const config = loadConfig(dir);
    const status = renderStatus(config);
    expect(status).toContain("format: true (ignored — formatting is OpenCode core's job)");
    expect(status).toContain("format: (ignored — formatting is OpenCode core's job)");
    expect(status).toContain("gofumpt -w {file}");
  });

  it("names the adapter formatter when the host formats (DSH intent)", () => {
    writeFileSync(join(dir, ".opencode-dev-framework.yml"), "profile: standard\n");
    const config = loadConfig(dir);
    const status = renderStatus(config, null, {
      formatOwner: "adapter",
    });
    expect(status).not.toContain("OpenCode core's job");
    expect(status).toContain(
      "format: true (run by this adapter — format-then-lint in post-execute)",
    );
    expect(status).toContain("format: (run by this adapter — format-then-lint in post-execute)");
  });

  it("renders last-evaluation attribution block rows from state (slice 6)", () => {
    writeFileSync(join(dir, ".opencode-dev-framework.yml"), "profile: standard\n");
    const config = loadConfig(dir);
    const state = {
      directory: dir,
      config,
      log: async () => {},
      run: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
      tracker: createChangedFileTracker(),
      constitution: null,
      blockCounts: new Map<string, number>(),
      attributionRows: {
        rows: [
          "- attribution:beta (scope packages/b): skipped — out-of-scope (no changed files in scope) · 0 changed file(s) in scope",
        ],
      },
    } as unknown as HookState;
    const status = renderStatus(config, state);
    expect(status).toContain("Attribution blocks (last gate evaluation):");
    expect(status).toContain("attribution:beta (scope packages/b): skipped");
  });

  it("omits the attribution rows section when none were recorded", () => {
    writeFileSync(join(dir, ".opencode-dev-framework.yml"), "profile: standard\n");
    const config = loadConfig(dir);
    const state = {
      directory: dir,
      config,
      log: async () => {},
      run: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
      tracker: createChangedFileTracker(),
      constitution: null,
      blockCounts: new Map<string, number>(),
      attributionRows: { rows: undefined },
    } as unknown as HookState;
    expect(renderStatus(config, state)).not.toContain("Attribution blocks");
  });
});
