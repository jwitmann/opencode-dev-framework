import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import {
  checkConfigEnforceable,
  clearConfigCache,
  DEFAULT_PROTECT,
  docHasNativeKeys,
  findConfigFile,
  hasMeaningfulChecks,
  loadConfig,
  mapFlatConfig,
  resolveConfig,
  splitGlobs,
} from "../src/core/config";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "odf-config-"));
  clearConfigCache();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(name: string, content: string): void {
  writeFileSync(join(dir, name), content);
}

describe("findConfigFile", () => {
  it("returns undefined when no config file exists", () => {
    expect(findConfigFile(dir)).toBeUndefined();
  });

  it("prefers .dev-framework.yml over the legacy name", () => {
    write(".dev-framework.yml", "profile: strict\n");
    write(".opencode-dev-framework.yml", "profile: advisory\n");
    expect(findConfigFile(dir)).toBe(join(dir, ".dev-framework.yml"));
    expect(loadConfig(dir).profile).toBe("strict");
  });

  it("still loads the legacy name when it is the only file", () => {
    write(".opencode-dev-framework.yml", "profile: advisory\n");
    expect(findConfigFile(dir)).toBe(join(dir, ".opencode-dev-framework.yml"));
    expect(loadConfig(dir).profile).toBe("advisory");
  });
});

describe("loadConfig (native YAML)", () => {
  it("loads a native YAML config", () => {
    write(
      ".opencode-dev-framework.yml",
      [
        "profile: strict",
        "commands:",
        "  test: go test ./...",
        "  format:",
        "    .go: gofumpt -w {file}",
        "protect:",
        "  - .env*",
        "  - go.sum",
        "gate:",
        "  scope: changed",
        "  timeout: 120",
        "",
      ].join("\n"),
    );
    const config = loadConfig(dir);
    expect(config.profile).toBe("strict");
    expect(config.commands.test).toBe("go test ./...");
    expect(config.commands.format).toEqual({ ".go": "gofumpt -w {file}" });
    expect(config.protect).toEqual([".env*", "go.sum"]);
    expect(config.gate.scope).toBe("changed");
    expect(config.gate.timeout).toBe(120);
    expect(config.configPath).toBe(join(dir, ".opencode-dev-framework.yml"));
  });

  it("loads a JSON config", () => {
    write(".opencode-dev-framework.json", JSON.stringify({ profile: "advisory" }));
    expect(loadConfig(dir).profile).toBe("advisory");
  });

  it("throws a readable error for invalid config", () => {
    write(".opencode-dev-framework.yml", "profile: banana\n");
    expect(() => loadConfig(dir)).toThrowError(/Invalid configuration in .*profile/s);
  });
});

