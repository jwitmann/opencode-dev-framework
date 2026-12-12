import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AttributionError,
  type BlameInfo,
  blameFindings,
  EmptyFindingsError,
  type Finding,
  formatForeignFinding,
  normalizeColumns,
  parseBlamePorcelain,
  registerFindingTranslator,
  splitFindings,
  translateProducerOutput,
} from "../src/core/attribution";
import { createBlockStore, createStuckSnapshotStore } from "../src/core/block-store";
import { resolveConfig } from "../src/core/config";
import { createChangedFileTracker } from "../src/core/gate";
import { createFailureMemo, createPassCache, evaluateCompletion } from "../src/core/harness";
import type { RunCommand } from "../src/core/host";
import type { LogFn, LogLevel } from "../src/core/logger";
import {
  markSessionCreated,
  type SessionActivityMap,
  startedAtForSession,
} from "../src/core/session-activity";

// Plan 42: core ships no translators — the harness block below registers
// a SARIF-shaped stub translator, never the moved companion one. The stub
// parses exactly the subset the sarifDoc helper emits, fail-closed on
// anything else, so the suite still proves the harness programs to ports.
registerFindingTranslator("test-sarif", (stdout) => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new AttributionError("Producer stdout is not JSON");
  }
  const record = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  const runs = record(parsed)?.runs;
  if (!Array.isArray(runs)) throw new AttributionError("SARIF has no runs");
  const findings: Finding[] = [];
  for (const run of runs) {
    const results = record(run)?.results;
    if (!Array.isArray(results)) continue;
    for (const item of results) {
      const entry = record(item);
      const physical = record(
        Array.isArray(entry?.locations) ? record(entry?.locations[0])?.physicalLocation : undefined,
      );
      const uri = record(physical?.artifactLocation)?.uri;
      const region = record(physical?.region);
      const ruleId = entry?.ruleId;
      const message = record(entry?.message)?.text;
      if (
        typeof uri !== "string" ||
        typeof region?.startLine !== "number" ||
        typeof region?.endLine !== "number" ||
        typeof ruleId !== "string" ||
        typeof message !== "string"
      ) {
        throw new AttributionError("SARIF result missing ruleId, location, region, or message");
      }
      findings.push({
        path: uri,
        startLine: region.startLine,
        endLine: region.endLine,
        ruleId,
        message,
      });
    }
  }
  // Return what was parsed (possibly empty) — the core owns the
  // empty error, same contract as real translators.
  return findings;
});

describe("translator registry mechanics", () => {
  it("unknown format fails closed", () => {
    expect(() => translateProducerOutput("{}", "never-registered")).toThrowError(
      "Unknown findings format: never-registered",
    );
  });

  it("registered formats resolve through the registry", () => {
    expect(() =>
      translateProducerOutput(JSON.stringify({ version: "2.1.0", runs: [] }), "test-sarif"),
    ).toThrowError("Producer reported no findings");
  });

  it("empty lists throw EmptyFindingsError, still caught as AttributionError", () => {
    let caught: unknown;
    try {
      translateProducerOutput(JSON.stringify({ version: "2.1.0", runs: [] }), "test-sarif");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EmptyFindingsError);
    expect(caught).toBeInstanceOf(AttributionError);
  });
});

function findingAt(path: string, startLine: number, endLine = startLine): Finding {
  return { path, startLine, endLine, ruleId: "no-eval", message: "m" };
}

