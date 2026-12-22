import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanPluginLoadHistory } from "../src/adapters/opencode/log-scan";

const created: string[] = [];

/** Real temp directory, registered for teardown after the test. */
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "df-log-scan-"));
  created.push(dir);
  return dir;
}

/** Write a host log with the given lines (one per entry, newline-terminated). */
async function logFile(lines: string[]): Promise<string> {
  const dir = await makeTempDir();
  const file = join(dir, "opencode.log");
  await writeFile(file, `${lines.join("\n")}\n`, "utf8");
  return file;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("scanPluginLoadHistory", () => {
  const packageDir = "/home/dev/packages/odf-core";

  it("counts loads and failures for the package and keeps the last of each", async () => {
    const file = await logFile([
      'timestamp=2026-12-13T10:00:00.000Z level=INFO run=a msg="loading plugin" id=/home/dev/packages/odf-core entrypoint=file:///x role=server',
      "timestamp=2026-12-13T10:00:01.000Z level=WARN run=a message=\"failed to load plugin\" target=/home/dev/packages/odf-core ref=err_1 cause=\"Cause([Die(SyntaxError: Export named 'FILE_TOOLS' not found in module '/x/protect.js'.)])\" http.span=1 role=server",
      'timestamp=2026-12-13T10:00:02.000Z level=INFO run=b msg="loading plugin" id=/home/dev/packages/odf-attribution entrypoint=file:///y role=server',
      'timestamp=2026-12-13T10:00:03.000Z level=INFO run=b msg="loading plugin" id=/home/dev/packages/odf-core entrypoint=file:///x role=server',
    ]);
    const history = await scanPluginLoadHistory([file], packageDir);
    expect(history.scanned).toEqual([file]);
    expect(history.loads).toBe(2);
    expect(history.failures).toBe(1);
    expect(history.lastLoad?.at).toBe("2026-12-13T10:00:03.000Z");
    expect(history.lastFailure?.at).toBe("2026-12-13T10:00:01.000Z");
    expect(history.lastFailure?.cause).toContain("FILE_TOOLS");
  });

  it("matches failure targets that name a file inside the package", async () => {
    const file = await logFile([
      'timestamp=2026-12-13T10:00:00.000Z level=WARN run=a message="failed to load plugin" target=/home/dev/packages/odf-core/dist/adapters/opencode/index.js ref=err_2 cause="Cause([Die(Error: Cannot load)])" role=server',
    ]);
    const history = await scanPluginLoadHistory([file], packageDir);
    expect(history.failures).toBe(1);
  });

  it("ignores unrelated packages, malformed lines, and skipped logs", async () => {
    const file = await logFile([
      "not a log line",
      'timestamp=2026-12-13T10:00:00.000Z level=WARN run=a message="failed to load plugin" target=/home/dev/packages/other ref=err_3 cause="Cause([Die(Error: boom)])" role=server',
    ]);
    const history = await scanPluginLoadHistory(
      [file, join(tmpdir(), "df-does-not-exist.log")],
      packageDir,
    );
    expect(history.failures).toBe(0);
    expect(history.loads).toBe(0);
    expect(history.otherPlugins).toBe(1);
    expect(history.scanned).toEqual([file]);
  });

  it("reads the tail only, so an old failure beyond the byte cap is out of scope", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "opencode.log");
    const oldLine =
      'timestamp=2026-12-01T00:00:00.000Z level=WARN run=a message="failed to load plugin" target=/home/dev/packages/odf-core ref=err_old cause="Cause([Die(Error: old)])" role=server';
    const padding = "x".repeat(4096);
    const newLine =
      'timestamp=2026-12-13T10:00:00.000Z level=INFO run=b msg="loading plugin" id=/home/dev/packages/odf-core entrypoint=file:///x role=server';
    await writeFile(file, `${oldLine}\n${padding}\n${newLine}\n`, "utf8");
    const history = await scanPluginLoadHistory([file], packageDir, { maxBytesPerLog: 1024 });
    expect(history.failures).toBe(0);
    expect(history.loads).toBe(1);
  });

  it("keeps the newest event regardless of the order files are scanned in", async () => {
    // The caller hands logs newest-mtime-first. A plain "last assignment
    // wins" would end on the *oldest* file's evidence and report a failure
    // that a later rebuild already recovered (or miss a live one).
    const dir = await makeTempDir();
    const newest = join(dir, "opencode.log");
    const older = join(dir, "opencode.log.1");
    await writeFile(
      newest,
      `${[
        'timestamp=2026-12-13T12:00:00.000Z level=INFO run=b msg="loading plugin" id=/home/dev/packages/odf-core entrypoint=file:///x role=server',
        'timestamp=2026-12-13T12:05:00.000Z level=WARN run=b message="failed to load plugin" target=/home/dev/packages/odf-core ref=err_new cause="Cause([Die(SyntaxError: newest)])" role=server',
      ].join("\n")}\n`,
      "utf8",
    );
    await writeFile(
      older,
      `${[
        'timestamp=2026-12-13T10:00:00.000Z level=WARN run=a message="failed to load plugin" target=/home/dev/packages/odf-core ref=err_old cause="Cause([Die(SyntaxError: oldest)])" role=server',
        'timestamp=2026-12-13T11:00:00.000Z level=INFO run=b msg="loading plugin" id=/home/dev/packages/odf-core entrypoint=file:///x role=server',
      ].join("\n")}\n`,
      "utf8",
    );
    const history = await scanPluginLoadHistory([newest, older], "/home/dev/packages/odf-core");
    expect(history.scanned).toEqual([newest, older]);
    expect(history.loads).toBe(2);
    expect(history.failures).toBe(2);
    expect(history.lastLoad?.at).toBe("2026-12-13T12:00:00.000Z");
    expect(history.lastFailure?.at).toBe("2026-12-13T12:05:00.000Z");
    expect(history.lastFailure?.cause).toContain("newest");
  });

  it("matches the registry spec an installed plugin is logged under", async () => {
    const dir = await makeTempDir();
    const installed = join(dir, "pkg");
    await mkdir(installed, { recursive: true });
    await writeFile(
      join(installed, "package.json"),
      JSON.stringify({ name: "opencode-dev-framework" }),
      "utf8",
    );
    const file = await logFile([
      'timestamp=2026-12-13T12:00:00.000Z level=INFO run=a msg="loading plugin" id=opencode-dev-framework@1.23.0 entrypoint=file:///x role=server',
      'timestamp=2026-12-13T12:01:00.000Z level=WARN run=a message="failed to load plugin" target=opencode-dev-framework ref=err_9 cause="Cause([Die(Error: nope)])" role=server',
    ]);
    const history = await scanPluginLoadHistory([file], installed);
    expect(history.loads).toBe(1);
    expect(history.failures).toBe(1);
    expect(history.otherPlugins).toBe(0);
  });

  it("reads quoted id and target values that contain spaces", async () => {
    const packageDir = "/home/dev/packages/odf core";
    const file = await logFile([
      'timestamp=2026-12-13T12:00:00.000Z level=INFO run=a msg="loading plugin" id="/home/dev/packages/odf core" entrypoint=file:///x role=server',
      'timestamp=2026-12-13T12:01:00.000Z level=WARN run=a message="failed to load plugin" target="/home/dev/packages/odf core/dist/entry.js" ref=err_10 cause="Cause([Die(Error: spaced)])" role=server',
    ]);
    const history = await scanPluginLoadHistory([file], packageDir);
    expect(history.loads).toBe(1);
    expect(history.failures).toBe(1);
    expect(history.otherPlugins).toBe(0);
  });

  it("counts plugin lines that name another package instead of passing silently", async () => {
    const file = await logFile([
      'timestamp=2026-12-13T12:00:00.000Z level=INFO run=a msg="loading plugin" id=@tarquinen/opencode-dcp@latest entrypoint=file:///x role=server',
      'timestamp=2026-12-13T12:01:00.000Z level=INFO run=a msg="loading plugin" id=../odf-core entrypoint=file:///y role=server',
    ]);
    const history = await scanPluginLoadHistory([file], "/home/dev/packages/odf-core");
    expect(history.loads).toBe(0);
    expect(history.failures).toBe(0);
    expect(history.otherPlugins).toBe(2);
  });

  it("does not parse a mid-line fragment as an event", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "opencode.log");
    const loadLine =
      'timestamp=2026-12-13T10:00:00.000Z level=INFO run=b msg="loading plugin" id=/home/dev/packages/odf-core entrypoint=file:///x role=server';
    await writeFile(file, `${loadLine}\n`, "utf8");
    // Cut so the tail starts inside the load line, after its timestamp field.
    const offset = loadLine.indexOf("run=b");
    const history = await scanPluginLoadHistory([file], packageDir, {
      maxBytesPerLog: loadLine.length + 1 - offset,
    });
    expect(history.loads).toBe(0);
    expect(history.failures).toBe(0);
  });
});
