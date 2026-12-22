/**
 * OpenCode v2 host-log scan for plugin load/failure lines.
 *
 * The grammar is this host's: `msg="loading plugin" id=…` on a successful
 * load and `message="failed to load plugin" target=… … cause="…"` on a
 * failure. Other harnesses log differently, so the parser lives beside the
 * host that speaks it (the adapters/ownership rule) and normalizes into the
 * core `PluginLoadHistory` shape. Read-only, tail-bounded, and never throws
 * on a missing or unreadable log: absent evidence is not a verdict.
 */

import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  matchesPackageReference,
  type PluginLoadEvent,
  type PluginLoadHistory,
} from "../../core/dist-health.js";

const TIMESTAMP_FIELD = /^timestamp=(\S+)/;
// Quoted values may contain spaces (`id="/path with space"`); unquoted values
// stop at whitespace. Escaped quotes inside quoted fields stay intact.
const FIELD_VALUE = '(?:"(?:\\\\.|[^"\\\\])*"|\\S+)';
const LOAD_FIELD = new RegExp(`msg="loading plugin" id=(${FIELD_VALUE})`);
const FAIL_FIELD = new RegExp(`message="failed to load plugin" target=(${FIELD_VALUE})`);
/**
 * Non-greedy, but anchored past any `key="` that follows: a cause carries its
 * own quotes (`module '/…/installer.js'` is fine, `args="[…]"` is not), and
 * stopping at the first quote would truncate the diagnosis to nothing useful.
 */
const CAUSE_FIELD = /cause="(.*?)"(?:\s+[\w.]+=|$)/;

/** Read at most `maxBytes` from the end of a file (tail -c). */
async function readTail(file: string, maxBytes: number): Promise<string> {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    const start = Math.max(0, info.size - maxBytes);
    const buffer = Buffer.alloc(info.size - start);
    let filled = 0;
    // `read` may return fewer bytes than asked (short read); an unfilled
    // buffer would zero-pad and swallow the newest lines, which are the ones
    // the verdict depends on.
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        filled,
        buffer.length - filled,
        start + filled,
      );
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return buffer.subarray(0, filled).toString("utf8");
  } finally {
    await handle.close();
  }
}

/** Newest event wins regardless of the order log files are scanned in. */
function keepNewest(
  current: PluginLoadEvent | undefined,
  candidate: PluginLoadEvent,
): PluginLoadEvent {
  if (current === undefined) return candidate;
  return Date.parse(candidate.at) >= Date.parse(current.at) ? candidate : current;
}

async function packageNameOf(packageDir: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
    const name = (manifest as { name?: unknown }).name;
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Scan host logs for load/failure lines naming this package. Each log is
 * read from its tail only, so multi-megabyte dev logs stay cheap; a tail
 * that starts mid-line cannot misparse, because the timestamp field is
 * anchored at line start.
 *
 * The scanned list is order-independent: a log directory yields several
 * files, and taking the last assignment would report the *oldest* file's
 * evidence as current.
 */
export async function scanPluginLoadHistory(
  logFiles: readonly string[],
  packageDir: string,
  options: { maxBytesPerLog?: number } = {},
): Promise<PluginLoadHistory> {
  const maxBytes = options.maxBytesPerLog ?? 4 * 1024 * 1024;
  const packageName = await packageNameOf(packageDir);
  const history: PluginLoadHistory = { scanned: [], loads: 0, failures: 0, otherPlugins: 0 };
  for (const logFile of logFiles) {
    let text: string;
    try {
      text = await readTail(logFile, maxBytes);
    } catch {
      continue;
    }
    history.scanned.push(logFile);
    for (const line of text.split("\n")) {
      const timestamp = TIMESTAMP_FIELD.exec(line)?.[1];
      if (timestamp === undefined) continue;
      const load = LOAD_FIELD.exec(line);
      if (load !== null) {
        if (!matchesPackageReference(load[1], packageDir, packageName)) {
          history.otherPlugins += 1;
          continue;
        }
        history.loads += 1;
        history.lastLoad = keepNewest(history.lastLoad, { at: timestamp });
        continue;
      }
      const failure = FAIL_FIELD.exec(line);
      if (failure === null) continue;
      if (!matchesPackageReference(failure[1], packageDir, packageName)) {
        history.otherPlugins += 1;
        continue;
      }
      history.failures += 1;
      const cause = CAUSE_FIELD.exec(line)?.[1];
      history.lastFailure = keepNewest(history.lastFailure, {
        at: timestamp,
        ...(cause !== undefined ? { cause } : {}),
      });
    }
  }
  return history;
}
