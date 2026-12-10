// Gate overhead benchmark suite (plan 37).
//
// Runs pinned synthetic scenarios against the built dist/ core with stub
// hosts and in-memory stores. Compares verdict sequences exactly and
// evaluation/spawn counts against bench/baseline.json thresholds.
// Wall time is recorded and alerts (never fails) at 3x the baseline.
//
// Usage: npm run bench [-- --rebase] [--no-build]
//   --rebase    run each scenario 5x, write bench/baseline.json, exit 0.
//   --no-build  skip the inner `npm run build` (CI already built dist/).

import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = join(root, "bench", "baseline.json");

const args = new Set(process.argv.slice(2));
const REBASE = args.has("--rebase");
const NO_BUILD = args.has("--no-build");

if (!NO_BUILD) {
  const built = spawnSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
  if (built.status !== 0) {
    console.error("bench: build failed, refusing to measure a stale dist/");
    process.exit(2);
  }
}

const { evaluateCompletion, inspectCompletion, REVIEW_ARTIFACT_REL, createFailureMemo } =
  await import("../dist/core/harness.js");
const { createChangedFileTracker } = await import("../dist/core/gate.js");
const { createBlockStore, createStuckSnapshotStore } = await import("../dist/core/block-store.js");
const { resolveConfig } = await import("../dist/core/config.js");

const ARTIFACT_BODY =
  "Scope: bench tree with fixed files. Findings: none — deterministic stub run. " +
  "Verification: verdict sequence pinned in bench/baseline.json; honor the witness mapping in bench/README.md. " +
  "Resolution: benchmark only, no product behavior.";

// ---------------------------------------------------------------------------
// Stubs (local builders; mirrors tests/harness.test.ts, no shared refactor).
// ---------------------------------------------------------------------------

function stubRun(resultFor = () => ({})) {
  const calls = [];
  const run = async (command, _options) => {
    calls.push(command);
    return { stdout: "", stderr: "", exitCode: 0, timedOut: false, ...resultFor(command) };
  };
  return { calls, run };
}

// Configured gate commands only — git discovery is counted separately.
const gateRuns = (calls) => calls.filter((c) => c[0] !== "git").length;

const silentLog = async () => {};

function baseConfig(overrides = {}) {
  return resolveConfig({
    profile: "standard",
    commands: { typecheck: "false", test: "true" },
    gate: { require_review: false, max_blocks: 10 },
    ...overrides,
  });
}

function greenConfig() {
  return resolveConfig({
    profile: "standard",
    commands: { typecheck: "true", test: "true" },
    gate: { require_review: false, max_blocks: 10 },
  });
}

async function freshDir(files) {
  const dir = await mkdtemp(join(tmpdir(), "df-bench-"));
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), content);
  }
  await mkdir(dirname(join(dir, REVIEW_ARTIFACT_REL)), { recursive: true });
  await writeFile(join(dir, REVIEW_ARTIFACT_REL), ARTIFACT_BODY);
  return dir;
}

// One shared stub run, tracker, and stores per scenario; the run's result
// map is mutable so phases (red/green/red) share one spawn log.
function policyHarness({ gitStdout, results, config, trackerFiles, log = silentLog }) {
  const stub = stubRun((cmd) => {
    if (cmd[0] === "git") return { stdout: gitStdout, stderr: "", exitCode: 0 };
    if (cmd[0] === "false") return { exitCode: results.get("false") ?? 1 };
    return {};
  });
  const tracker = createChangedFileTracker();
  for (const f of trackerFiles) tracker.add(f);
  const deps = {
    run: stub.run,
    config,
    directory: undefined,
    sessionID: "bench",
    tracker,
    blockCounts: createBlockStore(undefined),
    stuckSnapshots: createStuckSnapshotStore(undefined),
    log,
  };
  return { calls: stub.calls, deps, results };
}

// ---------------------------------------------------------------------------
// Scenarios. Each returns { verdicts, evals, spawns }. Witnesses named per
// scenario live in tests/harness.test.ts; if a sequence below disagrees
// with its witness, the witness wins and this file is wrong.
// ---------------------------------------------------------------------------

