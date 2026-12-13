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
    expect(loadConfig(dir).gate.attribution).toEqual([
      {
        findings: true,
        check: "semgrep scan --error",
        producer: "git add -A && semgrep scan --sarif --quiet",
        format: "sarif",
      },
    ]);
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
    ).toThrowError(/gate\.attribution\[0\]\.check is required/);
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
    expect(loadConfig(dir).gate.attribution?.[0]?.format).toBe("custom-tool");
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

  it("normalizes a single map and a one-entry list to the same list", () => {
    const entry = { findings: true, check: "scan", producer: "produce", format: "sarif" };
    const fromMap = resolveConfig({ profile: "standard", gate: { attribution: entry } });
    const fromList = resolveConfig({ profile: "standard", gate: { attribution: [entry] } });
    expect(fromMap.gate.attribution).toEqual(fromList.gate.attribution);
    expect(fromMap.gate.attribution).toEqual([entry]);
  });

  it("reads a list section, defaults entry name to scope, and strips scope decoration", () => {
    write(
      ".dev-framework.yml",
      [
        "profile: standard",
        "gate:",
        "  attribution:",
        '    - scope: "packages/odf-core/**"',
        "      findings: true",
        "      check: scan-core",
        "      producer: produce-core",
        "      format: tsc",
        "    - name: root-scan",
        "      findings: true",
        "      check: scan-root",
        "      producer: produce-root",
        "      format: tsc",
        "",
      ].join("\n"),
    );
    expect(loadConfig(dir).gate.attribution).toEqual([
      {
        name: "packages/odf-core",
        scope: "packages/odf-core",
        findings: true,
        check: "scan-core",
        producer: "produce-core",
        format: "tsc",
      },
      {
        name: "root-scan",
        findings: true,
        check: "scan-root",
        producer: "produce-root",
        format: "tsc",
      },
    ]);
  });

  it("rejects a list entry missing producer (per-entry validation)", () => {
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            { findings: true, check: "scan-a", producer: "produce-a" },
            { name: "b", findings: true, check: "scan-b" },
          ],
        },
      }),
    ).toThrowError(/gate\.attribution\[1\]\.producer is required/);
  });

  it("rejects {files} in a list entry (per-entry validation)", () => {
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            { findings: true, check: "scan-a", producer: "produce-a" },
            { name: "b", findings: true, check: "scan-b {files}", producer: "produce-b" },
          ],
        },
      }),
    ).toThrowError(/gate\.attribution\[1\]\.check must not contain \{files\}/);
  });

  it("rejects partially overlapping scopes within one format", () => {
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            {
              name: "a",
              scope: "packages/*/src",
              findings: true,
              check: "scan-a",
              producer: "produce-a",
              format: "tsc",
            },
            {
              name: "b",
              scope: "packages/odf-core/*",
              findings: true,
              check: "scan-b",
              producer: "produce-b",
              format: "tsc",
            },
          ],
        },
      }),
    ).toThrowError(/partially overlaps/);
  });

  it("allows overlapping scopes across different formats", () => {
    const resolved = resolveConfig({
      profile: "standard",
      gate: {
        attribution: [
          {
            name: "a",
            scope: "packages/*/src",
            findings: true,
            check: "scan-a",
            producer: "produce-a",
            format: "tsc",
          },
          {
            name: "b",
            scope: "packages/odf-core/*",
            findings: true,
            check: "scan-b",
            producer: "produce-b",
            format: "sarif",
          },
        ],
      },
    });
    expect(resolved.gate.attribution).toHaveLength(2);
  });

  it("rejects an exact duplicate (same scope, format, and producer)", () => {
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            {
              name: "a",
              scope: "packages/x",
              findings: true,
              check: "scan-a",
              producer: "produce",
              format: "tsc",
            },
            {
              name: "b",
              scope: "packages/x",
              findings: true,
              check: "scan-b",
              producer: "produce",
              format: "tsc",
            },
          ],
        },
      }),
    ).toThrowError(/exact duplicate/);
  });

  it("allows nested scopes within one format (containment is runtime-resolved)", () => {
    const resolved = resolveConfig({
      profile: "standard",
      gate: {
        attribution: [
          { findings: true, check: "scan-root", producer: "produce-root", format: "tsc" },
          {
            scope: "packages/odf-core",
            findings: true,
            check: "scan-core",
            producer: "produce-core",
            format: "tsc",
          },
        ],
      },
    });
    expect(resolved.gate.attribution?.map((e) => e.scope)).toEqual([
      undefined,
      "packages/odf-core",
    ]);
  });

  it("rejects duplicate entry names, including scope-derived defaults", () => {
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            { name: "same", findings: true, check: "scan-a", producer: "produce-a" },
            { name: "same", findings: true, check: "scan-b", producer: "produce-b" },
          ],
        },
      }),
    ).toThrowError(/duplicate attribution entry name "same"/);
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            { scope: "packages/x", findings: true, check: "scan-a", producer: "produce-a" },
            { name: "packages/x", findings: true, check: "scan-b", producer: "produce-b" },
          ],
        },
      }),
    ).toThrowError(/duplicate attribution entry name "packages\/x"/);
  });

  it("refuses an entry name that collides with the index fallback", () => {
    const dir = mkdtempSync(join(tmpdir(), "odf-attr-"));
    try {
      writeFileSync(
        join(dir, ".dev-framework.yml"),
        [
          "profile: standard",
          "gate:",
          "  attribution:",
          "    - name: '#1'",
          "      findings: false",
          "",
        ].join("\n"),
      );
      expect(() => loadConfig(dir)).toThrowError(/index fallback/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats an empty attribution list as absent", () => {
    const resolved = resolveConfig({ profile: "standard", gate: { attribution: [] } });
    expect(resolved.gate.attribution).toBeUndefined();
  });

  it("rejects a list entry missing check, by index", () => {
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            { findings: true, check: "scan-a", producer: "produce-a" },
            { findings: true, producer: "produce-b" },
          ],
        },
      }),
    ).toThrowError(/gate\.attribution\[1\]\.check is required/);
  });

  it("rejects {files} in a list entry's producer, by index", () => {
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            { findings: true, check: "scan-a", producer: "produce-a" },
            { findings: true, check: "scan-b", producer: "produce-b {files}" },
          ],
        },
      }),
    ).toThrowError(/gate\.attribution\[1\]\.producer must not contain \{files\}/);
  });

  it("allows two explicitly nested scopes within one format", () => {
    const resolved = resolveConfig({
      profile: "standard",
      gate: {
        attribution: [
          { scope: "packages", findings: true, check: "scan-a", producer: "produce-a" },
          { scope: "packages/odf-core", findings: true, check: "scan-b", producer: "produce-b" },
        ],
      },
    });
    expect(resolved.gate.attribution).toHaveLength(2);
  });

  it("allows a partial-glob scope containing a literal nested scope", () => {
    const resolved = resolveConfig({
      profile: "standard",
      gate: {
        attribution: [
          { scope: "packages/pack*", findings: true, check: "scan-a", producer: "produce-a" },
          {
            scope: "packages/packages-foo/src",
            findings: true,
            check: "scan-b",
            producer: "produce-b",
          },
        ],
      },
    });
    expect(resolved.gate.attribution).toHaveLength(2);
  });

  it("allows an interior ** scope containing a nested scope", () => {
    const resolved = resolveConfig({
      profile: "standard",
      gate: {
        attribution: [
          { scope: "a/**/c", findings: true, check: "scan-a", producer: "produce-a" },
          { scope: "a/b/c", findings: true, check: "scan-b", producer: "produce-b" },
        ],
      },
    });
    expect(resolved.gate.attribution).toHaveLength(2);
  });

  it("rejects two partial globs that both match a common segment", () => {
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            { scope: "packages/a*", findings: true, check: "scan-a", producer: "produce-a" },
            { scope: "packages/*b", findings: true, check: "scan-b", producer: "produce-b" },
          ],
        },
      }),
    ).toThrowError(/partially overlaps/);
  });

  it("ignores overlaps and duplicate names involving inert entries", () => {
    const resolved = resolveConfig({
      profile: "standard",
      gate: {
        attribution: [
          { name: "same", findings: true, check: "scan-a", producer: "produce-a" },
          { name: "same", scope: "packages/x", findings: false },
          { scope: "packages", findings: false },
          { scope: "packages/y", findings: true, check: "scan-b", producer: "produce-b" },
        ],
      },
    });
    expect(resolved.gate.attribution).toHaveLength(4);
  });

  it("refuses absolute scopes and parent traversal at load", () => {
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            { scope: "/srv/app", findings: true, check: "scan-a", producer: "produce-a" },
          ],
        },
      }),
    ).toThrowError(/is absolute/);
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            { scope: "a/../b", findings: true, check: "scan-a", producer: "produce-a" },
          ],
        },
      }),
    ).toThrowError(/parent traversal/);
  });

  it("loads inert entries with malformed scopes but refuses the same scopes armed (review batch A)", () => {
    const resolved = resolveConfig({
      profile: "standard",
      gate: {
        attribution: [
          { scope: "../outside", findings: false },
          { scope: "/absolute/path", findings: false },
          { scope: "packages/[abc]", findings: false },
          { scope: "C:drive-relative", findings: false },
        ],
      },
    });
    expect(resolved.gate.attribution).toHaveLength(4);
    for (const scope of ["../outside", "packages/[abc]", "C:drive-relative"]) {
      expect(() =>
        resolveConfig({
          profile: "standard",
          gate: {
            attribution: [{ scope, findings: true, check: "scan-a", producer: "produce-a" }],
          },
        }),
      ).toThrowError(/gate\.attribution scope/);
    }
  });

  it("refuses a scope-derived step name colliding with the unnamed index fallback (review #8)", () => {
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            { scope: "#1", findings: true, check: "scan-a", producer: "produce-a" },
            { findings: true, check: "scan-b", producer: "produce-b" },
          ],
        },
      }),
    ).toThrowError(/duplicate attribution step name "#1"/);
  });

  it("refuses ?-segment partial overlaps and variable-depth ** partial overlaps (review batch A)", () => {
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            { scope: "packages/?b", findings: true, check: "scan-a", producer: "produce-a" },
            { scope: "packages/a*", findings: true, check: "scan-b", producer: "produce-b" },
          ],
        },
      }),
    ).toThrowError(/partially overlaps/);
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            { scope: "a/**/b", findings: true, check: "scan-a", producer: "produce-a" },
            { scope: "a/*/c", findings: true, check: "scan-b", producer: "produce-b" },
          ],
        },
      }),
    ).toThrowError(/partially overlaps/);
  });

  it("treats variable-depth ** nesting as containment, not partial overlap (review #9)", () => {
    const resolved = resolveConfig({
      profile: "standard",
      gate: {
        attribution: [
          { scope: "a/**/b", findings: true, check: "scan-a", producer: "produce-a" },
          { scope: "a/x/y/b", findings: true, check: "scan-b", producer: "produce-b" },
        ],
      },
    });
    expect(resolved.gate.attribution).toHaveLength(2);
  });

  it("normalizes a trailing /** away — the equivalent scope collides on the default name", () => {
    expect(() =>
      resolveConfig({
        profile: "standard",
        gate: {
          attribution: [
            { scope: "packages/a", findings: true, check: "scan-a", producer: "produce-a" },
            { scope: "packages/a/**", findings: true, check: "scan-b", producer: "produce-b" },
          ],
        },
      }),
    ).toThrowError(/duplicate attribution entry name "packages\/a"/);
  });

  it("names the entry index and field in schema errors on the list path", () => {
    const dir = mkdtempSync(join(tmpdir(), "odf-attr-"));
    try {
      writeFileSync(
        join(dir, ".dev-framework.yml"),
        [
          "profile: standard",
          "gate:",
          "  attribution:",
          "    - findings: true",
          "      check: scan-a",
          "      producer: produce-a",
          "    - name: '  '",
          "      findings: false",
          "",
        ].join("\n"),
      );
      expect(() => loadConfig(dir)).toThrowError(/attribution\.1\.name/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
