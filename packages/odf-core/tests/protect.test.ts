import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/core/config";
import {
  checkToolCall,
  extractCommand,
  extractFilePath,
  extractFilePaths,
  extractPatchPaths,
  extractRedirectTargets,
  matchDangerousCommand,
  matchProtectedPath,
  toPermissionGuard,
} from "../src/core/protect";
import type { Config } from "../src/core/types";

function resolve(raw: Config) {
  return resolveConfig(raw, "/project/.opencode-dev-framework.yml");
}

const PROTECT = [".env*", "go.sum", "**/vendor/**"];

describe("checkToolCall: file tools", () => {
  it("denies an edit to a protected file in strict profile", () => {
    const config = resolve({ profile: "strict", protect: PROTECT });
    const result = checkToolCall(config, "edit", { filePath: ".env" }, "/project");
    expect(result.decision).toBe("deny");
    expect(result.matchedPattern).toBe(".env*");
    expect(result.reason).toContain(".env");
  });

  it("warns on an edit to a protected file in advisory profile", () => {
    const config = resolve({ profile: "advisory", protect: PROTECT });
    const result = checkToolCall(config, "edit", { filePath: ".env.production" }, "/project");
    expect(result.decision).toBe("warn");
    expect(result.matchedPattern).toBe(".env*");
  });

  it("warn reason states the write was allowed, never that it was blocked", () => {
    const config = resolve({ profile: "advisory", protect: PROTECT });
    const result = checkToolCall(config, "edit", { filePath: ".env.production" }, "/project");
    expect(result.decision).toBe("warn");
    expect(result.reason ?? "").not.toContain("is blocked");
    expect(result.reason ?? "").toContain("allowed with a warning");
  });

  it("deny reason keeps the exact blocked wording", () => {
    const config = resolve({ profile: "strict", protect: PROTECT });
    const result = checkToolCall(config, "edit", { filePath: ".env" }, "/project");
    expect(result.decision).toBe("deny");
    expect(result.reason).toBe('edit on protected path ".env" is blocked (matched ".env*")');
  });

  it("allows an edit to a non-protected file", () => {
    const config = resolve({ profile: "strict", protect: PROTECT });
    const result = checkToolCall(config, "edit", { filePath: "src/main.go" }, "/project");
    expect(result.decision).toBe("allow");
  });

  it("matches nested glob patterns with absolute paths", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    const result = checkToolCall(
      config,
      "write",
      { filePath: "/project/third_party/vendor/lib/x.go" },
      "/project",
    );
    expect(result.decision).toBe("deny");
    expect(result.matchedPattern).toBe("**/vendor/**");
  });

  it("matches basename for slash-less patterns at any depth", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    const result = checkToolCall(config, "write", { filePath: "config/.env.local" }, "/project");
    expect(result.decision).toBe("deny");
    expect(result.matchedPattern).toBe(".env*");
  });

  it("supports patch and alternative path arg keys", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    expect(checkToolCall(config, "patch", { path: "go.sum" }, "/project").decision).toBe("deny");
  });
});