describe("split rule (canned author-times — the genuine fail-before)", () => {
  const findings = [findingAt("app.py", 5), findingAt("legacy.py", 2)];
  // Session started at t=1000; app.py line blamed to t=2000 (session),
  // legacy.py line blamed to t=500 (foreign).
  const blame = new Map<string, BlameInfo>([
    ["app.py:5", { authorTime: 2000, commit: "abc123" }],
    ["legacy.py:2", { authorTime: 500, commit: "def456" }],
  ]);

  it("old blame → foreign, new blame → session", () => {
    const { session, foreign } = splitFindings(findings, blame, new Set(), 1000);
    expect(session.map((f) => f.path)).toEqual(["app.py"]);
    expect(foreign.map((f) => f.path)).toEqual(["legacy.py"]);
  });

  it("flipping the canned times flips the verdict", () => {
    const flipped = new Map<string, BlameInfo>([
      ["app.py:5", { authorTime: 500, commit: "def456" }],
      ["legacy.py:2", { authorTime: 2000, commit: "abc123" }],
    ]);
    const { session, foreign } = splitFindings(findings, flipped, new Set(), 1000);
    expect(session.map((f) => f.path)).toEqual(["legacy.py"]);
    expect(foreign.map((f) => f.path)).toEqual(["app.py"]);
  });

  it("boundary tie (blame == start) → session (fail-safe)", () => {
    const tied = new Map<string, BlameInfo>([
      ["app.py:5", { authorTime: 1000, commit: "abc123" }],
      ["legacy.py:2", { authorTime: 1000, commit: "def456" }],
    ]);
    const { session, foreign } = splitFindings(findings, tied, new Set(), 1000);
    expect(session).toHaveLength(2);
    expect(foreign).toHaveLength(0);
  });

  it("raced regions → session even with old blame", () => {
    const { session, foreign } = splitFindings(findings, blame, new Set(["legacy.py:2-2"]), 1000);
    expect(session.map((f) => f.path)).toEqual(["app.py", "legacy.py"]);
    expect(foreign).toHaveLength(0);
  });

  it("multi-line span: any session-side line → session", () => {
    const span = [findingAt("mix.py", 10, 12)];
    const mixed = new Map<string, BlameInfo>([
      ["mix.py:10", { authorTime: 500, commit: "old" }],
      ["mix.py:11", { authorTime: 2000, commit: "new" }],
      ["mix.py:12", { authorTime: 500, commit: "old" }],
    ]);
    const { session, foreign } = splitFindings(span, mixed, new Set(), 1000);
    expect(session).toHaveLength(1);
    expect(foreign).toHaveLength(0);
  });

  it("multi-line span, all foreign → foreign", () => {
    const span = [findingAt("mix.py", 10, 12)];
    const old = new Map<string, BlameInfo>([
      ["mix.py:10", { authorTime: 500, commit: "old" }],
      ["mix.py:11", { authorTime: 500, commit: "old" }],
      ["mix.py:12", { authorTime: 500, commit: "old" }],
    ]);
    const { session, foreign } = splitFindings(span, old, new Set(), 1000);
    expect(session).toHaveLength(0);
    expect(foreign).toHaveLength(1);
  });
});

describe("parseBlamePorcelain", () => {
  // Real-shape fixture: boundary ^sha block with author-time lines,
  // `previous`/`filename` annotations, tab-suffixed header.
  const PORCELAIN = [
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 1 1 2\tapp.py",
    "author Alice",
    "author-time 1000",
    "filename app.py",
    "\tline one",
    "\tline two",
    "^bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb 1 3 1",
    "author Bob",
    "author-time 2000",
    "previous cccccccccccccccccccccccccccccccccccccccc app.py",
    "filename moved.py",
    "\tline three",
    "cccccccccccccccccccccccccccccccccccccccc 2 4 1",
    "author Carol",
    "author-time 3000",
    "filename app.py",
    "\tline four",
    "",
  ].join("\n");

  it("never leaks boundary author-time into the previous block", () => {
    const perLine = parseBlamePorcelain(PORCELAIN);
    expect(perLine.get(1)).toEqual({ authorTime: 1000, commit: "a".repeat(40) });
    expect(perLine.get(2)).toEqual({ authorTime: 1000, commit: "a".repeat(40) });
    // Boundary line itself is unattributable (records nothing).
    expect(perLine.has(3)).toBe(false);
    expect(perLine.get(4)).toEqual({ authorTime: 3000, commit: "c".repeat(40) });
  });

  it("parses headers with trailing tab filenames", () => {
    const perLine = parseBlamePorcelain(
      "dddddddddddddddddddddddddddddddddddddddd 1 7 1\tapp.py\nauthor-time 4000\n",
    );
    expect(perLine.get(7)).toEqual({ authorTime: 4000, commit: "d".repeat(40) });
  });
});

