import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compileGlobMatchers, invalidateGlobMatchers } from "../src/core/command-utils";
import { dfIgnore } from "../src/core/commands";
import { resolveConfig } from "../src/core/config";
import { type EditDrainEvent, FileEditDrain } from "../src/core/edit-drain";
import { filterGateIgnored, inspectCompletion, matchGateIgnore } from "../src/core/harness";
import type { CommandResult, RunCommand } from "../src/core/host";
import {
  canonicalReviewConfig,
  computeSpecialistSignature,
} from "../src/core/specialist-signature";
import type { ResolvedConfig } from "../src/core/types";

function standardConfig(): ResolvedConfig {
  return resolveConfig({ profile: "standard" }, "/project/.opencode-dev-framework.yml");
}

function stubRun() {
  const run: RunCommand = async () => {
    const result: CommandResult = { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    return result;
  };
  return run;
}

describe("Plan 33 WP-01: session-ignore matcher invalidation", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "df-hotpath-wp01-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("an add after compile excludes the file on the next match", async () => {
    const session: string[] = [];
    // Prime the cache with the empty array, as a gate evaluation would.
    expect(compileGlobMatchers(session)).toEqual([]);
    expect(
      matchGateIgnore(standardConfig(), session, "scratch/note.txt", directory),
    ).toBeUndefined();

    const result = await dfIgnore(directory, session, standardConfig(), {
      patterns: ["scratch/**"],
      store: false,
      list: false,
      remove: [],
    });
    expect(result.added).toEqual(["scratch/**"]);

    expect(matchGateIgnore(standardConfig(), session, "scratch/note.txt", directory)).toBe(
      "scratch/**",
    );
    expect(
      filterGateIgnored(standardConfig(), session, ["src/a.ts", "scratch/note.txt"], directory),
    ).toEqual(["src/a.ts"]);
  });

  it("a remove after compile makes the file coverable again", async () => {
    const session: string[] = ["scratch/**"];
    // Prime the cache with the non-empty array.
    expect(matchGateIgnore(standardConfig(), session, "scratch/note.txt", directory)).toBe(
      "scratch/**",
    );

    const result = await dfIgnore(directory, session, standardConfig(), {
      patterns: [],
      store: false,
      list: false,
      remove: ["scratch/**"],
    });
    expect(result.removed).toEqual(["scratch/**"]);

    expect(
      matchGateIgnore(standardConfig(), session, "scratch/note.txt", directory),
    ).toBeUndefined();
    expect(
      filterGateIgnored(standardConfig(), session, ["src/a.ts", "scratch/note.txt"], directory),
    ).toEqual(["src/a.ts", "scratch/note.txt"]);
  });

  it("re-adding a removed pattern matches a freshly created array", async () => {
    const session: string[] = [];
    expect(compileGlobMatchers(session)).toEqual([]);
    await dfIgnore(directory, session, standardConfig(), {
      patterns: ["scratch/**"],
      store: false,
      list: false,
      remove: [],
    });
    await dfIgnore(directory, session, standardConfig(), {
      patterns: [],
      store: false,
      list: false,
      remove: ["scratch/**"],
    });
    await dfIgnore(directory, session, standardConfig(), {
      patterns: ["scratch/**"],
      store: false,
      list: false,
      remove: [],
    });

    const fresh: string[] = ["scratch/**"];
    for (const file of ["scratch/note.txt", "src/a.ts", "other.md"]) {
      expect(matchGateIgnore(standardConfig(), session, file, directory)).toBe(
        matchGateIgnore(standardConfig(), fresh, file, directory),
      );
    }
  });

  it("a no-op invocation keeps the cached compilation", async () => {
    const session: string[] = ["scratch/**"];
    const before = compileGlobMatchers(session);
    const result = await dfIgnore(directory, session, standardConfig(), {
      patterns: ["scratch/**"],
      store: false,
      list: false,
      remove: [],
    });
    expect(result.alreadyPresent).toEqual(["scratch/**"]);
    // Same reference: the cache was not dropped for a no-op.
    expect(compileGlobMatchers(session)).toBe(before);
  });

  it("immutable config arrays keep reusing compiled matchers", () => {
    const patterns: readonly string[] = ["dist/**"];
    expect(compileGlobMatchers(patterns)).toBe(compileGlobMatchers(patterns));
    invalidateGlobMatchers(["dist/**"]);
    // A different array identity with equal contents is a different cache
    // entry, but the immutable array above still returns its own entry.
    expect(compileGlobMatchers(patterns)).toBe(compileGlobMatchers(patterns));
  });

  it("a full inspection reflects add then remove through the live session array", async () => {
    const config = resolveConfig(
      { profile: "standard", commands: { typecheck: "true", test: "true" } },
      join(directory, ".opencode-dev-framework.yml"),
    );
    const session: string[] = [];
    const run = stubRun();
    const inspect = () =>
      inspectCompletion({
        run,
        config,
        directory,
        trackerFiles: ["scratch/notes.md"],
        sessionIgnores: session,
      });

    expect((await inspect()).changedFiles).toEqual(["scratch/notes.md"]);

    await dfIgnore(directory, session, config, {
      patterns: ["scratch/**"],
      store: false,
      list: false,
      remove: [],
    });
    const ignored = await inspect();
    expect(ignored.changedFiles).toEqual([]);
    expect(ignored.ok).toBe(true);

    await dfIgnore(directory, session, config, {
      patterns: [],
      store: false,
      list: false,
      remove: ["scratch/**"],
    });
    expect((await inspect()).changedFiles).toEqual(["scratch/notes.md"]);
  });

  it("stored patterns persist to config while session matching stays live", async () => {
    writeFileSync(join(directory, ".dev-framework.yml"), "profile: standard\n");
    const config = resolveConfig(
      { profile: "standard", commands: { typecheck: "true", test: "true" } },
      join(directory, ".dev-framework.yml"),
    );
    const session: string[] = [];
    expect(compileGlobMatchers(session)).toEqual([]);

    const result = await dfIgnore(directory, session, config, {
      patterns: ["scratch/**"],
      store: true,
      list: false,
      remove: [],
    });
    expect(result.stored).toEqual(["scratch/**"]);

    // Session matching reflects the add immediately, without a reload.
    expect(matchGateIgnore(config, session, "scratch/note.txt", directory)).toBe("scratch/**");
  });
});

