import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assessPluginLoad,
  checkBuiltEntries,
  checkDistFreshness,
  checkDistImports,
  isWithinPackage,
  listBuiltEntries,
  matchesPackageReference,
} from "../src/core/dist-health";

const created: string[] = [];

/** Real temp directory, registered for teardown after the test. */
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `df-dist-health-${prefix}-`));
  created.push(dir);
  return dir;
}

/** Materialize nested fixture files (parents created as needed). */
async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const path = join(root, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
  }
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("checkDistImports", () => {
  it("accepts a built entry that exports a V2 plugin definition", async () => {
    const dir = await makeTempDir("ok");
    await writeTree(dir, {
      "package.json": JSON.stringify({ exports: { ".": { import: "./dist/entry.js" } } }),
      "dist/entry.js": "export default { id: 'probe', setup() {} };\n",
    });
    const result = await checkDistImports(dir);
    expect(result.ok).toBe(true);
    expect(result.entry).toBe(join(dir, "dist/entry.js"));
    expect(result.error).toBeUndefined();
  });

  it("rejects a truncated entry the way a mid-build import does", async () => {
    const dir = await makeTempDir("truncated");
    await writeTree(dir, {
      "package.json": JSON.stringify({ exports: { ".": { import: "./dist/entry.js" } } }),
      // Exactly the shape a flush-left-half file has: unexpected end of input.
      "dist/entry.js": "export default { id: 'probe', setup() {\n",
    });
    const result = await checkDistImports(dir);
    expect(result.ok).toBe(false);
    expect(result.error).toBeDefined();
  });

  it("rejects an entry whose default export is not a plugin definition", async () => {
    const dir = await makeTempDir("shape");
    await writeTree(dir, {
      "package.json": JSON.stringify({ exports: { ".": { import: "./dist/entry.js" } } }),
      "dist/entry.js": "export default { id: 'probe' };\n",
    });
    const result = await checkDistImports(dir);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("not a V2 plugin definition");
  });

  it("reports a missing build instead of throwing", async () => {
    const dir = await makeTempDir("missing");
    await writeTree(dir, { "package.json": JSON.stringify({ main: "dist/index.js" }) });
    const result = await checkDistImports(dir);
    expect(result.ok).toBe(false);
    expect(result.entry).toBe(join(dir, "dist/index.js"));
    expect(result.error).toBeDefined();
  });
});

describe("checkDistFreshness", () => {
  it("is not applicable when the package ships without a source tree", async () => {
    const dir = await makeTempDir("nosrc");
    await writeTree(dir, {
      "package.json": JSON.stringify({ main: "dist/index.js" }),
      "dist/index.js": "export default 1;\n",
    });
    expect(await checkDistFreshness(dir)).toEqual({ applicable: false, stale: false });
  });

  it("flags a source tree newer than the build as stale", async () => {
    const dir = await makeTempDir("stale");
    await writeTree(dir, {
      "package.json": JSON.stringify({ main: "dist/index.js" }),
      "dist/index.js": "export default 1;\n",
      "src/core/thing.ts": "export const thing = 1;\n",
    });
    const past = new Date(Date.now() - 60_000);
    const now = new Date();
    await utimes(join(dir, "dist/index.js"), past, past);
    await utimes(join(dir, "src/core/thing.ts"), now, now);
    const result = await checkDistFreshness(dir);
    expect(result.applicable).toBe(true);
    expect(result.stale).toBe(true);
    expect(result.newestSource?.file).toBe(join(dir, "src/core/thing.ts"));
  });

  it("is fresh when the build is newer than every source file", async () => {
    const dir = await makeTempDir("fresh");
    await writeTree(dir, {
      "package.json": JSON.stringify({ main: "dist/index.js" }),
      "dist/index.js": "export default 1;\n",
      "src/index.ts": "export const value = 1;\n",
    });
    const past = new Date(Date.now() - 60_000);
    const now = new Date();
    await utimes(join(dir, "src/index.ts"), past, past);
    await utimes(join(dir, "dist/index.js"), now, now);
    const result = await checkDistFreshness(dir);
    expect(result.applicable).toBe(true);
    expect(result.stale).toBe(false);
  });

  it("is stale when sources exist but no built entry does", async () => {
    const dir = await makeTempDir("noentry");
    await writeTree(dir, {
      "package.json": JSON.stringify({ main: "dist/index.js" }),
      "src/index.ts": "export const value = 1;\n",
    });
    const result = await checkDistFreshness(dir);
    expect(result.applicable).toBe(true);
    expect(result.stale).toBe(true);
    expect(result.builtAt).toBeUndefined();
  });

  it("reports unknown freshness when src/ cannot be walked", async () => {
    const dir = await makeTempDir("unreadable");
    // A file where the source directory should be: `readdir` fails with
    // ENOTDIR regardless of user, unlike a permission test run as root.
    await writeTree(dir, {
      "package.json": JSON.stringify({ main: "dist/index.js" }),
      "dist/index.js": "export default 1;\n",
      src: "not a directory\n",
    });
    const result = await checkDistFreshness(dir);
    expect(result.applicable).toBe(true);
    expect(result.stale).toBe(false);
    expect(result.unreadable).toBe(true);
  });

  it("reports unknown freshness when a source subdirectory cannot be walked", async () => {
    const dir = await makeTempDir("subunreadable");
    await writeTree(dir, {
      "package.json": JSON.stringify({ main: "dist/index.js" }),
      "dist/index.js": "export default 1;\n",
      "src/index.ts": "export const value = 1;\n",
      "src/core/thing.ts": "export const thing = 1;\n",
    });
    const past = new Date(Date.now() - 60_000);
    const now = new Date();
    await utimes(join(dir, "src/index.ts"), past, past);
    await utimes(join(dir, "dist/index.js"), now, now);
    await chmod(join(dir, "src/core"), 0o000);
    try {
      const result = await checkDistFreshness(dir);
      expect(result.applicable).toBe(true);
      expect(result.stale).toBe(false);
      expect(result.unreadable).toBe(true);
    } finally {
      await chmod(join(dir, "src/core"), 0o755);
    }
  });
});

