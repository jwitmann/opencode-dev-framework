import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GateReport, GateStep } from "../src/core/gate";
import {
  captureFailedStepOutputs,
  GATE_OUTPUT_DIR,
  gateOutputFileName,
  gateOutputRelPath,
  MAX_GATE_OUTPUT_AGE_MS,
  MAX_GATE_OUTPUT_HEADER_CHARS,
  MAX_GATE_OUTPUT_TAIL_CHARS,
  pruneFailedStepOutputs,
  stepOutputTail,
} from "../src/core/gate-output";

/**
 * Failed-step output capture: the block must name where the failure text is,
 * so diagnosis does not depend on re-running the suite. Four properties
 * matter beyond the happy path — attribution steps stay out (their output is
 * scanner evidence), a diagnostic write can never change a verdict, the
 * captured report is a copy (the failure memo's stored steps are never
 * mutated into naming a file a later run prunes), and each evaluation writes
 * its own directory (so two concurrent runs cannot delete each other's file).
 */

function failing(overrides: Partial<GateStep> = {}): GateStep {
  return {
    name: "test",
    command: ["npm", "run", "test"],
    skipped: false,
    result: {
      stdout: "PASS src/a.test.ts\nFAIL src/b.test.ts\n  expected 1 to be 2",
      stderr: "",
      exitCode: 1,
      timedOut: false,
    },
    ...overrides,
  };
}

function reportOf(...steps: GateStep[]): GateReport {
  return { ran: true, steps, ok: false, failedSteps: steps };
}

const tempDirs: string[] = [];

async function tempProject(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "odf-gate-output-"));
  tempDirs.push(dir);
  return dir;
}

