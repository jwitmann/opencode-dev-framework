import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectedConfigYaml, detectProject, renderCommandsYaml } from "../src/core/detect";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "odf-detect-"));
}

describe("detectProject", () => {
  let dir: string;

  beforeEach(() => {
    dir = makeTempDir();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("detects a Node project with TypeScript", () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest" } }));
    writeFileSync(join(dir, "tsconfig.json"), "{}");
    const result = detectProject(dir);
    expect(result.language).toBe("node");
    expect(result.commands.test).toBe("npm test");
    expect(result.commands.typecheck).toBe("npx tsc --noEmit");
  });

  it("carries scripts verbatim and defaults to empty without package.json", () => {
    expect(detectProject(dir).scripts).toEqual({});
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ scripts: { test: "vitest run", nested: { x: 1 } } }),
    );
    expect(detectProject(dir).scripts).toEqual({ test: "vitest run" });
  });

  it("reads non-object scripts as empty, not numeric-key junk", () => {
    for (const scripts of [`"foo"`, `["npm test"]`, `42`]) {
      writeFileSync(join(dir, "package.json"), `{"scripts":${scripts}}`);
      expect(detectProject(dir).scripts).toEqual({});
    }
  });

  it("detects eslint/prettier when present in devDependencies", () => {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ devDependencies: { eslint: "^9", prettier: "^3" } }),
    );
    const result = detectProject(dir);
    expect(result.commands.lint).toBe("npx eslint {file}");
    expect(result.commands.format).toBe("npx prettier --write {file}");
  });

  it("detects Go", () => {
    writeFileSync(join(dir, "go.mod"), "module example.com/foo\n");
    const result = detectProject(dir);
    expect(result.language).toBe("go");
    expect(result.commands.test).toBe("go test ./...");
    expect(result.commands.typecheck).toBe("go build ./...");
    expect(result.commands.lint).toBe("golangci-lint run {dir}");
  });

  it("detects Python", () => {
    writeFileSync(join(dir, "requirements.txt"), "requests\n");
    const result = detectProject(dir);
    expect(result.language).toBe("python");
    expect(result.commands.test).toBe("pytest");
    expect(result.commands.lint).toBe("flake8 {file}");
  });

  it("detects Rust", () => {
    writeFileSync(join(dir, "Cargo.toml"), "[package]\nname = 'foo'\n");
    const result = detectProject(dir);
    expect(result.language).toBe("rust");
    expect(result.commands.test).toBe("cargo test");
    expect(result.commands.typecheck).toBe("cargo check");
  });

  it("detects Ruby rspec vs rake by spec directory", () => {
    writeFileSync(join(dir, "Gemfile"), "source 'https://rubygems.org'\n");
    expect(detectProject(dir).commands.test).toBe("bundle exec rake test");
    mkdirSync(join(dir, "spec"));
    expect(detectProject(dir).commands.test).toBe("bundle exec rspec");
  });

  it("detects dotnet by solution or project file", () => {
    for (const file of ["app.sln", "app.csproj"]) {
      const sub = mkdtempSync(join(tmpdir(), "odf-dotnet-"));
      try {
        writeFileSync(join(sub, file), "");
        const result = detectProject(sub);
        expect(result.language).toBe("dotnet");
        expect(result.commands.test).toBe("dotnet test");
      } finally {
        rmSync(sub, { recursive: true, force: true });
      }
    }
  });

  it("detects Elixir, Scala, Swift, Deno by project marker", () => {
    // One marker per sub-dir: branches return early, so markers cannot
    // share the shared `dir` without shadowing each other.
    const cases: Array<[string, string, string, string | undefined]> = [
      ["mix.exs", "elixir", "mix test", "mix format {file}"],
      ["build.sbt", "scala", "sbt test", undefined],
      ["Package.swift", "swift", "swift test", undefined],
      ["deno.json", "deno", "deno test", undefined],
      ["deno.jsonc", "deno", "deno test", undefined],
    ];
    for (const [marker, language, test, format] of cases) {
      const sub = mkdtempSync(join(tmpdir(), "odf-tail-"));
      try {
        writeFileSync(join(sub, marker), "");
        const result = detectProject(sub);
        expect(result.language).toBe(language);
        expect(result.commands.test).toBe(test);
        if (format === undefined) {
          expect(result.commands.format).toBeUndefined();
        } else {
          expect(result.commands.format).toBe(format);
        }
      } finally {
        rmSync(sub, { recursive: true, force: true });
      }
    }
  });

  it("detects Flutter vs Dart by pubspec content", () => {
    writeFileSync(
      join(dir, "pubspec.yaml"),
      "name: foo\ndependencies:\n  flutter:\n    sdk: flutter\n",
    );
    const flutter = detectProject(dir);
    expect(flutter.language).toBe("dart");
    expect(flutter.commands.test).toBe("flutter test");
    expect(flutter.commands.format).toBe("dart format {file}");
    writeFileSync(join(dir, "pubspec.yaml"), "name: foo\ndependencies:\n  args: any\n");
    expect(detectProject(dir).commands.test).toBe("dart test");
  });

  it("prefers the make test wrapper over language toolchains", () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    writeFileSync(join(dir, "Makefile"), "test: lint\n\tmake lint\n");
    const result = detectProject(dir);
    expect(result.language).toBe("node");
    expect(result.commands.test).toBe("make test");
  });

  it("prefers the just test recipe when no makefile defines test", () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    writeFileSync(join(dir, "justfile"), "test:\n\tvitest run\n");
    expect(detectProject(dir).commands.test).toBe("just test");
  });

  it("prefers make over just when both define test", () => {
    writeFileSync(join(dir, "Makefile"), "test:\n\tmake check\n");
    writeFileSync(join(dir, "justfile"), "test:\n\tjust check\n");
    expect(detectProject(dir).commands.test).toBe("make test");
  });

  it("prefers the make typecheck wrapper while keeping toolchain siblings", () => {
    writeFileSync(join(dir, "go.mod"), "module example.com/foo\n");
    writeFileSync(join(dir, "Makefile"), "typecheck:\n\tgo vet ./...\n");
    const result = detectProject(dir);
    expect(result.commands.test).toBe("go test ./...");
    expect(result.commands.typecheck).toBe("make typecheck");
  });

  it("prefers the just typecheck recipe when no makefile defines it", () => {
    writeFileSync(join(dir, "go.mod"), "module example.com/foo\n");
    writeFileSync(join(dir, "justfile"), "typecheck:\n\tgo vet ./...\n");
    const result = detectProject(dir);
    expect(result.commands.test).toBe("go test ./...");
    expect(result.commands.typecheck).toBe("just typecheck");
  });

  it("ignores lookalike lines when probing wrapper targets", () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    writeFileSync(
      join(dir, "Makefile"),
      "# test:\ntesting:\n\techo near-miss\ntest = not-a-target\ntest-foo:\n\techo prefix\n",
    );
    writeFileSync(
      join(dir, "justfile"),
      'testing:\n\techo near-miss\ntest-foo:\n\techo prefix\ntest := "http://x"\n',
    );
    expect(detectProject(dir).commands.test).toBe("npm test");
    writeFileSync(join(dir, "Makefile"), "test lint:\n\tmake test\n");
    expect(detectProject(dir).commands.test).toBe("make test");
  });

  it("detects pre-commit config", () => {
    writeFileSync(join(dir, ".pre-commit-config.yaml"), "repos: []\n");
    const result = detectProject(dir);
    expect(result.hasPreCommitConfig).toBe(true);
    expect(result.language).toBeNull();
  });

  it("returns empty detection for unknown projects", () => {
    const result = detectProject(dir);
    expect(result.language).toBeNull();
    expect(result.commands).toEqual({});
    expect(result.hasPreCommitConfig).toBe(false);
  });
});

