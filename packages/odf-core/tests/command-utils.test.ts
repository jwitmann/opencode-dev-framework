import { describe, expect, it } from "vitest";
import {
  isPathWithin,
  matchGlobPatterns,
  normalizeCommandMap,
  normalizeProjectPath,
  splitCommand,
  toAbsolutePath,
} from "../src/core/command-utils";

describe("splitCommand", () => {
  it("splits a simple command into tokens", () => {
    expect(splitCommand("go test ./...")).toEqual(["go", "test", "./..."]);
  });

  it("honors double quotes", () => {
    expect(splitCommand('echo "hello world"')).toEqual(["echo", "hello world"]);
  });

  it("honors single quotes", () => {
    expect(splitCommand("echo 'hello world'")).toEqual(["echo", "hello world"]);
  });

  it("returns an empty array for empty input", () => {
    expect(splitCommand("")).toEqual([]);
  });
});

describe("normalizeCommandMap", () => {
  it("turns a string into a default command", () => {
    const result = normalizeCommandMap("eslint {file}");
    expect(result.default).toBe("eslint {file}");
    expect(result.byExtension).toEqual({});
  });

  it("keeps per-extension entries", () => {
    const result = normalizeCommandMap({ ".go": "golangci-lint run {file}" });
    expect(result.default).toBeUndefined();
    expect(result.byExtension).toEqual({ ".go": "golangci-lint run {file}" });
  });

  it("treats a 'default' key as the fallback command", () => {
    const result = normalizeCommandMap({
      default: "eslint {file}",
      ".go": "golangci-lint run {file}",
    });
    expect(result.default).toBe("eslint {file}");
    expect(result.byExtension).toEqual({ ".go": "golangci-lint run {file}" });
  });

  it("returns an empty map for undefined", () => {
    const result = normalizeCommandMap(undefined);
    expect(result.default).toBeUndefined();
    expect(result.byExtension).toEqual({});
  });
});

describe("toAbsolutePath", () => {
  it("passes absolute paths through untouched", () => {
    expect(toAbsolutePath("/abs/main.go", "/project")).toBe("/abs/main.go");
  });

  it("joins relative paths onto cwd", () => {
    expect(toAbsolutePath("src/a.ts", "/project")).toBe("/project/src/a.ts");
  });

  it("passes relative paths through when cwd is absent", () => {
    expect(toAbsolutePath("src/a.ts")).toBe("src/a.ts");
  });
});

describe("normalizeProjectPath", () => {
  it("relativizes absolute paths and normalizes separators", () => {
    expect(normalizeProjectPath("/project/src/a.ts", "/project")).toBe("src/a.ts");
    expect(normalizeProjectPath("src\\a.ts")).toBe("src/a.ts");
    expect(normalizeProjectPath("src/a.ts", "/project")).toBe("src/a.ts");
  });

  it("collapses dot, dot-dot, and duplicate segments", () => {
    expect(normalizeProjectPath("././.env")).toBe(".env");
    expect(normalizeProjectPath("sub/../.env")).toBe(".env");
    expect(normalizeProjectPath("a//b/./c.ts")).toBe("a/b/c.ts");
  });

  it("preserves trailing slashes, empty input, and escaping paths", () => {
    expect(normalizeProjectPath("scratch/")).toBe("scratch/");
    expect(normalizeProjectPath("")).toBe("");
    expect(normalizeProjectPath("sub/../../x")).toBe("../x");
  });

  it("maps the project directory itself to the empty path", () => {
    expect(normalizeProjectPath("/project", "/project")).toBe("");
  });
});

describe("isPathWithin", () => {
  it("accepts the base and paths inside it", () => {
    expect(isPathWithin("/project", "/project")).toBe(true);
    expect(isPathWithin("/project/src/a.ts", "/project")).toBe(true);
  });

  it("rejects siblings, parents, and unrelated absolute paths", () => {
    expect(isPathWithin("/project-other/a.ts", "/project")).toBe(false);
    expect(isPathWithin("/a.ts", "/project")).toBe(false);
    expect(isPathWithin("/elsewhere/a.ts", "/project")).toBe(false);
  });
});

describe("matchGlobPatterns", () => {
  it("normalizes the candidate and returns the matching pattern", () => {
    expect(matchGlobPatterns(["dist/**"], "src/../dist/out.js", "/project")).toBe("dist/**");
    expect(matchGlobPatterns(["dist/**"], "/project/./dist/out.js", "/project")).toBe("dist/**");
  });

  it("matches slash-less patterns against basenames and misses cleanly", () => {
    expect(matchGlobPatterns(["*.log"], "logs/app.log", "/project")).toBe("*.log");
    expect(matchGlobPatterns(["dist/**"], "src/a.ts", "/project")).toBeUndefined();
  });
});