describe("checkToolCall: shell tools", () => {
  it("denies git push", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    const result = checkToolCall(config, "bash", { command: "git push origin main" }, "/project");
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("git push");
    expect(result.matchedPattern).toBe("git push");
  });

  it("denies rm -rf", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    const result = checkToolCall(config, "bash", { command: "rm -rf build/" }, "/project");
    expect(result.decision).toBe("deny");
  });

  it("warns instead of denying in advisory profile", () => {
    const config = resolve({ profile: "advisory", protect: PROTECT });
    const result = checkToolCall(config, "bash", { command: "git push" }, "/project");
    expect(result.decision).toBe("warn");
    expect(result.reason ?? "").not.toContain("is blocked");
    expect(result.reason ?? "").toContain("allowed with a warning");
  });

  it("deny reason names the command once as blocked", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    const result = checkToolCall(config, "bash", { command: "git push origin main" }, "/project");
    expect(result.decision).toBe("deny");
    expect(result.reason ?? "").toContain("is blocked");
    expect(result.reason ?? "").toContain("pushing is a deliberate user action");
  });

  it("allows safe commands", () => {
    const config = resolve({ profile: "strict", protect: PROTECT });
    expect(checkToolCall(config, "bash", { command: "go test ./..." }, "/project").decision).toBe(
      "allow",
    );
  });

  it("denies a shell redirect into a protected path (same seam as DSH/Pi)", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    const result = checkToolCall(config, "bash", { command: "echo x > .env" }, "/project");
    expect(result.decision).toBe("deny");
    expect(result.matchedPattern).toBe(".env*");
  });

  it("denies a tee into a protected path", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    const result = checkToolCall(config, "bash", { command: "echo x | tee go.sum" }, "/project");
    expect(result.decision).toBe("deny");
    expect(result.matchedPattern).toBe("go.sum");
  });

  it("allows a shell redirect into an unprotected path", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    expect(
      checkToolCall(config, "bash", { command: "echo x > /tmp/scratch.txt" }, "/project").decision,
    ).toBe("allow");
  });

  it("warns on a protected redirect in advisory profile", () => {
    const config = resolve({ profile: "advisory", protect: PROTECT });
    const result = checkToolCall(config, "bash", { command: "echo x > .env" }, "/project");
    expect(result.decision).toBe("warn");
  });
});

describe("checkToolCall: preparsed shell", () => {
  it("honors preparsed redirect targets instead of re-parsing (plan 33 WP-15)", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    // "echo hi" parses to no targets — the marker proves the seam used
    // the pre-parsed list, not a fresh parse of the command.
    const withPreparsed = checkToolCall(
      config,
      "bash",
      { command: "echo hi" },
      "/project",
      undefined,
      { command: "echo hi", redirectTargets: [".env"] },
    );
    expect(withPreparsed.decision).toBe("deny");
    expect(withPreparsed.matchedPattern).toBe(".env*");
    const withoutPreparsed = checkToolCall(config, "bash", { command: "echo hi" }, "/project");
    expect(withoutPreparsed.decision).toBe("allow");
  });

  it("falls back to deriving from args when preparsed fields are omitted", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    const result = checkToolCall(
      config,
      "bash",
      { command: "echo x > .env" },
      "/project",
      undefined,
      {},
    );
    expect(result.decision).toBe("deny");
    expect(result.matchedPattern).toBe(".env*");
  });

  it("prefers the preparsed command over re-extracting args", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    const result = checkToolCall(config, "bash", { command: "echo hi" }, "/project", undefined, {
      command: "git push",
    });
    expect(result.decision).toBe("deny");
  });

  it("threads preparsed targets through the permission seam", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    const withPreparsed = toPermissionGuard(config, "shell", ["echo hi"], "/project", {
      command: "echo hi",
      redirectTargets: [".env"],
    });
    expect(withPreparsed?.decision).toBe("deny");
    expect(toPermissionGuard(config, "shell", ["echo hi"], "/project")).toBeNull();
  });

  it("checks every resource in multi-target edit and shell permission batches", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    const multiEdit = toPermissionGuard(
      config,
      "edit",
      ["src/a.ts", ".env.production"],
      "/project",
    );
    expect(multiEdit?.decision).toBe("deny");
    expect(multiEdit?.matchedPattern).toBe(".env*");
    expect(toPermissionGuard(config, "edit", ["src/a.ts", "src/b.ts"], "/project")).toBeNull();

    // Shell resources are per-segment command strings, not one full command line.
    const multiShell = toPermissionGuard(config, "shell", ["echo hi", "git push"], "/project");
    expect(multiShell?.decision).toBe("deny");
    expect(toPermissionGuard(config, "shell", ["echo hi", "ls"], "/project")).toBeNull();
  });
});