describe("blameFindings", () => {
  function stubBlame(outputs: Map<string, string>, failFiles: Set<string> = new Set()) {
    const calls: string[][] = [];
    const run: RunCommand = async (command) => {
      calls.push(command);
      const path = command[command.length - 1];
      if (failFiles.has(path))
        return { stdout: "", stderr: "no such path", exitCode: 128, timedOut: false };
      return { stdout: outputs.get(path) ?? "", stderr: "", exitCode: 0, timedOut: false };
    };
    return { calls, run };
  }

  const porcelain = (time: number, commit: string): string =>
    [
      `${commit} 1 5 1\tapp.py`,
      "author Test",
      `author-time ${time}`,
      "filename app.py",
      "\tcode",
      "",
    ].join("\n");

  it("attributes per file; one bad file does not veto the rest", async () => {
    const { run } = stubBlame(
      new Map([["app.py", porcelain(2000, "a".repeat(40))]]),
      new Set(["gone.py"]),
    );
    const { blame, raced } = await blameFindings(
      run,
      "/repo",
      [findingAt("app.py", 5), findingAt("gone.py", 1)],
      30,
    );
    expect(blame.get("app.py:5")).toEqual({ authorTime: 2000, commit: "a".repeat(40) });
    // Unblamable file resolves its own findings to session, run continues.
    expect(blame.get("gone.py:1")).toEqual({ authorTime: -1, commit: "" });
    expect(raced.size).toBe(0);
  });

  it("contains escaping paths (fail-closed per finding)", async () => {
    const { run, calls } = stubBlame(new Map());
    const { blame } = await blameFindings(run, "/repo", [findingAt("../evil.py", 1)], 30);
    expect(calls).toHaveLength(0);
    expect(blame.get("../evil.py:1")).toEqual({ authorTime: -1, commit: "" });
  });
});

describe("formatForeignFinding", () => {
  it("names rule, file, line, and blaming commit", () => {
    expect(
      formatForeignFinding(findingAt("app.py", 5), { authorTime: 500, commit: "def456" }),
    ).toBe("- no-eval at app.py:5 — m [blaming commit def456 (author-time 500)]");
  });

  it("appends the end line for multi-line spans", () => {
    expect(
      formatForeignFinding(findingAt("app.py", 5, 9), { authorTime: 500, commit: "def456" }),
    ).toBe("- no-eval at app.py:5-9 — m [blaming commit def456 (author-time 500)]");
  });

  it("renders a same-line column range", () => {
    expect(
      formatForeignFinding(
        { ...findingAt("app.py", 5), startColumn: 12, endColumn: 19 },
        { authorTime: 500, commit: "def456" },
      ),
    ).toBe("- no-eval at app.py:5:12-19 — m [blaming commit def456 (author-time 500)]");
  });

  it("renders a multi-line column span", () => {
    expect(
      formatForeignFinding(
        { ...findingAt("app.py", 5, 9), startColumn: 12, endColumn: 4 },
        { authorTime: 500, commit: "def456" },
      ),
    ).toBe("- no-eval at app.py:5:12-9:4 — m [blaming commit def456 (author-time 500)]");
  });

  it("renders a bare start column without an end column", () => {
    expect(
      formatForeignFinding(
        { ...findingAt("app.py", 5), startColumn: 12 },
        { authorTime: 500, commit: "def456" },
      ),
    ).toBe("- no-eval at app.py:5:12 — m [blaming commit def456 (author-time 500)]");
  });

  it("collapses a same-line point column to a bare start column", () => {
    expect(
      formatForeignFinding(
        { ...findingAt("app.py", 5), startColumn: 12, endColumn: 12 },
        { authorTime: 500, commit: "def456" },
      ),
    ).toBe("- no-eval at app.py:5:12 — m [blaming commit def456 (author-time 500)]");
  });

  it("appends the producer snippet after the message", () => {
    expect(
      formatForeignFinding(
        { ...findingAt("app.py", 5), snippet: "return eval(x)" },
        { authorTime: 500, commit: "def456" },
      ),
    ).toBe(
      '- no-eval at app.py:5 — m — "return eval(x)" [blaming commit def456 (author-time 500)]',
    );
  });

  it("omits an empty snippet", () => {
    expect(
      formatForeignFinding(
        { ...findingAt("app.py", 5), snippet: "" },
        { authorTime: 500, commit: "def456" },
      ),
    ).toBe("- no-eval at app.py:5 — m [blaming commit def456 (author-time 500)]");
  });

  it("appends the rule URL after the snippet", () => {
    expect(
      formatForeignFinding(
        {
          ...findingAt("app.py", 5),
          snippet: "return eval(x)",
          ruleUrl: "https://owasp.org/www-community/attacks/Code_Injection",
        },
        { authorTime: 500, commit: "def456" },
      ),
    ).toBe(
      '- no-eval at app.py:5 — m — "return eval(x)" — https://owasp.org/www-community/attacks/Code_Injection [blaming commit def456 (author-time 500)]',
    );
  });

  it("renders the rule URL without a snippet", () => {
    expect(
      formatForeignFinding(
        { ...findingAt("app.py", 5), ruleUrl: "https://semgrep.dev/r/no-eval" },
        { authorTime: 500, commit: "def456" },
      ),
    ).toBe(
      "- no-eval at app.py:5 — m — https://semgrep.dev/r/no-eval [blaming commit def456 (author-time 500)]",
    );
  });

  it("omits an empty rule URL", () => {
    expect(
      formatForeignFinding(
        { ...findingAt("app.py", 5), ruleUrl: "" },
        { authorTime: 500, commit: "def456" },
      ),
    ).toBe("- no-eval at app.py:5 — m [blaming commit def456 (author-time 500)]");
  });
});