describe("loadConfig (.dev-framework.yml fallback)", () => {
  it("maps flat keys to the native structure", () => {
    write(
      ".dev-framework.yml",
      [
        "profile: strict",
        "test: go test ./...",
        "typecheck: go vet ./...",
        "format.go: gofumpt -w {file}",
        "lint.go: golangci-lint run {file}",
        "test_changed: go test {files}",
        "format_on_edit: false",
        "gate_scope: changed",
        "gate_timeout: 300",
        "gate_require_review: false",
        "preflight: |",
        "  Load recent backtest results",
        "  Summarize the current strategy config",
        "protect: .env* go.sum",
        "protect_mode: warn",
        "",
      ].join("\n"),
    );
    const config = loadConfig(dir);
    expect(config.profile).toBe("strict");
    expect(config.commands.test).toBe("go test ./...");
    expect(config.commands.typecheck).toBe("go vet ./...");
    expect(config.commands.format).toEqual({ ".go": "gofumpt -w {file}" });
    expect(config.commands.lint).toEqual({ ".go": "golangci-lint run {file}" });
    expect(config.commands.test_changed).toBe("go test {files}");
    expect(config.on_edit.format).toBe(false);
    expect(config.gate.scope).toBe("changed");
    expect(config.gate.timeout).toBe(300);
    expect(config.gate.require_review).toBe(false);
    expect(config.preflight).toEqual([
      "Load recent backtest results",
      "Summarize the current strategy config",
    ]);
    expect(config.protect).toEqual([".env*", "go.sum"]);
    expect(config.protect_mode).toBe("warn");
  });

  it("loads native shape under the new name", () => {
    write(
      ".dev-framework.yml",
      ["profile: strict", "commands:", "  test: go test ./...", ""].join("\n"),
    );
    const config = loadConfig(dir);
    expect(config.configPath).toBe(join(dir, ".dev-framework.yml"));
    expect(config.profile).toBe("strict");
    expect(config.commands.test).toBe("go test ./...");
  });

  it("maps flat keys under the legacy name", () => {
    write(".opencode-dev-framework.yml", ["profile: strict", "test: go test ./...", ""].join("\n"));
    const config = loadConfig(dir);
    expect(config.profile).toBe("strict");
    expect(config.commands.test).toBe("go test ./...");
  });

  it("still rejects invalid values under the legacy name", () => {
    write(".opencode-dev-framework.yml", "profile: banana\n");
    expect(() => loadConfig(dir)).toThrowError(/Invalid configuration in .*profile/s);
  });

  it("rejects bad nested values instead of masking them as defaults", () => {
    write(".dev-framework.yml", ["profile: strict", "gate:", "  scope: sideways", ""].join("\n"));
    expect(() => loadConfig(dir)).toThrowError(/Invalid configuration/s);
  });

  it("rejects mixed native and flat keys naming the dropped flat keys", () => {
    write(
      ".dev-framework.yml",
      ["profile: strict", "commands:", "  test: go test ./...", "test: go test ./...", ""].join(
        "\n",
      ),
    );
    expect(() => loadConfig(dir)).toThrowError(/mixes native and flat keys.*test/s);
  });

  it("treats null-valued native keys as absent (commented-out debris)", () => {
    write(
      ".dev-framework.yml",
      ["profile: strict", "commands:", "test: go test ./...", ""].join("\n"),
    );
    const config = loadConfig(dir);
    expect(config.commands.test).toBe("go test ./...");
  });

  it("ignores null-valued flat keys instead of coercing them live", () => {
    write(".dev-framework.yml", ["profile: strict", "test:", "protect:", ""].join("\n"));
    const config = loadConfig(dir);
    expect(config.commands.test).toBeUndefined();
    expect(config.protect).toEqual(DEFAULT_PROTECT);
  });
});

describe("docHasNativeKeys (shared shape sniff)", () => {
  it.each([["commands"], ["gate"], ["on_edit"], ["update"]])(
    "counts a live %s key as native",
    (key) => {
      expect(docHasNativeKeys(parseDocument(`${key}:\n  x: 1\n`))).toBe(true);
    },
  );

  it("counts object-form rules as native", () => {
    expect(docHasNativeKeys(parseDocument("rules:\n  mode: replace\n"))).toBe(true);
  });

  it.each([
    ["empty document", ""],
    ["scalar-only keys", "profile: strict\n"],
    ["flat keys", 'test: "npm test"\n'],
    ["commented-out debris", "gate:\n"],
    ["string rules", "rules: replace\n"],
    ["array rules", "rules:\n  - a\n"],
  ])("does not count %s as native", (_label, text) => {
    expect(docHasNativeKeys(parseDocument(text))).toBe(false);
  });
});