describe("patch-text path extraction and OpenCode patch tool guards", () => {
  const PATCH_TEXT = [
    "*** Begin Patch",
    "*** Add File: src/added.ts",
    "+export const added = 1;",
    "*** Update File: src/updated.ts",
    "*** Move to: src/moved.ts",
    "@@",
    "-old",
    "+new",
    "*** Delete File: .env.production",
    "*** End Patch",
    "",
  ].join("\n");

  it("extracts Add/Update/Delete/Move header targets in order", () => {
    expect(extractPatchPaths(PATCH_TEXT)).toEqual([
      "src/added.ts",
      "src/updated.ts",
      "src/moved.ts",
      ".env.production",
    ]);
    expect(extractPatchPaths("plain text without headers")).toEqual([]);
    expect(extractPatchPaths({ patchText: 1 })).toEqual([]);
  });

  it("extractFilePaths returns all patch paths and single-path fallbacks", () => {
    expect(extractFilePaths({ patchText: PATCH_TEXT })).toEqual([
      "src/added.ts",
      "src/updated.ts",
      "src/moved.ts",
      ".env.production",
    ]);
    expect(extractFilePaths({ path: "src/a.ts" })).toEqual(["src/a.ts"]);
    expect(extractFilePaths({ patchText: "" })).toEqual([]);
    expect(extractFilePaths(null)).toEqual([]);
  });

  it("checkToolCall guards patch hunk targets even when a later hunk is protected", () => {
    const config = resolve({ profile: "strict", protect: PROTECT });
    const result = checkToolCall(config, "patch", { patchText: PATCH_TEXT }, "/project");
    expect(result.decision).toBe("deny");
    expect(result.matchedPattern).toBe(".env*");

    const safePatch = [
      "*** Begin Patch",
      "*** Add File: src/ok-a.ts",
      "+a",
      "*** Add File: src/ok-b.ts",
      "+b",
      "*** End Patch",
      "",
    ].join("\n");
    expect(checkToolCall(config, "patch", { patchText: safePatch }, "/project").decision).toBe(
      "allow",
    );
  });
});

describe("checkToolCall: disabled protection", () => {
  it("allows everything when the profile is off", () => {
    const config = resolveConfig({ protect: PROTECT });
    expect(config.profile).toBe("off");
    expect(checkToolCall(config, "edit", { filePath: ".env" }, "/project").decision).toBe("allow");
    expect(checkToolCall(config, "bash", { command: "git push" }, "/project").decision).toBe(
      "allow",
    );
  });

  it("allows everything when protect_off is true", () => {
    const config = resolve({ profile: "strict", protect: PROTECT, protect_off: true });
    expect(checkToolCall(config, "edit", { filePath: ".env" }, "/project").decision).toBe("allow");
    expect(checkToolCall(config, "bash", { command: "git push" }, "/project").decision).toBe(
      "allow",
    );
  });

  it("ignores unguarded tools and missing args", () => {
    const config = resolve({ profile: "strict", protect: PROTECT });
    expect(checkToolCall(config, "read", { filePath: ".env" }, "/project").decision).toBe("allow");
    expect(checkToolCall(config, "edit", {}, "/project").decision).toBe("allow");
    expect(checkToolCall(config, "bash", {}, "/project").decision).toBe("allow");
  });
});