describe("normalizeColumns", () => {
  it("is absent when the producer supplies no columns", () => {
    expect(normalizeColumns(undefined, undefined, 5, 5)).toEqual({});
  });

  it("passes a complete pair through", () => {
    expect(normalizeColumns(12, 19, 5, 5)).toEqual({ startColumn: 12, endColumn: 19 });
  });

  it("fails closed on a half column span", () => {
    expect(() => normalizeColumns(12, undefined, 5, 5)).toThrowError("malformed column span");
    expect(() => normalizeColumns(undefined, 19, 5, 5)).toThrowError("malformed column span");
  });

  it("fails closed on non-numeric columns", () => {
    expect(() => normalizeColumns(12, "19", 5, 5)).toThrowError("malformed column span");
    expect(() => normalizeColumns("12", 19, 5, 5)).toThrowError("malformed column span");
  });

  it("fails closed on non-positive and non-integer columns", () => {
    expect(() => normalizeColumns(0, 19, 5, 5)).toThrowError("Invalid finding column 0");
    expect(() => normalizeColumns(12.5, 19, 5, 5)).toThrowError("Invalid finding column 12.5");
  });

  it("fails closed on an inverted same-line column range", () => {
    expect(() => normalizeColumns(19, 12, 5, 5)).toThrowError("Invalid finding columns 19-12");
  });

  it("allows unordered end columns on multi-line spans", () => {
    expect(normalizeColumns(12, 4, 5, 9)).toEqual({ startColumn: 12, endColumn: 4 });
  });
});

describe("session-activity startedAt", () => {
  it("sets on creation and never moves", () => {
    const activities: SessionActivityMap = new Map();
    markSessionCreated(activities, "s1");
    const first = startedAtForSession(activities, "s1");
    expect(typeof first).toBe("number");
    markSessionCreated(activities, "s1");
    expect(startedAtForSession(activities, "s1")).toBe(first);
  });

  it("is undefined when the session was never observed", () => {
    expect(startedAtForSession(new Map(), "nope")).toBeUndefined();
  });
});