describe("Plan 33 WP-04: content-aware specialist identity", () => {
  let directory: string;

  const reviewConfig = canonicalReviewConfig(
    resolveConfig({ profile: "standard" }, "/project/.opencode-dev-framework.yml"),
  );
  const briefs = ["pattern brief", "style brief", "correctness brief"];
  const input = (
    overrides: {
      reason?: string;
      changedFiles?: string[];
      generation?: string | number;
      reviewConfig?: string;
      briefTexts?: string[];
    } = {},
  ) => ({
    reason: "review",
    changedFiles: ["b.ts", "a.ts"],
    directory,
    generation: "1:s-1",
    reviewConfig,
    briefTexts: briefs,
    ...overrides,
  });

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "df-hotpath-wp04-"));
    writeFileSync(join(directory, "a.ts"), "const a = 1;\n");
    writeFileSync(join(directory, "b.ts"), "const b = 2;\n");
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("is stable for identical bytes and order-independent scope", async () => {
    const first = await computeSpecialistSignature(input());
    const second = await computeSpecialistSignature(input({ changedFiles: ["a.ts", "b.ts"] }));
    expect(first).not.toBeNull();
    expect(second).toBe(first);
  });

  it("changes when the same paths carry changed bytes", async () => {
    const before = await computeSpecialistSignature(input());
    writeFileSync(join(directory, "a.ts"), "const a = 2;\n");
    const after = await computeSpecialistSignature(input());
    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });

  it("ignores byte-identical rewrites", async () => {
    const before = await computeSpecialistSignature(input());
    writeFileSync(join(directory, "a.ts"), "const a = 1;\n");
    expect(await computeSpecialistSignature(input())).toBe(before);
  });

  it("invalidates on scope add, remove, and reorder-independent identity", async () => {
    const base = await computeSpecialistSignature(input());
    writeFileSync(join(directory, "c.ts"), "const c = 3;\n");
    expect(
      await computeSpecialistSignature(input({ changedFiles: ["a.ts", "b.ts", "c.ts"] })),
    ).not.toBe(base);
    expect(await computeSpecialistSignature(input({ changedFiles: ["a.ts"] }))).not.toBe(base);
    // Same set in any order is the same scope.
    expect(await computeSpecialistSignature(input({ changedFiles: ["b.ts", "a.ts"] }))).toBe(base);
  });

  it("invalidates on brief edits, generation, reason, and review-config changes", async () => {
    const base = await computeSpecialistSignature(input());
    expect(
      await computeSpecialistSignature(
        input({ briefTexts: ["pattern brief!", ...briefs.slice(1)] }),
      ),
    ).not.toBe(base);
    expect(await computeSpecialistSignature(input({ generation: "1:s-2" }))).not.toBe(base);
    expect(await computeSpecialistSignature(input({ generation: "2:s-1" }))).not.toBe(base);
    expect(await computeSpecialistSignature(input({ reason: "gate" }))).not.toBe(base);
    expect(
      await computeSpecialistSignature(input({ reviewConfig: '{"profile":"strict"}' })),
    ).not.toBe(base);
  });

  it("returns null when a scope path is unreadable, without throwing", async () => {
    // `a.ts/inner` fails with ENOTDIR (not ENOENT): the fingerprint
    // helper reports genuinely unreadable input as null, so identity
    // cannot be established and the caller must dispatch fresh instead
    // of consulting or recording a dedup key.
    expect(await computeSpecialistSignature(input({ changedFiles: ["a.ts/inner"] }))).toBeNull();
  });

  it("treats deletions as deterministic identity", async () => {
    rmSync(join(directory, "b.ts"));
    const first = await computeSpecialistSignature(input());
    const second = await computeSpecialistSignature(input());
    expect(first).not.toBeNull();
    expect(second).toBe(first);
  });
});

