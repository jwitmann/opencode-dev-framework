/**
 * Project auto-detection for `df init`.
 *
 * Detects the dominant language, test/typecheck/format/lint commands, and
 * pre-commit availability by inspecting files in the project root. All
 * detection is synchronous and side-effect free; callers decide what to do
 * with the result.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandsConfig } from "./types.js";

export interface DetectionResult {
  /** Dominant language or framework detected from root files. */
  language: string | null;
  /** Suggested commands config for the project. */
  commands: CommandsConfig;
  /** True when a `.pre-commit-config.yaml` file is present. */
  hasPreCommitConfig: boolean;
  /** Verbatim string-valued `package.json` scripts (plan 44 slice 1: brief
   * carries evidence, not pointers). Empty when no package.json exists;
   * non-string values never survive. */
  scripts: Record<string, string>;
}

function fileExists(path: string): boolean {
  try {
    return existsSync(path);
  } catch {
    return false;
  }
}

function readJsonSafe(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readFileSyncSafe(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * Split a makefile target-definition line into its raw target tokens, or
 * null when the line is not a definition. Shared grammar with
 * `listMakefileTargets`/`collectMakefileRecipes`: the leading char
 * excludes comments, recipes, and dot-directives; `[^:=]` keeps the match
 * left of any assignment; `(?!=)` admits `::` rules. (`%` pattern rules
 * are excluded downstream by the callers' name filters.)
 */
export function parseMakefileTargetLine(line: string): string[] | null {
  const match = /^([^:#=\s][^:=]*?)\s*:(?!=)/.exec(line);
  if (match === null) return null;
  return match[1].split(/\s+/);
}

/**
 * True when the project's makefile defines a target with the given name.
 * Probes GNUmakefile/makefile/Makefile in GNU make precedence order —
 * the same order as `listMakefileTargets`; only the winning file counts.
 * Unreadable makefile reads as absent.
 */
function makefileDefinesTarget(directory: string, name: string): boolean {
  for (const file of ["GNUmakefile", "makefile", "Makefile"]) {
    const content = readFileSyncSafe(join(directory, file));
    if (content === null) continue;
    return content
      .split("\n")
      .some((line) => parseMakefileTargetLine(line)?.includes(name) ?? false);
  }
  return false;
}

/**
 * True when the project's justfile defines a recipe with exactly the given
 * name (callers pass literals only). Probes justfile/Justfile/.justfile;
 * `@`-silenced and dependency-bearing (`test dep:`) definitions count.
 * Exact-name compare mirrors the make side's exact-token check, so
 * `test-foo:` counts for neither; the post-name segment excludes `=`
 * and the colon rejects `:=`, so `test := "..."` variable assignments never count (parameterized
 * recipes with `=` defaults fall back to the toolchain guess — a safe
 * false negative). Unreadable justfile reads as absent.
 */
function justfileDefinesRecipe(directory: string, name: string): boolean {
  for (const file of ["justfile", "Justfile", ".justfile"]) {
    const content = readFileSyncSafe(join(directory, file));
    if (content === null) continue;
    return content.split("\n").some((line) => {
      const match = /^@?([A-Za-z0-9_-]+)(\s+[^:=]*)?:(?!=)/.exec(line);
      return match !== null && match[1] === name;
    });
  }
  return false;
}

function hasAny(files: string[], names: string[]): boolean {
  return names.some((name) => files.includes(name));
}

/**
 * Detect project tooling by scanning the directory root. Canonical
 * `make`/`just` wrappers win over language toolchains (fixed precedence,
 * plan 44 move #3 as a machine rule, not trial-compare): a `test` target
 * or recipe decides the test command before any language rung is
 * consulted. Executability is validated by the init trial run, so
 * detection stays side-effect free (no installed-binary probes).
 */
export function detectProject(directory: string): DetectionResult {
  const files = readdirSync(directory);

  const has = {
    packageJson: fileExists(join(directory, "package.json")),
    goMod: fileExists(join(directory, "go.mod")),
    cargoToml: fileExists(join(directory, "Cargo.toml")),
    pyProject: fileExists(join(directory, "pyproject.toml")),
    requirements: fileExists(join(directory, "requirements.txt")),
    gemfile: fileExists(join(directory, "Gemfile")),
    composerJson: fileExists(join(directory, "composer.json")),
    mixExs: fileExists(join(directory, "mix.exs")),
    buildSbt: fileExists(join(directory, "build.sbt")),
    packageSwift: fileExists(join(directory, "Package.swift")),
    pubspecYaml: fileExists(join(directory, "pubspec.yaml")),
    csharpProj: files.some((f) => f.endsWith(".sln") || f.endsWith(".csproj")),
    deno: hasAny(files, ["deno.json", "deno.jsonc"]),
    pomXml: fileExists(join(directory, "pom.xml")),
    gradle: hasAny(files, ["build.gradle", "build.gradle.kts"]),
    mavenWrapper: fileExists(join(directory, "mvnw")),
    gradleWrapper: fileExists(join(directory, "gradlew")),
    tsConfig: fileExists(join(directory, "tsconfig.json")),
  };

  const result: DetectionResult = {
    language: null,
    commands: {},
    hasPreCommitConfig: fileExists(join(directory, ".pre-commit-config.yaml")),
    scripts: {},
  };

  if (makefileDefinesTarget(directory, "test")) {
    result.commands.test = "make test";
  } else if (justfileDefinesRecipe(directory, "test")) {
    result.commands.test = "just test";
  }
  if (makefileDefinesTarget(directory, "typecheck")) {
    result.commands.typecheck = "make typecheck";
  } else if (justfileDefinesRecipe(directory, "typecheck")) {
    result.commands.typecheck = "just typecheck";
  }

  if (has.packageJson) {
    result.language = "node";
    const pkg = readJsonSafe(join(directory, "package.json"));
    const scripts: unknown = pkg?.scripts;
    if (typeof scripts === "object" && scripts !== null && !Array.isArray(scripts)) {
      for (const [name, body] of Object.entries(scripts)) {
        if (typeof body === "string") result.scripts[name] = body;
      }
    }

    if (result.commands.test === undefined && typeof result.scripts.test === "string") {
      result.commands.test = "npm test";
    }
    if (result.commands.typecheck === undefined && has.tsConfig) {
      result.commands.typecheck = "npx tsc --noEmit";
    }
    const devDeps = {
      ...((pkg?.devDependencies ?? {}) as Record<string, string>),
      ...((pkg?.dependencies ?? {}) as Record<string, string>),
    };
    if ("prettier" in devDeps) {
      result.commands.format = "npx prettier --write {file}";
    }
    if ("eslint" in devDeps) {
      result.commands.lint = "npx eslint {file}";
    } else if ("biome" in devDeps) {
      result.commands.lint = "npx biome lint {file}";
    }
    return result;
  }

  if (has.goMod) {
    result.language = "go";
    if (result.commands.test === undefined) result.commands.test = "go test ./...";
    if (result.commands.typecheck === undefined) result.commands.typecheck = "go build ./...";
    result.commands.format = "gofumpt -w {file}";
    result.commands.lint = "golangci-lint run {dir}";
    return result;
  }

  if (has.pyProject || has.requirements) {
    result.language = "python";
    if (result.commands.test === undefined) result.commands.test = "pytest";
    if (result.commands.typecheck === undefined && has.pyProject) {
      result.commands.typecheck = "mypy .";
    }
    result.commands.format = "black {file}";
    result.commands.lint = "flake8 {file}";
    return result;
  }

  if (has.cargoToml) {
    result.language = "rust";
    if (result.commands.test === undefined) result.commands.test = "cargo test";
    if (result.commands.typecheck === undefined) result.commands.typecheck = "cargo check";
    result.commands.format = "cargo fmt";
    result.commands.lint = "cargo clippy";
    return result;
  }

  if (has.gemfile) {
    result.language = "ruby";
    if (result.commands.test === undefined) {
      result.commands.test = fileExists(join(directory, "spec"))
        ? "bundle exec rspec"
        : "bundle exec rake test";
    }
    result.commands.format = "rubocop -A {file}";
    result.commands.lint = "rubocop {file}";
    return result;
  }

  if (has.composerJson) {
    result.language = "php";
    if (result.commands.test === undefined) result.commands.test = "composer test";
    result.commands.format = "php-cs-fixer fix {file}";
    result.commands.lint = "phpstan analyse {file}";
    return result;
  }

  if (has.pomXml || has.gradle) {
    result.language = "java";
    if (result.commands.test === undefined) {
      if (has.mavenWrapper) {
        result.commands.test = "./mvnw test";
      } else if (has.gradleWrapper) {
        result.commands.test = "./gradlew test";
      } else if (has.pomXml) {
        result.commands.test = "mvn test";
      } else {
        result.commands.test = "gradle test";
      }
    }
    if (result.commands.typecheck === undefined) {
      if (has.mavenWrapper) {
        result.commands.typecheck = "./mvnw compile";
      } else if (has.gradleWrapper) {
        result.commands.typecheck = "./gradlew compileJava";
      } else if (has.pomXml) {
        result.commands.typecheck = "mvn compile";
      } else {
        result.commands.typecheck = "gradle compileJava";
      }
    }
    return result;
  }

  // Ladder tail (original-parity rows): marker-only guesses, same
  // wrapper-first and trial-validates contract as the rows above.
  if (has.csharpProj) {
    result.language = "dotnet";
    if (result.commands.test === undefined) result.commands.test = "dotnet test";
    return result;
  }

  if (has.mixExs) {
    result.language = "elixir";
    if (result.commands.test === undefined) result.commands.test = "mix test";
    result.commands.format = "mix format {file}";
    return result;
  }

  if (has.buildSbt) {
    result.language = "scala";
    if (result.commands.test === undefined) result.commands.test = "sbt test";
    return result;
  }

  if (has.packageSwift) {
    result.language = "swift";
    if (result.commands.test === undefined) result.commands.test = "swift test";
    return result;
  }

  if (has.pubspecYaml) {
    result.language = "dart";
    if (result.commands.test === undefined) {
      const pubspec = readFileSyncSafe(join(directory, "pubspec.yaml"));
      result.commands.test =
        pubspec !== null && pubspec.includes("flutter") ? "flutter test" : "dart test";
    }
    result.commands.format = "dart format {file}";
    return result;
  }

  if (has.deno) {
    result.language = "deno";
    if (result.commands.test === undefined) result.commands.test = "deno test";
    return result;
  }

  return result;
}

/**
 * Render the `commands:` YAML block shared by detection output and the
 * default config writer. Orders keys canonically (test, typecheck,
 * format, lint, test_changed); per-extension maps render nested.
 * Returns the block lines including the `commands:` header, or an empty
 * array when no command is configured.
 */
export function renderCommandsYaml(commands: CommandsConfig): string[] {
  if (Object.keys(commands).length === 0) {
    return [];
  }
  const lines: string[] = ["commands:"];
  if (commands.test !== undefined) lines.push(`  test: ${commands.test}`);
  if (commands.typecheck !== undefined) lines.push(`  typecheck: ${commands.typecheck}`);
  if (commands.format !== undefined) {
    if (typeof commands.format === "string") {
      lines.push(`  format: ${commands.format}`);
    } else {
      lines.push("  format:");
      for (const [ext, cmd] of Object.entries(commands.format)) {
        lines.push(`    ${ext}: ${cmd}`);
      }
    }
  }
  if (commands.lint !== undefined) {
    if (typeof commands.lint === "string") {
      lines.push(`  lint: ${commands.lint}`);
    } else {
      lines.push("  lint:");
      for (const [ext, cmd] of Object.entries(commands.lint)) {
        lines.push(`    ${ext}: ${cmd}`);
      }
    }
  }
  if (commands.test_changed !== undefined) lines.push(`  test_changed: ${commands.test_changed}`);
  return lines;
}

/**
 * Build a YAML config string from a detection result. Only includes keys that
 * have a detected value.
 */
export function detectedConfigYaml(language: string | null, commands: CommandsConfig): string {
  const lines: string[] = [];
  lines.push("profile: standard");
  if (language !== null) {
    lines.push(`# Detected language: ${language}`);
  }
  lines.push(...renderCommandsYaml(commands));
  return lines.join("\n");
}