describe("helpers", () => {
  it("extracts file paths and commands from args", () => {
    expect(extractFilePath({ filePath: "a" })).toBe("a");
    expect(extractFilePath({ path: "b" })).toBe("b");
    expect(extractFilePath({ file: "c" })).toBe("c");
    expect(extractFilePath({ nope: 1 })).toBeUndefined();
    expect(extractCommand({ command: "ls" })).toBe("ls");
    expect(extractCommand({})).toBeUndefined();
  });

  it("matches protected paths via matchProtectedPath", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    expect(matchProtectedPath(config, "go.sum")).toBe("go.sum");
    expect(matchProtectedPath(config, "src/main.go")).toBeUndefined();
  });

  it("normalizes path aliases before matching protected globs", () => {
    const config = resolve({ profile: "standard", protect: [".env*", "config/**"] });
    expect(matchProtectedPath(config, "././.env")).toBe(".env*");
    expect(matchProtectedPath(config, "sub/../.env")).toBe(".env*");
    expect(matchProtectedPath(config, "././config/../config/secret.txt")).toBe("config/**");
    expect(matchProtectedPath(config, "config/../other/secret.txt")).toBeUndefined();
  });

  it("detects dangerous commands by command position, not quoted prose", () => {
    expect(matchDangerousCommand("git push origin main")?.what).toBe("git push");
    expect(matchDangerousCommand("git status")).toBeUndefined();
    expect(matchDangerousCommand('echo "git push"')).toBeUndefined();
    expect(matchDangerousCommand('git commit -m "never push with git push"')).toBeUndefined();
    expect(matchDangerousCommand("echo dd of=x")).toBeUndefined();
    expect(matchDangerousCommand("echo mkfs.ext4")).toBeUndefined();
    // Shell word concatenation/escapes still execute as the dangerous word.
    expect(matchDangerousCommand('git pu""sh origin main')?.what).toBe("git push");
    expect(matchDangerousCommand("g\\it push origin main")?.what).toBe("git push");
    expect(matchDangerousCommand('git reset "--hard"')?.what).toBe("git reset --hard");
    expect(matchDangerousCommand("git -C repo push origin main")?.what).toBe("git push");
    expect(matchDangerousCommand("echo hi | sudo -u root git push")?.what).toBe("git push");
    expect(matchDangerousCommand("env A=1 bash -lc 'git push'")?.what).toBe("git push");
    expect(matchDangerousCommand("eval 'git push'")?.what).toBe("git push");
    expect(matchDangerousCommand("echo hi | xargs -I {} rm -rf {}")?.what).toContain("rm -rf");
    expect(matchDangerousCommand("find . -name x -exec rm -rf {} +")?.what).toContain("rm -rf");
    expect(matchDangerousCommand("rm --recursive --force build")?.what).toContain("rm -rf");
    expect(matchDangerousCommand("rm -r -f build")?.what).toContain("rm -rf");
    expect(matchDangerousCommand("rm -- -rf")).toBeUndefined();
    expect(matchDangerousCommand("rm -f build")).toBeUndefined();
    expect(matchDangerousCommand("git clean --force")?.what).toBe("git clean -f");
    expect(matchDangerousCommand("git clean -n")).toBeUndefined();
    expect(matchDangerousCommand("git clean -n -f")).toBeUndefined();
    expect(matchDangerousCommand("git clean --dry-run --force")).toBeUndefined();
    expect(matchDangerousCommand("$'git' push origin main")?.what).toBe("git push");
    expect(matchDangerousCommand("echo `git push`")?.what).toBe("git push");
    expect(matchDangerousCommand("dd if=a of=/dev/sda")?.what).toBe("dd with of=");
    expect(matchDangerousCommand("mkfs.ext4 /dev/sda")?.what).toBe("mkfs");
  });

  it("extracts shell redirect and tee targets, ignoring reads and heredocs", () => {
    expect(extractRedirectTargets("cat > out.md <<'EOF'")).toEqual(["out.md"]);
    expect(extractRedirectTargets("printf x >> logs/a.txt 2> err.txt")).toEqual([
      "logs/a.txt",
      "err.txt",
    ]);
    expect(extractRedirectTargets("echo hi | tee a.md b.md")).toEqual(["a.md", "b.md"]);
    expect(extractRedirectTargets('tee -a "my file.md"')).toEqual(["my file.md"]);
    expect(extractRedirectTargets("2>glued.md")).toEqual(["glued.md"]);
    // Reads, log-capture idioms (`2>&1`), and heredoc bodies name no file target.
    expect(extractRedirectTargets("grep review.md src/")).toEqual([]);
    expect(extractRedirectTargets("cat .opencode/opencode-dev-framework/review.md")).toEqual([]);
    expect(extractRedirectTargets("cat <<'EOF'\nreview.md\nEOF")).toEqual([]);
    expect(extractRedirectTargets("ls -la 2>&1 | head -n 5")).toEqual([]);
    expect(extractRedirectTargets("pytest test_greet.py -v 2>&1; echo EXIT=$?")).toEqual([]);
    expect(extractRedirectTargets("python3 -c \"print('hello() ->', greet.hello())\"")).toEqual([]);
    expect(extractRedirectTargets('echo "x > y"')).toEqual([]);
    expect(
      extractRedirectTargets(
        "python3 - <<'EOF'\nimport re\nif len(line) > 120:\n    print(line)\nEOF",
      ),
    ).toEqual([]);
    // A `<<<` herestring word reappearing as a later line must not start
    // a heredoc strip: the real redirect inside stays visible (no missed
    // write for the guard).
    expect(extractRedirectTargets("cat <<< hello\n> real.md\nhello")).toEqual(["real.md"]);
  });

  it("catches wrapper-prefixed tee, noclobber redirects, and argv writers", () => {
    expect(extractRedirectTargets("echo hi | sudo tee out.md")).toEqual(["out.md"]);
    expect(extractRedirectTargets("echo hi | /usr/bin/tee out.md")).toEqual(["out.md"]);
    expect(extractRedirectTargets("FOO=bar tee out.md")).toEqual(["out.md"]);
    expect(extractRedirectTargets("echo hi | env A=b tee out.md")).toEqual(["out.md"]);
    expect(extractRedirectTargets("echo x > $'.env'")).toEqual([".env"]);
    expect(extractRedirectTargets('echo x > $".env"')).toEqual([".env"]);
    expect(extractRedirectTargets("echo `echo x > .env`")).toEqual([".env"]);
    expect(extractRedirectTargets("find . -exec cp /tmp/x .env \\;")).toEqual([".env"]);
    expect(extractRedirectTargets("find . -exec sh -c 'echo x > .env' \\;")).toEqual([".env"]);
    expect(extractRedirectTargets("find . -execdir cp /tmp/x .env \\;")).toEqual([".env"]);
    expect(extractRedirectTargets("find . -ok cp /tmp/x .env \\;")).toEqual([".env"]);
    expect(extractRedirectTargets("echo hi >| out.md")).toEqual(["out.md"]);
    expect(extractRedirectTargets("echo hi 2>| err.md")).toEqual(["err.md"]);
    expect(extractRedirectTargets("cp a.md out.md")).toEqual(["out.md"]);
    expect(extractRedirectTargets("mv a.md out.md")).toEqual(["out.md"]);
    expect(extractRedirectTargets("install -m 644 a.md out.md")).toEqual(["out.md"]);
    expect(extractRedirectTargets("sed -i s/x/y/ out.md")).toEqual(["out.md"]);
    // Reads stay silent: plain tee position in prose, sed without -i.
    expect(extractRedirectTargets('echo "tee out.md"')).toEqual([]);
    expect(extractRedirectTargets("sed s/x/y/ out.md")).toEqual([]);
    expect(extractRedirectTargets("cat out.md")).toEqual([]);
  });

  it("follows wrappers, nested shell scripts, and long sed flags", () => {
    expect(extractRedirectTargets("sudo cp /tmp/x .env")).toEqual([".env"]);
    expect(extractRedirectTargets("sudo -u root cp /tmp/x .env")).toEqual([".env"]);
    expect(extractRedirectTargets("env A=1 tee .env")).toEqual([".env"]);
    expect(extractRedirectTargets('bash -c "echo x > .env"')).toEqual([".env"]);
    expect(extractRedirectTargets("sh -lc 'cp a.md .env'")).toEqual([".env"]);
    expect(extractRedirectTargets('eval "echo x > .env"')).toEqual([".env"]);
    expect(extractRedirectTargets("sed --in-place=.bak s/a/b/ .env")).toEqual([".env"]);
    expect(extractRedirectTargets("sed --in-place s/a/b/ .env")).toEqual([".env"]);
    expect(extractRedirectTargets("sed -ri s/a/b/ .env")).toEqual([".env"]);
    expect(extractRedirectTargets("sed -Ei s/a/b/ .env")).toEqual([".env"]);
    expect(extractRedirectTargets("bash -c 'echo hi' > log.txt")).toEqual(["log.txt"]);
    expect(extractRedirectTargets("echo \"bash -c 'echo > .env'\"")).toEqual([]);
    expect(extractRedirectTargets("ba\"\"sh -c 'echo x > .env'")).toEqual([".env"]);
    const config = resolve({ profile: "standard", protect: PROTECT });
    expect(
      checkToolCall(config, "bash", { command: "echo x > $'.env'" }, "/project").decision,
    ).toBe("deny");
    expect(
      checkToolCall(config, "bash", { command: "find . -exec cp /tmp/x .env \\;" }, "/project")
        .decision,
    ).toBe("deny");
  });

  it("keeps quoted redirect and pipe text literal when quotes attach mid-word", () => {
    // Regression: read-only git format strings leaked `%n%ci%n%B'` and `=`
    // into the changed-file journal (DSH session 1aa7d962, 2026-12-22).
    expect(
      extractRedirectTargets(
        "git show --stat --format='%H%n%an <%ae>%n%ci%n%B' 05f9bca2b1 | head -60",
      ),
    ).toEqual([]);
    expect(
      extractRedirectTargets(
        "git for-each-ref --format='%(committerdate:short) %(refname:short)' | awk '$1 >= \"2026-11-01\"'",
      ),
    ).toEqual([]);
    expect(extractRedirectTargets("git log -1 --format='%h | tee out.md'")).toEqual([]);
    expect(extractRedirectTargets("VAR='a > .env' git status")).toEqual([]);
    // A read-only command is not denied as a write to a protected path.
    const config = resolve({ profile: "standard", protect: PROTECT });
    expect(
      checkToolCall(config, "bash", { command: "git log -1 --format='%H > .env'" }).decision,
    ).toBe("allow");
    // Real writes still surface, including quoted targets that contain `>`.
    expect(extractRedirectTargets("echo hi > 'out file.md'")).toEqual(["out file.md"]);
    expect(extractRedirectTargets('echo hi > "out > file.md"')).toEqual(["out > file.md"]);
    expect(extractRedirectTargets("echo hi > out\\ file.md")).toEqual(["out file.md"]);
  });

  it("treats unquoted newlines as command boundaries", () => {
    // `tee` operands must not leak into the next line and vice versa.
    expect(extractRedirectTargets("echo hi | tee out.md\ncat .env")).toEqual(["out.md"]);
    expect(extractRedirectTargets("cd /tmp\ncp a .env")).toEqual([".env"]);
    expect(extractRedirectTargets("sed s/x/y/ out.md\nsed -i s/a/b/ in.md")).toEqual(["in.md"]);
    // The read-only second line is not denied via an invented target.
    const config = resolve({ profile: "standard", protect: PROTECT });
    expect(
      checkToolCall(config, "bash", { command: "echo hi | tee out.md\ncat .env" }).decision,
    ).toBe("allow");
  });

  it("keeps glued redirects and wrapped commands recognizable", () => {
    expect(extractRedirectTargets("(echo x)>.env")).toEqual([".env"]);
    expect(extractRedirectTargets("echo x;>.env")).toEqual([".env"]);
    // Backslash-newline continuation disappears instead of becoming a token.
    expect(extractRedirectTargets("echo x > \\\n  .env")).toEqual([".env"]);
    expect(extractRedirectTargets("echo hi | \\\n  tee .env")).toEqual([".env"]);
    // Quoted or escaped command words still execute as commands.
    expect(extractRedirectTargets("\\cp a .env")).toEqual([".env"]);
    expect(extractRedirectTargets("\\tee .env")).toEqual([".env"]);
    expect(extractRedirectTargets('"cp" a .env')).toEqual([".env"]);
    expect(extractRedirectTargets("c'p' a .env")).toEqual([".env"]);
  });

  it("stands down when the host already denies the tool globally (edit)", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    // OpenCode denies all edits; the plugin should not duplicate the block.
    const hostPermissions = { edit: "deny" };
    const result = checkToolCall(
      config,
      "edit",
      { filePath: "go.sum" },
      undefined,
      hostPermissions,
    );
    expect(result.decision).toBe("allow");
  });

  it("stands down when the host already denies the tool globally (bash)", () => {
    const config = resolve({ profile: "standard" });
    const hostPermissions = { bash: "deny" };
    const result = checkToolCall(
      config,
      "bash",
      { command: "git push" },
      undefined,
      hostPermissions,
    );
    expect(result.decision).toBe("allow");
  });

  it("still guards protected paths when the host allows the tool", () => {
    const config = resolve({ profile: "standard", protect: PROTECT });
    const hostPermissions = { edit: "allow" };
    const result = checkToolCall(
      config,
      "edit",
      { filePath: "go.sum" },
      undefined,
      hostPermissions,
    );
    expect(result.decision).toBe("deny");
  });
});