describe("Plan 33 WP-02: FileEditDrain core", () => {
  function deferred<T = string>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("runs one cycle and returns its result when arrivals do not overlap", async () => {
    const events: EditDrainEvent[] = [];
    const drain = new FileEditDrain<string>({ onEvent: (event) => events.push(event) });
    const result = await drain.run({
      filePath: "a.ts",
      generation: 0,
      directory: "/project",
      work: async () => "cycle-1",
    });
    expect(result).toBe("cycle-1");
    expect(drain.activeCount).toBe(0);
    expect(events).toEqual([{ trailing: false, keyKind: "exact", outcome: "ok" }]);
  });

  it("coalesces a concurrent arrival into a trailing cycle", async () => {
    const drain = new FileEditDrain<string>();
    const gate = deferred<void>();
    let cycles = 0;
    const work = async () => {
      cycles += 1;
      const seen = cycles;
      if (seen === 1) {
        await gate.promise;
      }
      return `cycle-${seen}`;
    };
    const firstP = drain.run({ filePath: "a.ts", generation: 0, directory: "/p", work });
    await sleep(25);
    const secondP = drain.run({ filePath: "a.ts", generation: 0, directory: "/p", work });
    gate.resolve();
    const [first, second] = await Promise.all([firstP, secondP]);
    expect(cycles).toBe(2);
    // Both participants receive the FINAL cycle's result, never the
    // superseded intermediate.
    expect(first).toBe("cycle-2");
    expect(second).toBe("cycle-2");
    expect(drain.activeCount).toBe(0);
  });

  it("executes the newest arrival's work instead of the first arrival's stale closure", async () => {
    const drain = new FileEditDrain<string>();
    const gate = deferred<void>();
    const calls: string[] = [];
    const firstP = drain.run({
      filePath: "a.ts",
      generation: 0,
      directory: "/p",
      work: async () => {
        calls.push("first");
        await gate.promise;
        return "first-result";
      },
    });
    await sleep(10);
    const secondP = drain.run({
      filePath: "./a.ts",
      generation: 0,
      directory: "/p",
      work: async () => {
        calls.push("second");
        return "second-result";
      },
    });
    gate.resolve();
    expect(await Promise.all([firstP, secondP])).toEqual(["second-result", "second-result"]);
    expect(calls).toEqual(["first", "second"]);
  });

  it("re-arms for edits arriving during the trailing cycle", async () => {
    const drain = new FileEditDrain<string>();
    const gates = [deferred<void>(), deferred<void>()];
    let cycles = 0;
    const work = async () => {
      cycles += 1;
      if (cycles <= 2) {
        await gates[cycles - 1].promise;
      }
      return `cycle-${cycles}`;
    };
    const firstP = drain.run({ filePath: "a.ts", generation: 0, directory: "/p", work });
    await sleep(25);
    const secondP = drain.run({ filePath: "a.ts", generation: 0, directory: "/p", work });
    gates[0].resolve();
    await sleep(25);
    const thirdP = drain.run({ filePath: "a.ts", generation: 0, directory: "/p", work });
    gates[1].resolve();
    expect(await Promise.all([firstP, secondP, thirdP])).toEqual(["cycle-3", "cycle-3", "cycle-3"]);
    expect(cycles).toBe(3);
  });

  it("runs the newest work after a failing superseded cycle and clears the slot", async () => {
    const events: EditDrainEvent[] = [];
    const drain = new FileEditDrain<string>({ onEvent: (event) => events.push(event) });
    const gate = deferred<void>();
    const firstP = drain.run({
      filePath: "a.ts",
      generation: 0,
      directory: "/p",
      work: async () => {
        await gate.promise;
        throw new Error("lint exploded");
      },
    });
    await sleep(25);
    const secondP = drain.run({
      filePath: "a.ts",
      generation: 0,
      directory: "/p",
      work: async () => "late",
    });
    gate.resolve();
    await expect(firstP).resolves.toBe("late");
    await expect(secondP).resolves.toBe("late");
    expect(drain.activeCount).toBe(0);
    expect(events).toContainEqual({ trailing: false, keyKind: "exact", outcome: "error" });
    // The slot is clear: a later arrival starts a fresh cycle.
    await expect(
      drain.run({ filePath: "a.ts", generation: 0, directory: "/p", work: async () => "ok" }),
    ).resolves.toBe("ok");
  });

  it("drains same-path generations independently", async () => {
    const events: EditDrainEvent[] = [];
    const drain = new FileEditDrain<string>({ onEvent: (event) => events.push(event) });
    const gate = deferred<void>();
    const oldP = drain.run({
      filePath: "a.ts",
      generation: 0,
      directory: "/p",
      work: async () => {
        await gate.promise;
        return "old";
      },
    });
    await sleep(25);
    // Same normalized path under a new generation runs on its own — it
    // is never suppressed by, and never merges into, the old work.
    const fresh = await drain.run({
      filePath: "a.ts",
      generation: 1,
      directory: "/p",
      work: async () => "new",
    });
    expect(fresh).toBe("new");
    gate.resolve();
    expect(await oldP).toBe("old");
    expect(events).toContainEqual({ trailing: false, keyKind: "generation", outcome: "ok" });
  });

  it("normalizes aliases to one slot and classifies arrivals without paths", async () => {
    const events: EditDrainEvent[] = [];
    const drain = new FileEditDrain<string>({ onEvent: (event) => events.push(event) });
    const gate = deferred<void>();
    let cycles = 0;
    const work = async () => {
      cycles += 1;
      if (cycles === 1) {
        await gate.promise;
      }
      return `cycle-${cycles}`;
    };
    const firstP = drain.run({ filePath: "a.ts", generation: 0, directory: "/p", work });
    await sleep(25);
    const aliasP = drain.run({ filePath: "./a.ts", generation: 0, directory: "/p", work });
    await sleep(25);
    const exactP = drain.run({ filePath: "a.ts", generation: 0, directory: "/p", work });
    gate.resolve();
    expect(await Promise.all([firstP, aliasP, exactP])).toEqual(["cycle-2", "cycle-2", "cycle-2"]);
    expect(cycles).toBe(2);
    // Content-free arrival taxonomy: exact repeats and aliases share one
    // slot, and no event carries paths or contents.
    expect(events).toContainEqual({ trailing: true, keyKind: "exact", outcome: "coalesced" });
    expect(events).toContainEqual({ trailing: true, keyKind: "alias", outcome: "coalesced" });
    for (const event of events) {
      expect(Object.keys(event).sort()).toEqual(["keyKind", "outcome", "trailing"]);
    }
  });

  it("runs a trailing cycle after a failing cycle with a parked arrival", async () => {
    const events: EditDrainEvent[] = [];
    const drain = new FileEditDrain<string>({
      onEvent: (event) => {
        events.push(event);
      },
    });
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const work = async (): Promise<string> => {
      calls += 1;
      if (calls === 1) {
        // Hold the first cycle open until the second arrival parks,
        // then fail: the parked arrival's bytes were never linted.
        await gate;
        throw new Error("lint infra boom");
      }
      return "trailing-ok";
    };
    const firstP = drain.run({ filePath: "a.ts", generation: 0, work });
    // Let the first cycle start before the concurrent arrival lands.
    await sleep(10);
    const secondP = drain.run({ filePath: "a.ts", generation: 0, work });
    await sleep(10);
    release();
    // Both participants receive the trailing cycle's result: the final
    // bytes are always linted, and the parked arrival is never rejected
    // with a failure attributable to bytes it did not contribute to.
    await expect(firstP).resolves.toBe("trailing-ok");
    await expect(secondP).resolves.toBe("trailing-ok");
    expect(calls).toBe(2);
    expect(events.map((event) => event.outcome)).toEqual(["coalesced", "error", "ok"]);
  });

  it("rejects the runner when the only cycle fails", async () => {
    const drain = new FileEditDrain<string>();
    const failure = new Error("lint infra down");
    const firstP = drain.run({
      filePath: "a.ts",
      generation: 0,
      work: () => Promise.reject(failure),
    });
    await expect(firstP).rejects.toBe(failure);
  });
});