async function withDir(files, fn) {
  const dir = await freshDir(files);
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const scenarios = {
  // Witness: `passes when the gate is green and the review artifact exists`.
  // One live evaluation, commands run once.
  S1: () =>
    withDir({ "src/a.ts": "export const a = 1;\n" }, async (dir) => {
      const h = policyHarness({
        gitStdout: " M src/a.ts\n",
        results: new Map(),
        config: greenConfig(),
        trackerFiles: ["src/a.ts"],
      });
      h.deps.directory = dir;
      const verdict = await evaluateCompletion(h.deps);
      return { verdicts: [verdict.decision], evals: 1, spawns: gateRuns(h.calls) };
    }),

  // Witness: the `standDown()` helper's first assertion (blocked on first
  // red sight). One live evaluation.
  S2: () =>
    withDir({ "src/a.ts": "export const a = 1;\n" }, async (dir) => {
      const h = policyHarness({
        gitStdout: " M src/a.ts\n",
        results: new Map([["false", 1]]),
        config: baseConfig(),
        trackerFiles: ["src/a.ts"],
      });
      h.deps.directory = dir;
      const verdict = await evaluateCompletion(h.deps);
      return { verdicts: [verdict.decision], evals: 1, spawns: gateRuns(h.calls) };
    }),

  // Witness: `a pass clears the snapshot (no phantom stand-down later)`.
  // Blocked, blocked, green tree (pass clears the streak), red again on
  // a fresh streak. No memo wired.
  S3: () =>
    withDir({ "src/a.ts": "export const a = 1;\n" }, async (dir) => {
      const results = new Map([["false", 1]]);
      const h = policyHarness({
        gitStdout: " M src/a.ts\n",
        results,
        config: baseConfig(),
        trackerFiles: ["src/a.ts"],
      });
      h.deps.directory = dir;
      const verdicts = [];
      verdicts.push((await evaluateCompletion(h.deps)).decision);
      verdicts.push((await evaluateCompletion(h.deps)).decision);
      results.set("false", 0);
      h.deps.config = greenConfig();
      verdicts.push((await evaluateCompletion(h.deps)).decision);
      results.set("false", 1);
      h.deps.config = baseConfig();
      const last = await evaluateCompletion(h.deps);
      verdicts.push(last.decision);
      if (last.decision !== "blocked" || last.blockCount !== 1) {
        throw new Error(
          `S3: expected fresh-streak blocked/1, got ${last.decision}/${last.blockCount}`,
        );
      }
      return { verdicts, evals: 4, spawns: gateRuns(h.calls) };
    }),

  // Witnesses: `stays silent on the identical tree after standdown` +
  // `forces a full re-run after two suppressions`. No memo wired.
  S4: () =>
    withDir({ "src/a.ts": "export const a = 1;\n" }, async (dir) => {
      const h = policyHarness({
        gitStdout: " M src/a.ts\n",
        results: new Map([["false", 1]]),
        config: baseConfig(),
        trackerFiles: ["src/a.ts"],
      });
      h.deps.directory = dir;
      const verdicts = [];
      for (let i = 0; i < 6; i++) verdicts.push((await evaluateCompletion(h.deps)).decision);
      return { verdicts, evals: 6, spawns: gateRuns(h.calls) };
    }),

  // Witness: `forces a full re-run after two replays, recovering from
  // flakes` (inspection layer — the replay budget is only observable
  // here; at policy layer the third identical failure stands down).
  // Record-on-first-failure: eval 1 records live, evals 2-3 replay,
  // eval 4 re-runs live (budget trips) and clears on green.
  S5: () =>
    withDir({ "src/a.ts": "export const a = 1;\n" }, async (dir) => {
      const results = new Map([["false", 1]]);
      const stub = stubRun((cmd) => {
        if (cmd[0] === "git") return { stdout: " M src/a.ts\n", stderr: "", exitCode: 0 };
        if (cmd[0] === "false") return { exitCode: results.get("false") ?? 1 };
        return {};
      });
      const failureMemo = createFailureMemo();
      const ideps = {
        run: stub.run,
        config: baseConfig(),
        directory: dir,
        trackerFiles: ["src/a.ts"],
        failureMemo,
      };
      const oks = [];
      oks.push((await inspectCompletion(ideps)).ok);
      oks.push((await inspectCompletion(ideps)).ok);
      results.set("false", 0);
      oks.push((await inspectCompletion(ideps)).ok);
      oks.push((await inspectCompletion(ideps)).ok);
      oks.push((await inspectCompletion(ideps)).ok);
      return {
        verdicts: oks.map((ok) => (ok ? "pass" : "fail")),
        evals: 5,
        spawns: gateRuns(stub.calls),
      };
    }),

  // Witness: `stays silent on an identical tracker-only tree after
  // standdown`. Git is silent (gitignored dirt); tracker alone sees it.
  S6: () =>
    withDir({ "scratch/notes.md": "session scratch\n" }, async (dir) => {
      const h = policyHarness({
        gitStdout: "",
        results: new Map([["false", 1]]),
        config: baseConfig(),
        trackerFiles: ["scratch/notes.md"],
      });
      h.deps.directory = dir;
      const verdicts = [];
      for (let i = 0; i < 4; i++) verdicts.push((await evaluateCompletion(h.deps)).decision);
      const snapshot = await h.deps.stuckSnapshots.get("bench");
      if (snapshot?.stoodDownKey === undefined) throw new Error("S6: standdown memory missing");
      return { verdicts, evals: 4, spawns: gateRuns(h.calls) };
    }),

  // Witnesses: `re-evaluates after an edit` (new file) +
  // `re-evaluates after the ignored file changes` (same-file ignored edit).
  S7: () =>
    withDir(
      { "src/a.ts": "export const a = 1;\n", "scratch/notes.md": "session scratch\n" },
      async (dir) => {
        const verdicts = [];
        let spawns = 0;
        // Part 1: new file wakes the gate (blocked).
        {
          const h = policyHarness({
            gitStdout: " M src/a.ts\n",
            results: new Map([["false", 1]]),
            config: baseConfig(),
            trackerFiles: ["src/a.ts"],
          });
          h.deps.directory = dir;
          for (let i = 0; i < 3; i++) verdicts.push((await evaluateCompletion(h.deps)).decision);
          h.deps.tracker.add("src/b.ts");
          await writeFile(join(dir, "src/b.ts"), "export const b = 2;\n");
          verdicts.push((await evaluateCompletion(h.deps)).decision);
          spawns += gateRuns(h.calls);
        }
        // Part 2: same-file ignored edit re-evaluates, then stands down.
        {
          const h = policyHarness({
            gitStdout: "",
            results: new Map([["false", 1]]),
            config: baseConfig(),
            trackerFiles: ["scratch/notes.md"],
          });
          h.deps.directory = dir;
          for (let i = 0; i < 3; i++) verdicts.push((await evaluateCompletion(h.deps)).decision);
          await writeFile(join(dir, "scratch/notes.md"), "changed\n");
          h.deps.tracker.add("scratch/notes.md");
          verdicts.push((await evaluateCompletion(h.deps)).decision);
          spawns += gateRuns(h.calls);
        }
        return { verdicts, evals: 8, spawns };
      },
    ),

  // Witness: `passes with a naming note on a baselined pair, running live`
  // (plan 38). Lint-red tree with a matching baseline entry.
  S8: () =>
    withDir({ "src/a.ts": "export const a = 1;\n" }, async (dir) => {
      const entries = [];
      const h = policyHarness({
        gitStdout: " M src/a.ts\n",
        results: new Map(),
        config: resolveConfig({
          profile: "standard",
          commands: { test: "true", lint: "false" },
          gate: {
            run_typecheck: false,
            require_review: false,
            max_blocks: 10,
            lint_changed: true,
            baseline: { file: ".dev-framework/baseline.json", checks: ["lint"] },
          },
        }),
        trackerFiles: ["src/a.ts"],
        log: async (_level, message, extra) => {
          entries.push({ message, extra });
        },
      });
      h.deps.directory = dir;
      await mkdir(join(dir, ".dev-framework"), { recursive: true });
      await writeFile(
        join(dir, ".dev-framework/baseline.json"),
        JSON.stringify({
          version: 1,
          entries: [
            {
              signature: "gate:lint:src/a.ts",
              files: ["src/a.ts"],
              acceptedAt: "2026-12-10",
              by: "bench",
              reason: "S8 fixture",
            },
          ],
        }),
      );
      const verdict = await evaluateCompletion(h.deps);
      const marked = entries.filter(
        (e) => e.message === "gate-counters" && e.extra?.baselined === true,
      );
      if (marked.length !== 1)
        throw new Error(`S8: expected 1 baselined counter, got ${marked.length}`);
      if (!verdict.note?.includes("0 new failures")) {
        throw new Error("S8: acceptance note missing");
      }
      return { verdicts: [verdict.decision], evals: 1, spawns: gateRuns(h.calls) };
    }),

  // Witness: `blocks with a prune notice on a stale entry in notify mode`
  // (plan 38). Lint-red tree, stale `gate:test` entry (test runs green),
  // current pair unbaselined — defaults notify/manual, no pruning.
  S9: () =>
    withDir({ "src/a.ts": "export const a = 1;\n" }, async (dir) => {
      const h = policyHarness({
        gitStdout: " M src/a.ts\n",
        results: new Map(),
        config: resolveConfig({
          profile: "standard",
          commands: { test: "true", lint: "false" },
          gate: {
            run_typecheck: false,
            require_review: false,
            max_blocks: 10,
            lint_changed: true,
            baseline: { file: ".dev-framework/baseline.json", checks: ["lint"] },
          },
        }),
        trackerFiles: ["src/a.ts"],
      });
      h.deps.directory = dir;
      await mkdir(join(dir, ".dev-framework"), { recursive: true });
      await writeFile(
        join(dir, ".dev-framework/baseline.json"),
        JSON.stringify({
          version: 1,
          entries: [
            {
              signature: "gate:test",
              files: ["src/a.ts"],
              acceptedAt: "2026-12-10",
              by: "bench",
              reason: "S9 stale fixture",
            },
          ],
        }),
      );
      const verdict = await evaluateCompletion(h.deps);
      if (!verdict.summary?.includes("no longer fails")) {
        throw new Error("S9: stale notice missing from block summary");
      }
      return { verdicts: [verdict.decision], evals: 1, spawns: gateRuns(h.calls) };
    }),
};

// Static fixture descriptors, recorded verbatim into baseline.json so a
// sequence can be traced to the exact harness that produced it.
const FIXTURES = {
  S1: {
    layer: "policy",
    profile: "standard",
    commands: { typecheck: "true", test: "true" },
    requireReview: false,
    maxBlocks: 10,
    trackerFiles: ["src/a.ts"],
    gitMode: "reports-dirt",
    memo: false,
    mutations: "none",
  },
  S2: {
    layer: "policy",
    profile: "standard",
    commands: { typecheck: "false", test: "true" },
    requireReview: false,
    maxBlocks: 10,
    trackerFiles: ["src/a.ts"],
    gitMode: "reports-dirt",
    memo: false,
    mutations: "none",
  },
  S3: {
    layer: "policy",
    profile: "standard",
    commands: { typecheck: "false→true→false", test: "true" },
    requireReview: false,
    maxBlocks: 10,
    trackerFiles: ["src/a.ts"],
    gitMode: "reports-dirt",
    memo: false,
    mutations: "results-map flip per phase, same stores",
  },
  S4: {
    layer: "policy",
    profile: "standard",
    commands: { typecheck: "false", test: "true" },
    requireReview: false,
    maxBlocks: 10,
    trackerFiles: ["src/a.ts"],
    gitMode: "reports-dirt",
    memo: false,
    mutations: "none — six identical evals",
  },
  S5: {
    layer: "inspection",
    profile: "standard",
    commands: { typecheck: "false→true", test: "true" },
    requireReview: false,
    maxBlocks: 10,
    trackerFiles: ["src/a.ts"],
    gitMode: "reports-dirt",
    memo: true,
    mutations: "results-map flip after eval 2",
  },
  S6: {
    layer: "policy",
    profile: "standard",
    commands: { typecheck: "false", test: "true" },
    requireReview: false,
    maxBlocks: 10,
    trackerFiles: ["scratch/notes.md"],
    gitMode: "silent",
    memo: false,
    mutations: "none — four identical evals",
  },
  S7: {
    layer: "policy",
    profile: "standard",
    commands: { typecheck: "false", test: "true" },
    requireReview: false,
    maxBlocks: 10,
    trackerFiles: ["src/a.ts", "+src/b.ts", "scratch/notes.md"],
    gitMode: "reports-dirt then silent",
    memo: false,
    mutations: "tracker.add per part, file rewrite in part 2",
  },
  S8: {
    layer: "policy",
    profile: "standard",
    commands: { test: "true", lint: "false" },
    requireReview: false,
    maxBlocks: 10,
    lintChanged: true,
    baseline: { file: ".dev-framework/baseline.json", checks: ["lint"] },
    stale: "notify",
    prune: "manual",
    trackerFiles: ["src/a.ts"],
    gitMode: "reports-dirt",
    memo: false,
    mutations: "none — one baselined eval",
  },
  S9: {
    layer: "policy",
    profile: "standard",
    commands: { test: "true", lint: "false" },
    requireReview: false,
    maxBlocks: 10,
    lintChanged: true,
    baseline: { file: ".dev-framework/baseline.json", checks: ["lint"] },
    stale: "notify",
    prune: "manual",
    trackerFiles: ["src/a.ts"],
    gitMode: "reports-dirt",
    memo: false,
    mutations: "none — stale gate:test entry, unbaselined lint pair",
  },
};
const EXPECTED_ORDER = ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9"];

// ---------------------------------------------------------------------------
// Runner: rebase (record) or compare (enforce).
// ---------------------------------------------------------------------------

function fail(message) {
  console.error(`bench: FAIL ${message}`);
  process.exitCode = 1;
}

async function runScenario(id) {
  const start = performance.now();
  const result = await scenarios[id]();
  return { ...result, wallMs: performance.now() - start };
}

async function main() {
  const { readFile, writeFile: writeBaseline } = await import("node:fs/promises");
  let baseline = null;
  if (!REBASE) {
    try {
      baseline = JSON.parse(await readFile(baselinePath, "utf8"));
    } catch {
      fail(`no bench/baseline.json — run \`npm run bench -- --rebase\` first`);
      return;
    }
  }

  if (REBASE) {
    const out = { version: 1, scenarios: {} };
    for (const id of EXPECTED_ORDER) {
      const runs = [];
      for (let i = 0; i < 5; i++) runs.push(await runScenario(id));
      const first = JSON.stringify(runs[0].verdicts);
      for (const r of runs) {
        if (JSON.stringify(r.verdicts) !== first) {
          fail(`${id}: nondeterministic verdicts across rebase runs — refusing to record`);
          return;
        }
      }
      const evals = Math.max(...runs.map((r) => r.evals));
      const spawns = Math.max(...runs.map((r) => r.spawns));
      const wallMs = runs.map((r) => r.wallMs).sort((a, b) => a - b)[2];
      out.scenarios[id] = {
        fixture: FIXTURES[id],
        verdicts: runs[0].verdicts,
        observed: { evals, spawns },
        threshold: { evals: evals + 1, spawns: spawns + 1 },
        wallMsMedian: Math.round(wallMs * 10) / 10,
      };
      console.log(
        `bench: ${id} recorded verdicts=${JSON.stringify(runs[0].verdicts)} evals=${evals} spawns=${spawns}`,
      );
    }
    await writeBaseline(baselinePath, `${JSON.stringify(out, null, 2)}\n`);
    console.log("bench: baseline written — review the diff like code.");
    return;
  }

  for (const id of EXPECTED_ORDER) {
    const expected = baseline.scenarios[id];
    if (!expected) {
      fail(`${id}: missing from baseline — rebase required`);
      continue;
    }
    const actual = await runScenario(id);
    if (JSON.stringify(actual.verdicts) !== JSON.stringify(expected.verdicts)) {
      fail(
        `${id}: verdict sequence changed\n  expected ${JSON.stringify(expected.verdicts)}\n  actual   ${JSON.stringify(actual.verdicts)}`,
      );
      continue;
    }
    if (actual.evals > expected.threshold.evals) {
      fail(`${id}: evals ${actual.evals} exceed threshold ${expected.threshold.evals}`);
      continue;
    }
    if (actual.spawns > expected.threshold.spawns) {
      fail(`${id}: spawns ${actual.spawns} exceed threshold ${expected.threshold.spawns}`);
      continue;
    }
    if (actual.wallMs > 3 * expected.wallMsMedian) {
      const msg = `${id}: wall ${actual.wallMs.toFixed(1)}ms exceeds 3x baseline median ${expected.wallMsMedian}ms (alert only)`;
      console.error(`::warning::bench ${msg}`);
      console.error(`bench: WARNING ${msg}`);
    }
    console.log(
      `bench: ${id} ok verdicts=${JSON.stringify(actual.verdicts)} evals=${actual.evals} spawns=${actual.spawns} wall=${actual.wallMs.toFixed(1)}ms`,
    );
  }
}

await main();