describe("checkToolCall: hostPermissions tolerance", () => {
  it("does not throw when hostPermissions is an OpenCode-style object", () => {
    const config = resolve({ profile: "standard", protect: [".env*"] });
    // OpenCode passes `permission` as a tool-to-mode object, not an array.
    const openCodePermission = { bash: "deny", edit: "deny", read: "allow", task: {} };
    expect(() =>
      checkToolCall(
        config,
        "write",
        { filePath: "/tmp/somefile.txt" },
        "/project",
        openCodePermission,
      ),
    ).not.toThrow();
  });

  it("allows a non-protected write when hostPermissions is an empty object", () => {
    const config = resolve({ profile: "standard", protect: [".env*"] });
    const result = checkToolCall(
      config,
      "write",
      { filePath: "/tmp/somefile.txt" },
      "/project",
      {},
    );
    expect(result.decision).toBe("allow");
  });

  it("still guards protected paths when hostPermissions is an empty object", () => {
    const config = resolve({ profile: "standard", protect: [".env*"] });
    const result = checkToolCall(config, "write", { filePath: ".env" }, "/project", {});
    expect(result.decision).toBe("deny");
  });

  it("does not throw when hostPermissions is an unexpected (non-object) value", () => {
    const config = resolve({ profile: "standard", protect: [".env*"] });
    expect(() =>
      checkToolCall(
        config,
        "bash",
        { command: "ls" },
        "/project",
        "deny" as unknown as Record<string, unknown>,
      ),
    ).not.toThrow();
    expect(() =>
      checkToolCall(config, "bash", { command: "ls" }, "/project", ["deny"] as unknown as Record<
        string,
        unknown
      >),
    ).not.toThrow();
  });

  it("keeps guarding when bash permission is an object map (ambiguous)", () => {
    const config = resolve({ profile: "standard" });
    const hostPermissions = { bash: { "*": "deny" } };
    const result = checkToolCall(
      config,
      "bash",
      { command: "git push" },
      "/project",
      hostPermissions,
    );
    expect(result.decision).toBe("deny");
  });

  it("does not stand down for ask/allow modes", () => {
    const config = resolve({ profile: "standard" });
    const result = checkToolCall(config, "bash", { command: "git push" }, "/project", {
      bash: "ask",
    });
    expect(result.decision).toBe("deny");
  });
});

describe("matchProtectedPath matcher cache", () => {
  it("returns consistent results across repeated calls on one config", () => {
    const config = resolve({ profile: "strict", protect: PROTECT });
    for (let i = 0; i < 10; i += 1) {
      expect(matchProtectedPath(config, ".env", "/project")).toBe(".env*");
      expect(matchProtectedPath(config, "src/main.go", "/project")).toBeUndefined();
    }
  });

  it("does not leak compiled matchers across config objects", () => {
    const strict = resolve({ profile: "strict", protect: PROTECT });
    const other = resolve({ profile: "strict", protect: ["only-here.txt"] });
    expect(matchProtectedPath(strict, ".env", "/project")).toBe(".env*");
    expect(matchProtectedPath(other, ".env", "/project")).toBeUndefined();
    expect(matchProtectedPath(other, "only-here.txt", "/project")).toBe("only-here.txt");
    // The first config still answers from its own patterns.
    expect(matchProtectedPath(strict, ".env", "/project")).toBe(".env*");
  });
});