describe("profile defaults", () => {
  it("defaults to off when no config file exists", () => {
    const config = loadConfig(dir);
    expect(config.profile).toBe("off");
    expect(config.on_edit).toEqual({ format: false, lint: false });
    expect(config.gate.block_on_failure).toBe(false);
    expect(config.gate.require_review).toBe(false);
    expect(config.preflight).toEqual([]);
    expect(config.protect).toEqual(DEFAULT_PROTECT);
  });

  it("defaults to standard when a config file exists without a profile", () => {
    write(".opencode-dev-framework.yml", "commands:\n  test: npm test\n");
    const config = loadConfig(dir);
    expect(config.profile).toBe("standard");
    expect(config.protect_mode).toBe("deny");
    expect(config.gate.block_on_failure).toBe(true);
    expect(config.gate.require_review).toBe(true);
  });

  it("applies advisory defaults", () => {
    write(".opencode-dev-framework.yml", "profile: advisory\n");
    const config = loadConfig(dir);
    expect(config.protect_mode).toBe("warn");
    expect(config.gate.block_on_failure).toBe(false);
    expect(config.gate.require_review).toBe(true);
    expect(config.on_edit).toEqual({ format: true, lint: true });
  });

  it("applies strict defaults", () => {
    write(".opencode-dev-framework.yml", "profile: strict\n");
    const config = loadConfig(dir);
    expect(config.gate.lint_changed).toBe(true);
    expect(config.gate.require_review).toBe(true);
    expect(config.protect_mode).toBe("deny");
  });

  it("loads a native preflight task list and honors gate.require_review overrides", () => {
    write(
      ".opencode-dev-framework.yml",
      [
        "profile: strict",
        "gate:",
        "  require_review: false",
        "preflight:",
        "  - Task one",
        "  - Task two",
        "",
      ].join("\n"),
    );
    const config = loadConfig(dir);
    expect(config.gate.require_review).toBe(false);
    expect(config.preflight).toEqual(["Task one", "Task two"]);
  });

  it("accepts preflight as a single multi-line string", () => {
    write(
      ".opencode-dev-framework.yml",
      ["preflight: |", "  Task one", "  Task two", ""].join("\n"),
    );
    const config = loadConfig(dir);
    expect(config.preflight).toEqual(["Task one", "Task two"]);
  });

  it("lets explicit keys override profile defaults", () => {
    write(
      ".opencode-dev-framework.yml",
      ["profile: strict", "protect_mode: warn", "gate:", "  lint_changed: false", ""].join("\n"),
    );
    const config = loadConfig(dir);
    expect(config.protect_mode).toBe("warn");
    expect(config.gate.lint_changed).toBe(false);
  });
});

describe("caching", () => {
  it("caches the resolved config per directory", () => {
    write(".opencode-dev-framework.yml", "profile: advisory\n");
    const first = loadConfig(dir);
    write(".opencode-dev-framework.yml", "profile: strict\n");
    expect(loadConfig(dir)).toBe(first);
    clearConfigCache();
    expect(loadConfig(dir).profile).toBe("strict");
  });
});

describe("mapFlatConfig helpers", () => {
  it("splits whitespace-separated globs", () => {
    expect(splitGlobs(".env* go.sum  bin/")).toEqual([".env*", "go.sum", "bin/"]);
    expect(splitGlobs(["a", "b"])).toEqual(["a", "b"]);
    expect(splitGlobs(undefined)).toEqual([]);
  });

  it("maps a nested format map as per-extension overrides", () => {
    const config = mapFlatConfig({ format: { ".py": "ruff format {file}" } });
    expect(config.commands?.format).toEqual({ ".py": "ruff format {file}" });
  });

  it("ignores unknown keys but maps precommit", () => {
    const config = mapFlatConfig({ precommit: "auto", whatever: 1 });
    expect(config).toEqual({ precommit: "auto" });
  });
});

describe("hasMeaningfulChecks", () => {
  it("a default standard config with commands is meaningful", () => {
    expect(
      hasMeaningfulChecks(resolveConfig({ profile: "standard", commands: { typecheck: "true" } })),
    ).toBe(true);
  });

  it("an empty config is vacuous", () => {
    expect(hasMeaningfulChecks(resolveConfig({}))).toBe(false);
  });

  it("a bare blocking profile with no commands is vacuous without review", () => {
    const config = resolveConfig({
      profile: "standard",
      gate: {
        run_typecheck: false,
        run_tests: false,
        lint_changed: false,
        require_review: false,
        block_on_failure: true,
      },
    });
    expect(hasMeaningfulChecks(config)).toBe(false);
  });

  it("counts review, acceptance, tests, and lint independently", () => {
    const base = {
      profile: "standard",
      gate: {
        run_typecheck: false,
        run_tests: false,
        lint_changed: false,
        require_review: false,
        block_on_failure: true,
      },
    } as const;
    expect(
      hasMeaningfulChecks(resolveConfig({ ...base, gate: { ...base.gate, require_review: true } })),
    ).toBe(true);
    expect(
      hasMeaningfulChecks(
        resolveConfig({
          ...base,
          gate: { ...base.gate, acceptance: [{ name: "c", command: "./v.sh" }] },
        }),
      ),
    ).toBe(true);
    expect(
      hasMeaningfulChecks(
        resolveConfig({
          ...base,
          commands: { test: "go test ./..." },
          gate: { ...base.gate, run_tests: true },
        }),
      ),
    ).toBe(true);
    expect(
      hasMeaningfulChecks(
        resolveConfig({
          profile: "standard",
          commands: { test_changed: "vitest related {files}" },
          gate: { scope: "changed", run_typecheck: false, require_review: false },
        }),
      ),
    ).toBe(true);
    // changed scope without a test_changed command is vacuous even with test set.
    expect(
      hasMeaningfulChecks(
        resolveConfig({
          profile: "standard",
          commands: { test: "go test ./..." },
          gate: { scope: "changed", run_typecheck: false, require_review: false },
        }),
      ),
    ).toBe(false);
  });
});

