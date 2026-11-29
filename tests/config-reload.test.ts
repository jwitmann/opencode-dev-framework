import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, loadConfig } from "../src/core/config";
import { loadConstitution } from "../src/core/rules";
import { type HookState, reloadConfigIfChanged } from "../src/core/run-hooks";

vi.mock("../src/core/rules", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/rules")>();
  return { ...original, loadConstitution: vi.fn() };
});

describe("config reload generations", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "odf-reload-"));
    clearConfigCache();
    vi.mocked(loadConstitution).mockReset();
  });

  afterEach(() => {
    clearConfigCache();
    rmSync(directory, { recursive: true, force: true });
  });

  function writeProfile(profile: string): void {
    writeFileSync(join(directory, ".dev-framework.yml"), `profile: ${profile}\n`, "utf8");
    clearConfigCache();
  }

  it("does not let an older reload overwrite a newer committed config", async () => {
    writeProfile("standard");
    const state = {
      directory,
      config: loadConfig(directory),
      constitution: null,
      configMtime: undefined,
      lastConfigCheck: 0,
    } as HookState;
    let resolveOlder!: (value: { constitution: string; source: "custom" }) => void;
    let resolveNewer!: (value: { constitution: string; source: "custom" }) => void;
    const older = new Promise<{ constitution: string; source: "custom" }>((resolve) => {
      resolveOlder = resolve;
    });
    const newer = new Promise<{ constitution: string; source: "custom" }>((resolve) => {
      resolveNewer = resolve;
    });
    vi.mocked(loadConstitution).mockImplementation(async (config) => {
      if (config.profile === "advisory") {
        return older;
      }
      return newer;
    });

    writeProfile("advisory");
    state.lastConfigCheck = 0;
    state.configMtime = undefined;
    const first = reloadConfigIfChanged(state);
    writeProfile("strict");
    state.lastConfigCheck = 0;
    state.configMtime = undefined;
    const second = reloadConfigIfChanged(state);

    resolveNewer({ constitution: "new", source: "custom" });
    await second;
    expect(state.config.profile).toBe("strict");
    expect(state.constitution).toBe("new");
    resolveOlder({ constitution: "old", source: "custom" });
    await first;
    expect(state.config.profile).toBe("strict");
    expect(state.constitution).toBe("new");
  });
});
