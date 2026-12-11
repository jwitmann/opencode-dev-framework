// Production-telemetry sibling (plan 37). Local analysis only: reads a
// plugin log file, aggregates `gate-counters` lines, and reports
// blocks-per-session distribution, continuations, and top outliers.
//
// Usage: node bench/analyze-log.mjs <log-file>
// Output: JSON document to stdout (trending/diffing), human summary to
// stderr. Logs never enter CI or the repo.

import { readFile } from "node:fs/promises";

const [logPath] = process.argv.slice(2);
if (!logPath) {
  console.error("usage: node bench/analyze-log.mjs <log-file>");
  process.exit(2);
}

let lines;
try {
  lines = (await readFile(logPath, "utf8")).split("\n");
} catch (err) {
  console.error(`analyze-log: cannot read ${logPath}: ${err.message}`);
  process.exit(2);
}

const sessions = new Map();
let parsed = 0;
let skipped = 0;
for (const line of lines) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  let entry;
  try {
    entry = JSON.parse(trimmed);
  } catch {
    skipped += 1;
    continue;
  }
  if (entry?.message !== "gate-counters") continue;
  parsed += 1;
  const extra = entry.extra ?? {};
  const id = String(extra.sessionID ?? "unknown");
  const session = sessions.get(id) ?? {
    pass: 0,
    blocked: 0,
    standdown: 0,
    notice: 0,
    commands: 0,
    baselined: 0,
  };
  const outcome = String(extra.outcome ?? "unknown");
  if (outcome in session) session[outcome] += 1;
  if (extra.baselined === true) session.baselined += 1;
  session.commands += Number(extra.commandsExecuted ?? 0);
  sessions.set(id, session);
}

const perSession = Object.fromEntries(sessions);
const blockedCounts = [...sessions.values()].map((s) => s.blocked).sort((a, b) => a - b);
const total = (f) => [...sessions.values()].reduce((n, s) => n + f(s), 0);
const report = {
  sessions: sessions.size,
  countersLines: parsed,
  unparsedLines: skipped,
  totals: {
    pass: total((s) => s.pass),
    blocked: total((s) => s.blocked),
    standdown: total((s) => s.standdown),
    notice: total((s) => s.notice),
    commands: total((s) => s.commands),
    baselined: total((s) => s.baselined),
  },
  blocksPerSession: {
    p50: blockedCounts.length === 0 ? 0 : blockedCounts[Math.floor(blockedCounts.length / 2)],
    max: blockedCounts.length === 0 ? 0 : blockedCounts[blockedCounts.length - 1],
  },
  topOutliers: [...sessions.entries()]
    .sort(([, a], [, b]) => b.blocked - a.blocked)
    .slice(0, 5)
    .map(([id, s]) => ({ sessionID: id, ...s })),
  perSession,
};

console.log(JSON.stringify(report, null, 2));
const r = report.totals;
console.error(
  `analyze-log: ${report.sessions} sessions, ` +
    `${r.pass} pass / ${r.blocked} blocked / ${r.standdown} standdown / ${r.notice} notice, ` +
    `${r.commands} gate commands; blocks/session p50=${report.blocksPerSession.p50} max=${report.blocksPerSession.max}`,
);