describe("resolveConfig", () => {
  it("resolves an empty config as off", () => {
    const config = resolveConfig({});
    expect(config.profile).toBe("off");
    expect(config.gate.scope).toBe("all");
    expect(config.gate.max_blocks).toBe(3);
    expect(config.gate.ignore).toEqual([]);
  });

  it("round-trips gate.ignore from native YAML", () => {
    write(
      ".opencode-dev-framework.yml",
      [
        "profile: strict",
        "gate:",
        "  ignore:",
        "    - .dev-framework/review.md",
        "    - scratch/**",
        "",
      ].join("\n"),
    );
    expect(loadConfig(dir).gate.ignore).toEqual([".dev-framework/review.md", "scratch/**"]);
  });

  it("maps gate_ignore from flat config", () => {
    write(
      ".dev-framework.yml",
      ["profile: strict", "gate_ignore: .dev-framework/review.md scratch/**", ""].join("\n"),
    );
    expect(loadConfig(dir).gate.ignore).toEqual([".dev-framework/review.md", "scratch/**"]);
  });

  it("rejects a non-list gate.ignore", () => {
    write(
      ".opencode-dev-framework.yml",
      ["profile: strict", "gate:", "  ignore: not-a-list", ""].join("\n"),
    );
    expect(() => loadConfig(dir)).toThrowError(/Invalid configuration in .*gate\.ignore/s);
  });

  it("defaults update.exclude to empty", () => {
    expect(resolveConfig({ profile: "standard" }).update).toEqual({ exclude: [] });
  });

  it("reads update.exclude from native config", () => {
    write(
      ".dev-framework.yml",
      ["profile: standard", "update:", "  exclude:", "    - .opencode/skills/my-skill/**", ""].join(
        "\n",
      ),
    );
    expect(loadConfig(dir).update.exclude).toEqual([".opencode/skills/my-skill/**"]);
  });

  it("maps update_exclude from flat config", () => {
    write(
      ".dev-framework.yml",
      ["profile: standard", "update_exclude: .opencode/skills/my-skill/**", ""].join("\n"),
    );
    expect(loadConfig(dir).update.exclude).toEqual([".opencode/skills/my-skill/**"]);
  });

  it("rejects a non-list update.exclude", () => {
    write(
      ".opencode-dev-framework.yml",
      ["profile: strict", "update:", "  exclude: not-a-list", ""].join("\n"),
    );
    expect(() => loadConfig(dir)).toThrowError(/Invalid configuration in .*update\.exclude/s);
  });
});

describe("gate.baseline (plan 38)", () => {
  it("stays undefined when unconfigured (inert by default)", () => {
    expect(resolveConfig({ profile: "standard" }).gate.baseline).toBeUndefined();
  });

  it("passes a lint-only baseline through", () => {
    const config = resolveConfig({
      profile: "standard",
      gate: { baseline: { file: ".dev-framework/baseline.json", checks: ["lint"] } },
    });
    expect(config.gate.baseline).toEqual({
      file: ".dev-framework/baseline.json",
      checks: ["lint"],
      stale: "notify",
      prune: "manual",
    });
  });

  it("rejects non-lint checks fail-closed", () => {
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: { baseline: { file: ".dev-framework/baseline.json", checks: ["test"] } },
      }),
    ).toThrowError(/only "lint" is supported in v1/);
  });

  it("ignores flat gate_baseline_* keys (nested-only)", () => {
    write(
      ".dev-framework.yml",
      ["profile: standard", "gate_baseline_file: .dev-framework/baseline.json", ""].join("\n"),
    );
    expect(loadConfig(dir).gate.baseline).toBeUndefined();
  });

  it("reads a nested baseline section from YAML", () => {
    write(
      ".dev-framework.yml",
      [
        "profile: standard",
        "gate:",
        "  baseline:",
        "    file: .dev-framework/baseline.json",
        "    checks: [lint]",
        '    stale: "fail"',
        "",
      ].join("\n"),
    );
    expect(loadConfig(dir).gate.baseline).toEqual({
      file: ".dev-framework/baseline.json",
      checks: ["lint"],
      stale: "fail",
      prune: "manual",
    });
  });
});