/** Run directories present under the capture root. */
async function runDirs(dir: string): Promise<string[]> {
  try {
    return await readdir(join(dir, ".dev-framework", GATE_OUTPUT_DIR));
  } catch {
    return [];
  }
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("gate output paths", () => {
  it("derives a filesystem-safe name from any step name", () => {
    expect(gateOutputFileName("test")).toMatch(/^test-[0-9a-f]{8}\.log$/);
    expect(gateOutputFileName("lint:src/a.ts")).toMatch(/^lint-src-a\.ts-[0-9a-f]{8}\.log$/);
    expect(gateOutputFileName("attribution:packages/odf-core/tsconfig.json")).toMatch(
      /^attribution-packages-odf-core-tsconfig\.json-[0-9a-f]{8}\.log$/,
    );
    expect(gateOutputFileName("!!!")).toMatch(/^step-[0-9a-f]{8}\.log$/);
  });

  it("never collides two names that sanitize to the same stem", () => {
    // Lossy sanitization would otherwise point one step at another's text.
    expect(gateOutputFileName("lint:src/my file.ts")).not.toBe(
      gateOutputFileName("lint:src/my-file.ts"),
    );
    expect(gateOutputFileName("acceptance:api contract")).not.toBe(
      gateOutputFileName("acceptance:api-contract"),
    );
  });

  it("keeps the file name bounded for a long path", () => {
    const name = gateOutputFileName(`lint:${"deep/dir/".repeat(60)}file.ts`);
    expect(name.length).toBeLessThan(210);
    expect(name.endsWith(".log")).toBe(true);
  });

  it("names the file project-relatively inside its run directory", () => {
    const expected = `.dev-framework/${GATE_OUTPUT_DIR}/abc12345/${gateOutputFileName("test")}`;
    expect(gateOutputRelPath("test", "abc12345")).toBe(expected);
  });
});

describe("step output tails", () => {
  it("keeps the whole output when it fits", () => {
    expect(stepOutputTail(failing())).toContain("expected 1 to be 2");
    expect(stepOutputTail(failing())).not.toContain("truncated");
  });

  it("keeps the last lines of an oversized output and says so first", () => {
    const stdout = `${"progress line\n".repeat(5000)}the actual failure`;
    const tail = stepOutputTail(
      failing({ result: { stdout, stderr: "", exitCode: 1, timedOut: false } }),
    );
    expect(tail).toContain("the actual failure");
    expect(tail).toContain("(truncated)");
    // A tail cap must announce itself before the kept text, not after.
    expect(tail.indexOf("(truncated)")).toBeLessThan(tail.indexOf("progress line"));
    expect(tail.length).toBeLessThan(MAX_GATE_OUTPUT_TAIL_CHARS + 200);
  });

  it("never starts the tail on half of a surrogate pair", () => {
    // The cut is `length - limit`. With an even limit and 2-unit pairs the cut
    // always lands on a high surrogate, so the guard is only reachable at an
    // odd limit — build the fixture where it actually fires and assert that
    // premise, or the test passes with the guard deleted.
    const limit = 5;
    const stdout = `ab${"😀".repeat(10)}`;
    const naiveStart = stdout.length - limit;
    expect(stdout.charCodeAt(naiveStart)).toBeGreaterThanOrEqual(0xdc00);
    expect(stdout.charCodeAt(naiveStart)).toBeLessThanOrEqual(0xdfff);
    const tail = stepOutputTail(
      failing({ result: { stdout, stderr: "", exitCode: 1, timedOut: false } }),
      limit,
    );
    const body = tail.slice(tail.indexOf("\n") + 1);
    expect(body.charCodeAt(0)).toBeGreaterThanOrEqual(0xd800);
    expect(body.charCodeAt(0)).toBeLessThanOrEqual(0xdbff);
  });

  it("reports nothing for a step that said nothing", () => {
    expect(
      stepOutputTail(
        failing({ result: { stdout: "  ", stderr: "", exitCode: 1, timedOut: false } }),
      ),
    ).toBe("");
  });
});

describe("captureFailedStepOutputs", () => {
  it("writes the failure text and returns a report naming the path", async () => {
    const dir = await tempProject();
    const captured = await captureFailedStepOutputs(dir, reportOf(failing()));
    const path = captured.failedSteps[0]?.outputPath;
    expect(path).toBeDefined();
    expect(captured.steps[0]?.outputPath).toBe(path);
    const written = await readFile(join(dir, path ?? ""), "utf8");
    expect(written).toContain("# step: test");
    expect(written).toContain("# command: npm run test");
    expect(written).toContain("expected 1 to be 2");
  });

  it("never mutates the input steps — the failure memo keeps its record", async () => {
    const dir = await tempProject();
    const stored = failing();
    const memoReport = reportOf(stored);
    const captured = await captureFailedStepOutputs(dir, memoReport);
    // The memo's step objects are untouched: a path stamped after storage
    // would name a file a later evaluation prunes.
    expect(stored.outputPath).toBeUndefined();
    expect(memoReport.failedSteps[0]).toBe(stored);
    expect(captured.failedSteps[0]).not.toBe(stored);
    // A replay captures into its own run directory, not the previous one.
    const replayed = await captureFailedStepOutputs(dir, memoReport);
    expect(replayed.failedSteps[0]?.outputPath).not.toBe(captured.failedSteps[0]?.outputPath);
  });

  it("keeps an earlier run's capture readable after a later failure", async () => {
    const dir = await tempProject();
    const first = await captureFailedStepOutputs(dir, reportOf(failing({ name: "lint:src/a.ts" })));
    const second = await captureFailedStepOutputs(
      dir,
      reportOf(failing({ name: "lint:src/b.ts" })),
    );
    const firstPath = first.failedSteps[0]?.outputPath ?? "";
    const secondPath = second.failedSteps[0]?.outputPath ?? "";
    expect(firstPath).not.toBe(secondPath);
    // Both survive: the second capture never removed the first one's dir.
    expect(await readFile(join(dir, firstPath), "utf8")).toContain("# step: lint:src/a.ts");
    expect(await readFile(join(dir, secondPath), "utf8")).toContain("# step: lint:src/b.ts");
  });

  it("captures a timed-out step, matching the gate's failure predicate", async () => {
    const dir = await tempProject();
    // `timedOut` with exit 0 is a failed step; the capture must not skip it.
    const step = failing({
      result: { stdout: "partial", stderr: "", exitCode: 0, timedOut: true },
    });
    const captured = await captureFailedStepOutputs(dir, reportOf(step));
    expect(captured.failedSteps[0]?.outputPath).toBeDefined();
  });

  it("leaves attribution steps alone — their output is scanner evidence", async () => {
    const dir = await tempProject();
    const step = failing({ name: "attribution:packages/odf-core/tsconfig.json" });
    const captured = await captureFailedStepOutputs(dir, reportOf(step));
    expect(captured.failedSteps[0]?.outputPath).toBeUndefined();
    expect(step.outputPath).toBeUndefined();
    // Nothing was written at all — not even an empty run directory.
    expect(await runDirs(dir)).toEqual([]);
  });

  it("ignores passing and skipped steps", async () => {
    const dir = await tempProject();
    const passed = failing({
      name: "typecheck",
      result: { stdout: "ok", stderr: "", exitCode: 0, timedOut: false },
    });
    const skipped = failing({ name: "lint:src/a.ts", skipped: true });
    const captured = await captureFailedStepOutputs(dir, reportOf(passed, skipped));
    expect(captured.failedSteps[0]?.outputPath).toBeUndefined();
    expect(captured.failedSteps[1]?.outputPath).toBeUndefined();
    expect(await runDirs(dir)).toEqual([]);
  });

  it("a write failure never throws, never stamps a path, and never changes the verdict", async () => {
    const dir = await tempProject();
    // A regular file where the framework directory belongs: mkdir must fail.
    await writeFile(join(dir, ".dev-framework"), "not a directory", "utf8");
    const step = failing();
    const captured = await captureFailedStepOutputs(dir, reportOf(step));
    expect(captured.failedSteps[0]?.outputPath).toBeUndefined();
    // The verdict is untouched: the step still fails on its own result.
    expect(captured.ok).toBe(false);
    expect(captured.failedSteps[0]?.result?.exitCode).toBe(1);
  });

  it("leaves no empty run directory when every failing step was silent", async () => {
    const dir = await tempProject();
    const silent = failing({ result: { stdout: "  ", stderr: "", exitCode: 1, timedOut: false } });
    const captured = await captureFailedStepOutputs(dir, reportOf(silent));
    expect(captured.failedSteps[0]?.outputPath).toBeUndefined();
    expect(await runDirs(dir)).toEqual([]);
  });

  it("captures a failed per-file lint step too", async () => {
    // The exclusion is attribution only: lint rows are the caller's own tool
    // output, so their failure text is exactly what the block should name.
    const dir = await tempProject();
    const captured = await captureFailedStepOutputs(
      dir,
      reportOf(failing({ name: "lint:src/a.ts", command: ["biome", "check", "src/a.ts"] })),
    );
    expect(captured.failedSteps[0]?.outputPath).toContain("lint-src-a.ts-");
  });

  it("bounds the command header, not just the tail", async () => {
    const dir = await tempProject();
    const longCommand = ["npm", "run", "test", "--", ...Array(400).fill("src/many/files.ts")];
    const captured = await captureFailedStepOutputs(
      dir,
      reportOf(failing({ command: longCommand })),
    );
    const written = await readFile(join(dir, captured.failedSteps[0]?.outputPath ?? ""), "utf8");
    const header = written.split("\n").find((line) => line.startsWith("# command:")) ?? "";
    // The marker is budgeted inside the cap, so the line never exceeds
    // "# command: " plus the cap.
    expect(header.length).toBeLessThanOrEqual(MAX_GATE_OUTPUT_HEADER_CHARS + "# command: ".length);
    expect(header).toContain("(truncated)");
  });
});

describe("pruneFailedStepOutputs", () => {
  it("removes expired runs and keeps fresh ones", async () => {
    const dir = await tempProject();
    const root = join(dir, ".dev-framework", GATE_OUTPUT_DIR);
    await mkdir(join(root, "expired"), { recursive: true });
    await mkdir(join(root, "fresh"), { recursive: true });
    const old = new Date(Date.now() - MAX_GATE_OUTPUT_AGE_MS - 60_000);
    await utimes(join(root, "expired"), old, old);
    await pruneFailedStepOutputs(dir);
    expect(await runDirs(dir)).toEqual(["fresh"]);
  });

  it("never removes the caller's own run, even when its age looks expired", async () => {
    // A wall-clock jump (or a stalled write) must not expire the files this
    // capture just wrote: `keep` exempts the current run.
    const dir = await tempProject();
    const captured = await captureFailedStepOutputs(dir, reportOf(failing()));
    const run = captured.failedSteps[0]?.outputPath?.split("/")[2] ?? "";
    const old = new Date(Date.now() - MAX_GATE_OUTPUT_AGE_MS - 60_000);
    await utimes(join(dir, ".dev-framework", GATE_OUTPUT_DIR, run), old, old);
    await pruneFailedStepOutputs(dir, run);
    expect(await runDirs(dir)).toEqual([run]);
    // Without the exemption the same directory is collectable.
    await pruneFailedStepOutputs(dir);
    expect(await runDirs(dir)).toEqual([]);
  });

  it("keeps a fresh sibling run while pruning", async () => {
    const dir = await tempProject();
    const captured = await captureFailedStepOutputs(dir, reportOf(failing()));
    // A second capture prunes, and the first run's file is still readable.
    await captureFailedStepOutputs(dir, reportOf(failing()));
    expect(await readFile(join(dir, captured.failedSteps[0]?.outputPath ?? ""), "utf8")).toContain(
      "# step: test",
    );
  });
});