describe("isWithinPackage", () => {
  const packageDir = "/home/dev/packages/odf-core";

  it("matches the directory itself and paths inside it", () => {
    expect(isWithinPackage(packageDir, packageDir)).toBe(true);
    expect(isWithinPackage(`${packageDir}/dist/entry.js`, packageDir)).toBe(true);
    expect(isWithinPackage(`${packageDir}/`, packageDir)).toBe(true);
  });

  it("rejects parents, siblings, and the bare prefix", () => {
    expect(isWithinPackage("/home/dev/packages", packageDir)).toBe(false);
    expect(isWithinPackage(`${packageDir}-other`, packageDir)).toBe(false);
    expect(isWithinPackage("/home/dev/packages/odf-attribution", packageDir)).toBe(false);
    expect(isWithinPackage("/tmp/packages/odf-core", packageDir)).toBe(false);
  });
});

describe("matchesPackageReference", () => {
  const packageDir = "/home/dev/packages/odf-core";
  const name = "opencode-dev-framework";

  it("matches absolute paths inside the package, with or without a name", () => {
    expect(matchesPackageReference(`${packageDir}/dist/entry.js`, packageDir, name)).toBe(true);
    expect(matchesPackageReference(packageDir, packageDir)).toBe(true);
    expect(matchesPackageReference("/home/dev/packages/odf-core-x", packageDir, name)).toBe(false);
  });

  it("matches the registry spec a host logs for an npm install", () => {
    // Real shape from an installed plugin: a spec, not a path.
    expect(matchesPackageReference(name, packageDir, name)).toBe(true);
    expect(matchesPackageReference(`${name}@1.23.0`, packageDir, name)).toBe(true);
    expect(matchesPackageReference("node_modules/opencode-dev-framework", packageDir, name)).toBe(
      true,
    );
    expect(matchesPackageReference(`${name}-attribution`, packageDir, name)).toBe(false);
  });

  it("refuses to guess a relative path, which belongs to the host's cwd", () => {
    expect(matchesPackageReference("../odf-core", packageDir, name)).toBe(false);
    expect(matchesPackageReference("./probe", packageDir, name)).toBe(false);
  });

  it("unquotes quoted log values, including paths with spaces", () => {
    const spacedDir = "/home/dev/packages/odf core";
    expect(matchesPackageReference(`"${spacedDir}/dist/entry.js"`, spacedDir, name)).toBe(true);
    expect(matchesPackageReference(`'${name}@1.23.0',`, packageDir, name)).toBe(true);
    expect(matchesPackageReference('""', packageDir, name)).toBe(false);
    expect(matchesPackageReference(`"${name}-attribution"`, packageDir, name)).toBe(false);
  });

  it("does not treat unmatched or non-quote apostrophes as quoting", () => {
    expect(matchesPackageReference(`"${name}`, packageDir, name)).toBe(false);
    expect(matchesPackageReference(`${name}'`, packageDir, name)).toBe(false);
  });
});