describe("gate attribution (plan 41)", () => {
  it("is absent by default (inert)", () => {
    expect(resolveConfig({ profile: "standard" }).gate.attribution).toBeUndefined();
  });

  it("reads a nested attribution section with the sarif default", () => {
    write(
      ".dev-framework.yml",
      [
        "profile: standard",
        "gate:",
        "  attribution:",
        "    findings: true",
        "    check: semgrep scan --error",
        "    producer: git add -A && semgrep scan --sarif --quiet",
        "",
      ].join("\n"),
    );
    expect(loadConfig(dir).gate.attribution).toEqual({
      findings: true,
      check: "semgrep scan --error",
      producer: "git add -A && semgrep scan --sarif --quiet",
      format: "sarif",
    });
  });

  it("ignores flat gate_attribution_* keys (nested-only)", () => {
    write(
      ".dev-framework.yml",
      ["profile: standard", "gate_attribution_findings: true", ""].join("\n"),
    );
    expect(loadConfig(dir).gate.attribution).toBeUndefined();
  });

  it("rejects findings without check and producer", () => {
    expect(() =>
      resolveConfig({ profile: "standard", gate: { attribution: { findings: true } } }),
    ).toThrowError(/gate\.attribution\.check is required/);
  });

  it("accepts a companion-provided format string (open registry, plan 42)", () => {
    // Through the file-load path: this is where the closed enum used to
    // reject anything but sarif/semgrep-json. resolveConfig(object)
    // passthrough never validated, so only a YAML load proves the schema.
    write(
      ".dev-framework.yml",
      [
        "profile: standard",
        "gate:",
        "  attribution:",
        "    findings: true",
        "    check: scan",
        "    producer: produce",
        "    format: custom-tool",
        "",
      ].join("\n"),
    );
    expect(loadConfig(dir).gate.attribution?.format).toBe("custom-tool");
  });

  it("rejects {files} in check and producer", () => {
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: { attribution: { findings: true, check: "scan {files}", producer: "produce" } },
      }),
    ).toThrowError(/must not contain \{files\}/);
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: { attribution: { findings: true, check: "scan", producer: "produce {files}" } },
      }),
    ).toThrowError(/must not contain \{files\}/);
  });
});