describe("harness attribution (plan 41)", () => {
  const CHECK = "check-scanner";
  const PRODUCER = "produce-findings";
  const SESSION_START_MS = 1_000_000; // blame compares floor(ms/1000) = 1000s
  const OLD_TIME = 500; // blames before session start → foreign
  const NEW_TIME = 2000; // blames at/after session start → session
  const OLD_COMMIT = "f".repeat(40);
  const NEW_COMMIT = "a".repeat(40);

  let dir = "";
  afterEach(async () => {
    if (dir !== "") await rm(dir, { recursive: true, force: true });
    dir = "";
  });

  function sarifFinding(path: string, line: number, rule = "no-eval") {
    return {
      ruleId: rule,
      message: { text: `${rule} here` },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: path },
            region: { startLine: line, endLine: line },
          },
        },
      ],
    };
  }

  function sarifDoc(results: ReturnType<typeof sarifFinding>[]) {
    return JSON.stringify({ version: "2.1.0", runs: [{ results }] });
  }

  function porcelain(lines: { line: number; time: number; commit: string }[]): string {
    return `${lines
      .map(({ line, time, commit }) =>
        [
          `${commit} 1 ${line} 1`,
          "author Test",
          `author-time ${time}`,
          "filename f",
          "\tcode",
          "",
        ].join("\n"),
      )
      .join("\n")}\n`;
  }

  interface LogEntry {
    level: LogLevel;
    message: string;
    extra?: Record<string, unknown>;
  }

  async function build(
    opts: {
      files?: string[];
      sarif?: string;
      blame?: Map<string, string>;
      producer?: { stdout?: string; exitCode?: number; timedOut?: boolean };
      sessionStart?: number | undefined;
      profile?: "standard" | "advisory";
      gitStatus?: string;
      notARepo?: boolean;
    } = {},
  ) {
    const files = opts.files ?? ["app.py"];
    dir = await mkdtemp(join(tmpdir(), "odf-attribution-"));
    for (const file of files) {
      await mkdir(join(dir, dirname(file)), { recursive: true });
      await writeFile(join(dir, file), "x = 1\n");
    }
    const calls: string[][] = [];
    const run: RunCommand = async (command) => {
      calls.push(command);
      if (command[0] === "git" && command[1] === "blame") {
        const path = command[command.length - 1];
        const output = opts.blame?.get(path);
        if (output === undefined) {
          return { stdout: "", stderr: "no such path", exitCode: 128, timedOut: false };
        }
        return { stdout: output, stderr: "", exitCode: 0, timedOut: false };
      }
      if (command[0] === "git" && command[1] === "rev-parse") {
        return opts.notARepo === true
          ? { stdout: "", stderr: "not a git repository", exitCode: 128, timedOut: false }
          : { stdout: "true\n", stderr: "", exitCode: 0, timedOut: false };
      }
      if (command[0] === "git" && command[1] === "status") {
        return { stdout: opts.gitStatus ?? "", stderr: "", exitCode: 0, timedOut: false };
      }
      if (command[0] === "git") return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
      const joined = command.join(" ");
      if (joined === CHECK)
        return { stdout: "check failed", stderr: "", exitCode: 1, timedOut: false };
      if (joined === PRODUCER) {
        return {
          stdout: opts.producer?.stdout ?? opts.sarif ?? "",
          stderr: "",
          exitCode: opts.producer?.exitCode ?? 0,
          timedOut: opts.producer?.timedOut ?? false,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    };
    const entries: LogEntry[] = [];
    const log: LogFn = async (level, message, extra) => {
      entries.push({ level, message, extra });
    };
    const tracker = createChangedFileTracker();
    for (const file of files) tracker.add(file);
    const profile = opts.profile ?? "standard";
    const config = resolveConfig({
      profile,
      gate: {
        require_review: false,
        block_on_failure: profile !== "advisory",
        timeout: 30,
        attribution: { findings: true, check: CHECK, producer: PRODUCER, format: "test-sarif" },
      },
    });
    const memo = createFailureMemo();
    const passCache = createPassCache();
    return {
      dir,
      calls,
      entries,
      tracker,
      memo,
      passCache,
      deps: {
        run,
        config,
        directory: dir,
        sessionID: "s1",
        tracker,
        blockCounts: createBlockStore(undefined),
        stuckSnapshots: createStuckSnapshotStore(undefined),
        log,
        failureMemo: memo,
        passCache,
        noticeKeys: new Map<string, string>(),
        sessionStartedAt: () => opts.sessionStart,
      },
    };
  }

  it("all foreign → pass with note, state parity, dedupe silences the second warn", async () => {
    const blame = new Map([
      ["app.py", porcelain([{ line: 5, time: OLD_TIME, commit: OLD_COMMIT }])],
    ]);
    const built = await build({
      sarif: sarifDoc([sarifFinding("app.py", 5)]),
      blame,
      sessionStart: SESSION_START_MS,
    });
    const first = await evaluateCompletion(built.deps);
    expect(first.decision).toBe("pass");
    if (first.decision === "pass") {
      expect(first.note).toContain("no-eval at app.py:5");
      expect(first.note).toContain(OLD_COMMIT);
    }
    // State parity: tree still red but bookkeeping cleared, cache invalidated.
    expect(built.tracker.getChangedFiles()).toEqual([]);
    expect(await built.deps.blockCounts.get("s1")).toBe(0);
    expect(built.memo.fingerprint).toBeNull();
    expect(built.passCache).toEqual({ key: null, summary: null });
    const counters = built.entries.filter((e) => e.message === "gate-counters");
    expect(counters).toHaveLength(1);
    expect(counters[0].extra).toMatchObject({ attributed: true });
    const warns = () =>
      built.entries.filter((e) => e.level === "warn" && e.extra?.outcome === "foreign-findings");
    expect(warns()).toHaveLength(1);
    // Second identical idle re-verifies live (no pass cache) but stays silent.
    built.tracker.add("app.py");
    const second = await evaluateCompletion(built.deps);
    expect(second.decision).toBe("pass");
    expect(warns()).toHaveLength(1);
  });

  it("mixed findings → block naming session findings, foreign as context", async () => {
    const blame = new Map([
      [
        "mix.py",
        porcelain([
          { line: 2, time: OLD_TIME, commit: OLD_COMMIT },
          { line: 9, time: NEW_TIME, commit: NEW_COMMIT },
        ]),
      ],
    ]);
    const sarif = sarifDoc([sarifFinding("mix.py", 2), sarifFinding("mix.py", 9)]);
    const built = await build({ files: ["mix.py"], sarif, blame, sessionStart: SESSION_START_MS });
    const verdict = await evaluateCompletion(built.deps);
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision === "blocked") {
      expect(verdict.summary).toContain("Session-attributed findings (blocking)");
      expect(verdict.summary).toContain("mix.py:9");
      expect(verdict.summary).toContain("Foreign findings (shown for context, not blocking)");
      expect(verdict.summary).toContain("mix.py:2");
    }
  });

  it("unblamable file → blocked (fail-closed)", async () => {
    const built = await build({
      sarif: sarifDoc([sarifFinding("gone.py", 1)]),
      blame: new Map(),
      sessionStart: SESSION_START_MS,
    });
    expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
  });

  it("untracked session finding → names the file and points at remedies", async () => {
    const built = await build({
      files: ["new.py"],
      sarif: sarifDoc([sarifFinding("new.py", 1)]),
      blame: new Map(),
      gitStatus: "?? new.py\n",
      sessionStart: SESSION_START_MS,
    });
    const verdict = await evaluateCompletion(built.deps);
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision === "blocked") {
      expect(verdict.summary).toContain("Uncommitted files with blocking findings");
      expect(verdict.summary).toContain("- new.py");
      expect(verdict.summary).toContain("df-ignore");
    }
  });

  it("tracked blamed session finding → no diagnosis sections, no repo probe", async () => {
    const blame = new Map([
      ["mix.py", porcelain([{ line: 9, time: NEW_TIME, commit: NEW_COMMIT }])],
    ]);
    const built = await build({
      files: ["mix.py"],
      sarif: sarifDoc([sarifFinding("mix.py", 9)]),
      blame,
      sessionStart: SESSION_START_MS,
    });
    const verdict = await evaluateCompletion(built.deps);
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision === "blocked") {
      expect(verdict.summary).not.toContain("Uncommitted files");
      expect(verdict.summary).not.toContain("changed while the gate ran");
      expect(verdict.summary).not.toContain("not a git work tree");
    }
    expect(built.calls.some((c) => c[1] === "rev-parse")).toBe(false);
  });

  it("non-git work tree → explicit sentence instead of blame-unavailable pile", async () => {
    const built = await build({
      sarif: sarifDoc([sarifFinding("app.py", 5)]),
      blame: new Map(),
      notARepo: true,
      sessionStart: SESSION_START_MS,
    });
    const verdict = await evaluateCompletion(built.deps);
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision === "blocked") {
      expect(verdict.summary).toContain("not a git work tree");
      expect(verdict.summary).toContain("blocking on the check's original merits");
    }
  });

  it("unblamable files in a repo → no non-git sentence, no untracked section", async () => {
    const built = await build({
      sarif: sarifDoc([sarifFinding("gone.py", 1)]),
      blame: new Map(),
      sessionStart: SESSION_START_MS,
    });
    const verdict = await evaluateCompletion(built.deps);
    expect(verdict.decision).toBe("blocked");
    if (verdict.decision === "blocked") {
      expect(verdict.summary).not.toContain("not a git work tree");
      expect(verdict.summary).not.toContain("Uncommitted files");
    }
  });

  it("empty producer output → blocked (fail-closed)", async () => {
    const built = await build({ sarif: "", blame: new Map(), sessionStart: SESSION_START_MS });
    expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
  });

  it("valid-but-empty producer output → blocked (fail-closed)", async () => {
    const built = await build({
      sarif: sarifDoc([]),
      blame: new Map(),
      sessionStart: SESSION_START_MS,
    });
    expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
  });

  it("producer exit 1 with valid SARIF still attributes", async () => {
    const blame = new Map([
      ["app.py", porcelain([{ line: 5, time: OLD_TIME, commit: OLD_COMMIT }])],
    ]);
    const built = await build({
      sarif: sarifDoc([sarifFinding("app.py", 5)]),
      blame,
      sessionStart: SESSION_START_MS,
      producer: { exitCode: 1 },
    });
    expect((await evaluateCompletion(built.deps)).decision).toBe("pass");
  });

  it("producer timeout → blocked (partial output must not clear)", async () => {
    const blame = new Map([
      ["app.py", porcelain([{ line: 5, time: OLD_TIME, commit: OLD_COMMIT }])],
    ]);
    const built = await build({
      sarif: sarifDoc([sarifFinding("app.py", 5)]),
      blame,
      sessionStart: SESSION_START_MS,
      producer: { timedOut: true },
    });
    expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
  });

  it("advisory → pass, producer never invoked", async () => {
    const built = await build({
      profile: "advisory",
      sarif: sarifDoc([sarifFinding("app.py", 5)]),
      blame: new Map([["app.py", porcelain([{ line: 5, time: OLD_TIME, commit: OLD_COMMIT }])]]),
      sessionStart: SESSION_START_MS,
    });
    expect((await evaluateCompletion(built.deps)).decision).toBe("pass");
    expect(built.calls.some((c) => c.join(" ") === PRODUCER)).toBe(false);
  });

  it("missing session start → blocked (fail-closed)", async () => {
    const blame = new Map([
      ["app.py", porcelain([{ line: 5, time: OLD_TIME, commit: OLD_COMMIT }])],
    ]);
    const built = await build({
      sarif: sarifDoc([sarifFinding("app.py", 5)]),
      blame,
      sessionStart: undefined,
    });
    expect((await evaluateCompletion(built.deps)).decision).toBe("blocked");
  });
});