describe("listBuiltEntries", () => {
  it("lists every exported JS entry and skips wildcards and source targets", async () => {
    const dir = await makeTempDir("entries");
    await writeTree(dir, {
      "package.json": JSON.stringify({
        exports: {
          ".": { import: "./dist/index.js" },
          "./dsh": { import: "./dist/adapters/dsh.js" },
          "./tui": { import: "./tui.tsx" },
          "./dist/*": { import: "./dist/*" },
        },
      }),
    });
    const entries = await listBuiltEntries(dir);
    expect(entries).toEqual([
      { key: ".", entry: join(dir, "dist/index.js") },
      { key: "./dsh", entry: join(dir, "dist/adapters/dsh.js") },
    ]);
  });

  it("rebases the same manifest onto a staging tree", async () => {
    const dir = await makeTempDir("staged");
    await writeTree(dir, {
      "package.json": JSON.stringify({ exports: { ".": { import: "./dist/index.js" } } }),
    });
    const entries = await listBuiltEntries(dir, { distDir: join(dir, "dist.staging") });
    expect(entries).toEqual([{ key: ".", entry: join(dir, "dist.staging/index.js") }]);
  });

  it("rebases a dotfile entry instead of treating it as outside dist/", async () => {
    const dir = await makeTempDir("dotfile");
    await writeTree(dir, {
      "package.json": JSON.stringify({ exports: { ".": { import: "./dist/..hidden.js" } } }),
    });
    const entries = await listBuiltEntries(dir, { distDir: join(dir, "dist.staging") });
    expect(entries).toEqual([{ key: ".", entry: join(dir, "dist.staging/..hidden.js") }]);
  });

  it("returns an empty list when the manifest is unavailable", async () => {
    const dir = await makeTempDir("noentries");
    expect(await listBuiltEntries(dir)).toEqual([]);
  });
});

describe("checkBuiltEntries", () => {
  it("reports a staged entry that does not import, leaving the real build alone", async () => {
    const dir = await makeTempDir("stagedbroken");
    await writeTree(dir, {
      "package.json": JSON.stringify({
        exports: { ".": { import: "./dist/index.js" }, "./dsh": { import: "./dist/dsh.js" } },
      }),
      "dist/index.js": "export default { id: 'probe', setup() {} };\n",
      "dist.staging/index.js": "export default { id: 'probe', setup() {} };\n",
      "dist.staging/dsh.js": "export const apply = (\n",
    });
    const result = await checkBuiltEntries(dir, { distDir: join(dir, "dist.staging") });
    expect(result.entries).toHaveLength(2);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.key).toBe("./dsh");
    // The live tree still imports: the staging check never touched it.
    expect((await checkDistImports(dir)).ok).toBe(true);
  });

  it("requires the root entry to be a plugin definition but not host entries", async () => {
    const dir = await makeTempDir("stagedshape");
    await writeTree(dir, {
      "package.json": JSON.stringify({
        exports: { ".": { import: "./dist/index.js" }, "./dsh": { import: "./dist/dsh.js" } },
      }),
      "dist/index.js": "export default { id: 'probe' };\n",
      "dist/dsh.js": "export function apply() {}\n",
    });
    const result = await checkBuiltEntries(dir);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.error).toContain("not a V2 plugin definition");
  });

  it("fails a staged entry that resolves outside the staging tree", async () => {
    const dir = await makeTempDir("outside");
    await writeTree(dir, {
      "package.json": JSON.stringify({ exports: { ".": { import: "./lib/index.js" } } }),
      "lib/index.js": "export default { id: 'probe', setup() {} };\n",
    });
    const result = await checkBuiltEntries(dir, { distDir: join(dir, "dist.staging") });
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.error).toContain("outside the staged tree");
  });
});

describe("assessPluginLoad", () => {
  const history = (loads: number, failures: number) => ({
    scanned: ["/tmp/x.log"],
    loads,
    failures,
    otherPlugins: 0,
  });

  it("reports a broken build before anything else", () => {
    const verdict = assessPluginLoad({
      buildOk: false,
      history: {
        ...history(0, 0),
        lastLoad: { at: "2026-12-13T11:00:00.000Z" },
        lastFailure: { at: "2026-12-13T10:00:00.000Z" },
      },
    });
    expect(verdict.status).toBe("broken");
    expect(verdict.isError).toBe(true);
    expect(verdict.lines[0]).toContain("build is broken");
  });

  it("reports a failure newer than the last load as failing", () => {
    const verdict = assessPluginLoad({
      buildOk: true,
      history: {
        ...history(3, 1),
        lastLoad: { at: "2026-12-13T10:00:00.000Z" },
        lastFailure: { at: "2026-12-13T10:18:50.409Z" },
      },
    });
    expect(verdict.status).toBe("failing");
    expect(verdict.isError).toBe(true);
  });

  it("treats a failure older than the last load as recovered", () => {
    const verdict = assessPluginLoad({
      buildOk: true,
      history: {
        ...history(5, 2),
        lastLoad: { at: "2026-12-13T12:53:32.024Z" },
        lastFailure: { at: "2026-12-13T10:18:50.409Z" },
      },
    });
    expect(verdict.status).toBe("loadable");
    expect(verdict.isError).toBe(false);
  });

  it("is loadable with history but no failures, and failing with a failure and no load", () => {
    expect(assessPluginLoad({ buildOk: true, history: history(2, 0) }).status).toBe("loadable");
    expect(
      assessPluginLoad({
        buildOk: true,
        history: {
          ...history(0, 1),
          lastFailure: { at: "2026-12-13T10:00:00.000Z", cause: "boom" },
        },
      }).status,
    ).toBe("failing");
  });
});
