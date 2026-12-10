import { describe, expect, it } from "vitest";
import {
  type BaselineEntry,
  type BaselineFile,
  type BaselineIO,
  baselineEntrySchema,
  baselineFileSchema,
  checkIdentity,
  entryChecks,
  formatAcceptanceNote,
  formatStaleNotice,
  fullyStaleEntries,
  gateFailureSignature,
  loadBaselineFile,
  matchBaselinePair,
  mergeBaselineEntries,
  writeBaselineFile,
} from "../src/core/baseline";
import type { GateReport, GateStep } from "../src/core/gate";

function step(name: string, exitCode: number | undefined, skipped = false): GateStep {
  return {
    name,
    skipped,
    ...(exitCode === undefined
      ? {}
      : { result: { stdout: "", stderr: "", exitCode, timedOut: false } }),
  };
}

function report(steps: GateStep[]): GateReport {
  const failedSteps = steps.filter(
    (s) => !s.skipped && s.result !== undefined && (s.result.exitCode !== 0 || s.result.timedOut),
  );
  return { ran: true, steps, ok: failedSteps.length === 0, failedSteps };
}

function memoryIO(files: Map<string, string>): BaselineIO {
  return {
    readFile: async (path: string) => {
      const content = files.get(path);
      if (content === undefined) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return content;
    },
    writeFile: async (path: string, content: string) => {
      files.set(path, content);
    },
  };
}

const ENTRY: BaselineEntry = {
  signature: "gate:lint:src/a.ts",
  files: ["src/a.ts"],
  acceptedAt: "2026-12-10",
  by: "X",
  reason: "legacy lint debt",
};

describe("baseline schemas", () => {
  it("accepts a well-formed entry and file", () => {
    expect(baselineEntrySchema.parse(ENTRY)).toEqual(ENTRY);
    expect(baselineFileSchema.parse({ version: 1, entries: [ENTRY] })).toEqual({
      version: 1,
      entries: [ENTRY],
    });
  });

  it("rejects an empty reason and a wrong version", () => {
    expect(() => baselineEntrySchema.parse({ ...ENTRY, reason: "" })).toThrow();
    expect(() => baselineFileSchema.parse({ version: 2, entries: [] })).toThrow();
  });
});

describe("checkIdentity", () => {
  it("strips the lint file suffix and passes other names through", () => {
    expect(checkIdentity("lint:src/a.ts")).toBe("lint");
    expect(checkIdentity("test")).toBe("test");
    expect(checkIdentity("typecheck")).toBe("typecheck");
    expect(checkIdentity("acceptance:coverage")).toBe("acceptance:coverage");
  });
});

describe("gateFailureSignature", () => {
  it("sorts names under the gate: prefix", () => {
    expect(gateFailureSignature(["lint:src/b.ts", "lint:src/a.ts"])).toBe(
      "gate:lint:src/a.ts,lint:src/b.ts",
    );
  });
});

describe("entryChecks", () => {
  it("maps signature segments through checkIdentity", () => {
    expect(entryChecks({ ...ENTRY, signature: "gate:lint:src/a.ts,lint:src/b.ts" })).toEqual([
      "lint",
      "lint",
    ]);
    expect(entryChecks({ ...ENTRY, signature: "gate:test,typecheck" })).toEqual([
      "test",
      "typecheck",
    ]);
    expect(entryChecks({ ...ENTRY, signature: "review:missing" })).toEqual([]);
  });
});

describe("matchBaselinePair", () => {
  const entries = [ENTRY];
  it("matches the exact pair regardless of file order", () => {
    expect(matchBaselinePair(entries, "gate:lint:src/a.ts", ["src/a.ts"])).toEqual(ENTRY);
  });

  it("rejects a different signature or a different file set", () => {
    expect(
      matchBaselinePair(entries, "gate:lint:src/a.ts", ["src/a.ts", "src/b.ts"]),
    ).toBeUndefined();
    expect(matchBaselinePair(entries, "gate:test", ["src/a.ts"])).toBeUndefined();
  });
});

describe("fullyStaleEntries", () => {
  const ranFail = step("lint:src/a.ts", 1);
  const ranPass = step("test", 0);
  it("reports an entry whose checks all ran green", () => {
    const r = report([step("lint:src/a.ts", 0)]);
    expect(fullyStaleEntries([ENTRY], r)).toEqual([ENTRY]);
  });

  it("keeps entries with a still-failing or skipped check", () => {
    const failing = report([ranFail, ranPass]);
    expect(fullyStaleEntries([ENTRY], failing)).toEqual([]);
    const skipped = report([step("lint:src/a.ts", undefined, true), ranPass]);
    expect(fullyStaleEntries([ENTRY], skipped)).toEqual([]);
  });

  it("reports partial overlap as not stale", () => {
    const two: BaselineEntry = { ...ENTRY, signature: "gate:lint:src/a.ts,test" };
    const r = report([ranFail, ranPass]);
    expect(fullyStaleEntries([two], r)).toEqual([]);
  });
});

describe("formatAcceptanceNote", () => {
  it("names the pair verbatim with acceptance metadata", () => {
    expect(formatAcceptanceNote(ENTRY)).toBe(
      "Known failures accepted in baseline (gate:lint:src/a.ts on src/a.ts — accepted 2026-12-10 by X: legacy lint debt). 0 new failures.",
    );
  });
});

describe("formatStaleNotice", () => {
  it("renders one prune line per entry", () => {
    expect(formatStaleNotice([ENTRY])).toBe(
      "Baseline entry gate:lint:src/a.ts on src/a.ts no longer fails — run `df baseline --prune`.",
    );
  });
});

describe("mergeBaselineEntries", () => {
  it("adds new keys, keeps curated entries, sorts for stable diffs", () => {
    const fresh: BaselineEntry = {
      signature: "gate:lint:src/b.ts",
      files: ["src/b.ts"],
      acceptedAt: "2026-12-11",
      reason: "TODO: why this is accepted",
    };
    const clobber: BaselineEntry = { ...ENTRY, reason: "TODO: why this is accepted" };
    const merged = mergeBaselineEntries([ENTRY], [clobber, fresh]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual(ENTRY);
    expect(merged[1]).toEqual(fresh);
  });
});

describe("load/write round-trip", () => {
  it("writes JSON with trailing newline and reads it back", async () => {
    const files = new Map<string, string>();
    const io = memoryIO(files);
    const file: BaselineFile = { version: 1, entries: [ENTRY] };
    await writeBaselineFile("/repo/.dev-framework/baseline.json", file, io);
    const raw = files.get("/repo/.dev-framework/baseline.json") ?? "";
    expect(raw.endsWith("\n")).toBe(true);
    expect(await loadBaselineFile("/repo/.dev-framework/baseline.json", io)).toEqual(file);
  });

  it("returns null when absent and throws naming the path when corrupt", async () => {
    const files = new Map<string, string>([["/repo/bad.json", "{ not json"]]);
    const io = memoryIO(files);
    await expect(loadBaselineFile("/repo/missing.json", io)).resolves.toBeNull();
    await expect(loadBaselineFile("/repo/bad.json", io)).rejects.toThrow("/repo/bad.json");
    files.set("/repo/bad.json", JSON.stringify({ version: 2, entries: [] }));
    await expect(loadBaselineFile("/repo/bad.json", io)).rejects.toThrow("/repo/bad.json");
  });
});