describe("gate acceptance checks", () => {
  it("defaults to an empty list", () => {
    expect(resolveConfig({ profile: "standard" }).gate.acceptance).toEqual([]);
  });

  it("passes valid checks through resolution", () => {
    const config = resolveConfig({
      profile: "standard",
      gate: {
        acceptance: [
          { name: "api-contract", command: "./scripts/verify-api-contract.sh" },
          { name: "migration-safety", command: "./scripts/check-migrations.sh", timeout: 120 },
        ],
      },
    });
    expect(config.gate.acceptance).toEqual([
      { name: "api-contract", command: "./scripts/verify-api-contract.sh" },
      { name: "migration-safety", command: "./scripts/check-migrations.sh", timeout: 120 },
    ]);
  });

  it("rejects an empty name with a readable path", () => {
    write(
      ".opencode-dev-framework.yml",
      "profile: standard\ngate:\n  acceptance:\n    - name: ''\n      command: ./verify.sh\n",
    );
    expect(() => loadConfig(dir)).toThrowError(
      /Invalid configuration in .*gate\.acceptance\.0\.name/s,
    );
  });

  it("rejects a blank name with a readable path", () => {
    write(
      ".opencode-dev-framework.yml",
      "profile: standard\ngate:\n  acceptance:\n    - name: '   '\n      command: ./verify.sh\n",
    );
    expect(() => loadConfig(dir)).toThrowError(
      /Invalid configuration in .*gate\.acceptance\.0\.name.*must not be blank/s,
    );
  });

  it("rejects an empty command with a readable path", () => {
    write(
      ".opencode-dev-framework.yml",
      "profile: standard\ngate:\n  acceptance:\n    - name: api\n      command: ''\n",
    );
    expect(() => loadConfig(dir)).toThrowError(
      /Invalid configuration in .*gate\.acceptance\.0\.command/s,
    );
  });

  it("rejects a blank command with a readable path", () => {
    write(
      ".opencode-dev-framework.yml",
      "profile: standard\ngate:\n  acceptance:\n    - name: api\n      command: '   '\n",
    );
    expect(() => loadConfig(dir)).toThrowError(
      /Invalid configuration in .*gate\.acceptance\.0\.command.*must not be blank/s,
    );
  });

  it("rejects duplicate names naming both positions", () => {
    write(
      ".opencode-dev-framework.yml",
      "profile: standard\ngate:\n  acceptance:\n    - name: api\n      command: ./a.sh\n    - name: api\n      command: ./b.sh\n",
    );
    expect(() => loadConfig(dir)).toThrowError(
      /Invalid configuration in .*duplicate acceptance check name "api".*index 0/s,
    );
  });

  it("rejects a non-positive timeout", () => {
    write(
      ".opencode-dev-framework.yml",
      "profile: standard\ngate:\n  acceptance:\n    - name: api\n      command: ./a.sh\n      timeout: 0\n",
    );
    expect(() => loadConfig(dir)).toThrowError(
      /Invalid configuration in .*gate\.acceptance\.0\.timeout/s,
    );
  });
});

describe("checkConfigEnforceable (Phase 15 shared validator)", () => {
  it("accepts a blocking profile with a test command", () => {
    const config = resolveConfig({ profile: "standard", commands: { test: "true" } });
    expect(checkConfigEnforceable(config)).toEqual({ ok: true });
  });

  it("accepts a review-only configuration", () => {
    const config = resolveConfig({
      profile: "strict",
      gate: {
        run_typecheck: false,
        run_tests: false,
        lint_changed: false,
        require_review: true,
        block_on_failure: true,
      },
    });
    expect(checkConfigEnforceable(config)).toEqual({ ok: true });
  });

  it("rejects profile off as vacuous", () => {
    const config = resolveConfig({ profile: "off" });
    const result = checkConfigEnforceable(config);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('profile is "off"');
  });

  it("rejects advisory naming the key", () => {
    const config = resolveConfig({ profile: "advisory", commands: { typecheck: "true" } });
    const result = checkConfigEnforceable(config);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("gate.block_on_failure is false");
  });

  it("rejects a vacuous blocking config naming what's missing", () => {
    const config = resolveConfig({
      profile: "standard",
      gate: {
        run_typecheck: false,
        run_tests: false,
        lint_changed: false,
        require_review: false,
        block_on_failure: true,
      },
    });
    const result = checkConfigEnforceable(config);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("no meaningful completion check");
  });
});

describe("gate.findings_budget (plan 40)", () => {
  it("defaults to 10", () => {
    expect(resolveConfig({ profile: "standard" }).gate.findings_budget).toBe(10);
  });

  it("honors a custom value", () => {
    const config = resolveConfig({ profile: "standard", gate: { findings_budget: 3 } });
    expect(config.gate.findings_budget).toBe(3);
  });

  it("rejects non-positive and non-integer values at load", () => {
    for (const value of ["0", "-2", "1.5", "many"]) {
      write(
        ".dev-framework.yml",
        ["profile: standard", "gate:", `  findings_budget: ${value}`, ""].join("\n"),
      );
      clearConfigCache();
      expect(() => loadConfig(dir)).toThrowError(/Invalid configuration in .*findings_budget/s);
    }
  });

  it("maps the flat gate_findings_budget key", () => {
    write(".dev-framework.yml", ["profile: standard", "gate_findings_budget: 4", ""].join("\n"));
    expect(loadConfig(dir).gate.findings_budget).toBe(4);
  });
});