describe("detectedConfigYaml", () => {
  it("renders commands as YAML", () => {
    const yaml = detectedConfigYaml("go", {
      test: "go test ./...",
      typecheck: "go build ./...",
      lint: "golangci-lint run {dir}",
    });
    expect(yaml).toContain("profile: standard");
    expect(yaml).toContain("# Detected language: go");
    expect(yaml).toContain("test: go test ./...");
    expect(yaml).toContain("typecheck: go build ./...");
    expect(yaml).toContain("lint: golangci-lint run {dir}");
  });

  it("renders per-extension command maps", () => {
    const yaml = detectedConfigYaml("node", {
      format: { ".js": "prettier --write {file}" },
      lint: { ".ts": "eslint {file}" },
    });
    expect(yaml).toContain("format:");
    expect(yaml).toContain("  .js: prettier --write {file}");
    expect(yaml).toContain("  .ts: eslint {file}");
  });
});

describe("renderCommandsYaml", () => {
  it("renders the shared block verbatim (key order, nesting, empty case)", () => {
    expect(
      renderCommandsYaml({
        test: "go test ./...",
        typecheck: "go build ./...",
        format: { ".js": "prettier --write {file}" },
        lint: { ".ts": "eslint {file}" },
        test_changed: "go test {files}",
      }),
    ).toEqual([
      "commands:",
      "  test: go test ./...",
      "  typecheck: go build ./...",
      "  format:",
      "    .js: prettier --write {file}",
      "  lint:",
      "    .ts: eslint {file}",
      "  test_changed: go test {files}",
    ]);
    expect(renderCommandsYaml({})).toEqual([]);
  });
});
