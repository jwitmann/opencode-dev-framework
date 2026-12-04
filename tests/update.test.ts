import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installTemplates,
  invalidatePackageCaches,
  listTemplateFiles,
  mirrorSkillsToDsh,
  TEMPLATES_DIR,
} from "../src/core/installer";
import {
  applyTemplateUpdates,
  checkTemplateUpdates,
  composeUpdatePrompt,
  driftMentionLine,
  loadTemplateDiffs,
  needsAgentHandoff,
  runUpdateCommand,
  shippedTemplatePath,
  summarizeDrift,
  unifiedFileDiff,
} from "../src/core/update";

let dir: string;

const scanState = vi.hoisted(() => ({
  templateCalls: 0,
  mirrorCalls: 0,
  failTemplatesNext: false,
}));

const packagedReads = vi.hoisted(() => ({ count: 0, root: "" }));

// Counting call-through wrapper (plan 33 WP-09.1): behavior is unchanged
// and the counts prove concurrent identical scans share one underlying
// read while sequential scans re-read. `failTemplatesNext` injects a
// single scan failure to prove rejections are never cached as current.
vi.mock("../src/core/installer", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/core/installer")>();
  return {
    ...original,
    statusTemplates: async (...args: Parameters<typeof original.statusTemplates>) => {
      scanState.templateCalls += 1;
      if (scanState.failTemplatesNext) {
        scanState.failTemplatesNext = false;
        throw new Error("injected scan failure");
      }
      return original.statusTemplates(...args);
    },
    statusMirror: async (...args: Parameters<typeof original.statusMirror>) => {
      scanState.mirrorCalls += 1;
      return original.statusMirror(...args);
    },
  };
});

// Counting call-through wrapper for packaged source reads (plan 33
// WP-09.2): every other fs operation behaves identically; only reads
// under the shipment's templates directory are counted, proving the
// mirror comparison reuses the sources the template scan loaded.
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    promises: {
      ...original.promises,
      readFile: (async (path: unknown, ...rest: unknown[]) => {
        if (
          typeof path === "string" &&
          packagedReads.root !== "" &&
          path.startsWith(packagedReads.root)
        ) {
          packagedReads.count += 1;
        }
        return (original.promises.readFile as (...args: unknown[]) => Promise<unknown>)(
          path,
          ...rest,
        );
      }) as typeof original.promises.readFile,
    },
  };
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "odf-update-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Install every shipped template, returning the installed set. */
async function installAll(): Promise<string[]> {
  const result = await installTemplates(dir, { skipExisting: true });
  return [...result.created].sort();
}

/** Leave only the first shipped file installed (the rest read as add). */
async function installFirstOnly(): Promise<string> {
  const all = await installAll();
  const first = all[0] as string;
  for (const name of all.slice(1)) {
    await rm(join(dir, name));
  }
  return first;
}

describe("checkTemplateUpdates", () => {
  it("reports empty on a tree with nothing installed", async () => {
    const drift = await checkTemplateUpdates(dir);
    const shipped = await listTemplateFiles();
    expect(drift.empty).toBe(true);
    expect(drift.add).toEqual([...shipped].sort());
    expect(drift.current).toEqual([]);
    expect(drift.refresh).toEqual([]);
  });

  it("reports current when everything matches", async () => {
    const all = await installAll();
    const drift = await checkTemplateUpdates(dir);
    expect(drift.empty).toBe(false);
    expect(drift.add).toEqual([]);
    expect(drift.refresh).toEqual([]);
    expect(drift.current).toEqual(all);
  });

  it("classifies modified files as refresh", async () => {
    const first = await installFirstOnly();
    await writeFile(join(dir, first), "customized", "utf8");
    const drift = await checkTemplateUpdates(dir);
    expect(drift.empty).toBe(false);
    expect(drift.refresh).toEqual([first]);
    expect(drift.add).not.toContain(first);
  });

  it("classifies absent files as add alongside current ones", async () => {
    const first = await installFirstOnly();
    const drift = await checkTemplateUpdates(dir);
    expect(drift.current).toEqual([first]);
    expect(drift.refresh).toEqual([]);
    expect(drift.add.length).toBeGreaterThan(0);
    expect(drift.add).not.toContain(first);
  });

  it("ignores the skill mirror unless asked (OpenCode parity)", async () => {
    await installAll();
    const drift = await checkTemplateUpdates(dir);
    expect(drift.add).not.toContain(".dsh/skills/peer-review/SKILL.md");
    expect(drift.refresh).toEqual([]);
  });

  it("reads a missing or edited mirror as drift when asked", async () => {
    await installAll();
    const before = await checkTemplateUpdates(dir, ".dsh/skills");
    expect(before.add).toContain(".dsh/skills/peer-review/SKILL.md");
    await mirrorSkillsToDsh(dir, ".dsh/skills", { skipExisting: true });
    const current = await checkTemplateUpdates(dir, ".dsh/skills");
    expect(current.add).not.toContain(".dsh/skills/peer-review/SKILL.md");
    await writeFile(join(dir, ".dsh/skills/peer-review/SKILL.md"), "customized", "utf8");
    const edited = await checkTemplateUpdates(dir, ".dsh/skills");
    expect(edited.refresh).toEqual([".dsh/skills/peer-review/SKILL.md"]);
  });

  it("ignores orphaned mirrors with no template source", async () => {
    await installAll();
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(dir, ".dsh/skills/dropped-skill"), { recursive: true });
    await writeFile(join(dir, ".dsh/skills/dropped-skill/SKILL.md"), "gone", "utf8");
    const drift = await checkTemplateUpdates(dir, ".dsh/skills");
    expect(drift.add).not.toContain(".dsh/skills/dropped-skill/SKILL.md");
    expect(drift.refresh).not.toContain(".dsh/skills/dropped-skill/SKILL.md");
    expect(drift.current).not.toContain(".dsh/skills/dropped-skill/SKILL.md");
  });
});

describe("shipped template set", () => {
  it("never includes the user config", async () => {
    const shipped = await listTemplateFiles();
    expect(shipped).not.toContain(".opencode-dev-framework.yml");
    expect(shipped).not.toContain(".dev-framework.yml");
  });
});

describe("package-owned template caches (plan 33 WP-09.2)", () => {
  beforeEach(() => {
    packagedReads.count = 0;
    packagedReads.root = TEMPLATES_DIR;
  });

  it("memoizes the template enumeration until invalidated", async () => {
    const first = await listTemplateFiles();
    expect(first.length).toBeGreaterThan(0);
    expect(await listTemplateFiles()).toBe(first);
    invalidatePackageCaches();
    const rewalked = await listTemplateFiles();
    expect(rewalked).not.toBe(first);
    expect(rewalked).toEqual(first);
  });

  it("mirror comparison reuses the template scan's source reads", async () => {
    await installAll();
    await mirrorSkillsToDsh(dir, ".dsh/skills", { skipExisting: true });
    // Fresh package generation: the next scan loads every shipped
    // source exactly once for both the template and mirror halves.
    invalidatePackageCaches();
    packagedReads.count = 0;
    const drift = await checkTemplateUpdates(dir, ".dsh/skills");
    expect(drift.refresh).toEqual([]);
    const afterFirst = packagedReads.count;
    expect(afterFirst).toBeGreaterThan(0);
    // A sequential scan still re-reads live project destinations but
    // performs zero new packaged-source reads.
    await checkTemplateUpdates(dir, ".dsh/skills");
    expect(packagedReads.count).toBe(afterFirst);
  });

  it("sequential scans still see live project edits under the cache", async () => {
    const all = await installAll();
    invalidatePackageCaches();
    const current = await checkTemplateUpdates(dir);
    expect(current.refresh).toEqual([]);
    await writeFile(join(dir, all[0] as string), "customized", "utf8");
    const edited = await checkTemplateUpdates(dir);
    expect(edited.refresh).toEqual([all[0]]);
  });
});

describe("concurrent drift-scan single-flight (plan 33 WP-09.1)", () => {
  beforeEach(() => {
    scanState.templateCalls = 0;
    scanState.mirrorCalls = 0;
    scanState.failTemplatesNext = false;
  });

  it("shares one scan across concurrent identical calls", async () => {
    await installAll();
    await mirrorSkillsToDsh(dir, ".dsh/skills", { skipExisting: true });
    const results = await Promise.all([
      checkTemplateUpdates(dir, ".dsh/skills"),
      checkTemplateUpdates(dir, ".dsh/skills"),
      checkTemplateUpdates(dir, ".dsh/skills"),
      checkTemplateUpdates(dir, ".dsh/skills"),
    ]);
    expect(scanState.templateCalls).toBe(1);
    expect(scanState.mirrorCalls).toBe(1);
    for (const result of results.slice(1)) {
      expect(result).toEqual(results[0]);
    }
    expect(results[0]?.refresh).toEqual([]);
  });

  it("rescans sequentially and sees project plus mirror edits", async () => {
    const all = await installAll();
    await mirrorSkillsToDsh(dir, ".dsh/skills", { skipExisting: true });
    const first = await checkTemplateUpdates(dir, ".dsh/skills");
    expect(first.refresh).toEqual([]);
    await writeFile(join(dir, all[0] as string), "customized", "utf8");
    await writeFile(join(dir, ".dsh/skills/peer-review/SKILL.md"), "customized", "utf8");
    const second = await checkTemplateUpdates(dir, ".dsh/skills");
    expect(scanState.templateCalls).toBe(2);
    expect(scanState.mirrorCalls).toBe(2);
    expect(second.refresh).toContain(all[0]);
    expect(second.refresh).toEqual([".dsh/skills/peer-review/SKILL.md", all[0]].sort());
  });

  it("retries failed scans instead of caching the failure", async () => {
    await installAll();
    scanState.failTemplatesNext = true;
    await expect(checkTemplateUpdates(dir)).rejects.toThrow("injected scan failure");
    const drift = await checkTemplateUpdates(dir);
    expect(scanState.templateCalls).toBe(2);
    expect(drift.refresh).toEqual([]);
    expect(drift.empty).toBe(false);
  });

  it("rejects every concurrent waiter on a failed scan, then retries", async () => {
    await installAll();
    scanState.failTemplatesNext = true;
    const outcomes = await Promise.allSettled([
      checkTemplateUpdates(dir),
      checkTemplateUpdates(dir),
    ]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
    expect(scanState.templateCalls).toBe(1);
    const drift = await checkTemplateUpdates(dir);
    expect(scanState.templateCalls).toBe(2);
    expect(drift.empty).toBe(false);
  });
});

describe("composeUpdatePrompt", () => {
  it("redirects an empty tree to /df-init", async () => {
    const drift = await checkTemplateUpdates(dir);
    const text = composeUpdatePrompt(drift, dir);
    expect(text).toContain("/df-init");
    expect(text).toContain("piecemeal");
  });

  it("reports status when current", async () => {
    await installAll();
    const drift = await checkTemplateUpdates(dir);
    const text = composeUpdatePrompt(drift, dir);
    expect(text).toContain("are current");
    expect(text).toContain("Nothing to do.");
  });

  it("hands drift plus approval rules to the agent", async () => {
    const first = await installFirstOnly();
    await writeFile(join(dir, first), "customized", "utf8");
    const drift = await checkTemplateUpdates(dir);
    const text = composeUpdatePrompt(drift, dir);
    expect(text).toContain(first);
    expect(text).toContain("only what the user approves");
    expect(text).toContain("run diff yourself");
    expect(text).toContain(".opencode-dev-framework.yml");
    expect(text).toContain("Never touch");
  });

  it("renders inline diffs with a single-approval instruction when supplied", async () => {
    const first = await installFirstOnly();
    await writeFile(join(dir, first), "customized", "utf8");
    const drift = await checkTemplateUpdates(dir);
    const diffs = await loadTemplateDiffs(dir, drift);
    expect(diffs.length).toBeGreaterThan(0);
    const text = composeUpdatePrompt(drift, dir, diffs);
    expect(text).toContain(first);
    expect(text).toContain("Diffs (included");
    expect(text).toContain("Ask exactly ONE approval question");
    expect(text).not.toContain("run diff yourself");
  });
});

describe("driftMentionLine", () => {
  it("names refresh/add counts and stays FYI-only on drift", async () => {
    const first = await installFirstOnly();
    await writeFile(join(dir, first), "customized", "utf8");
    const drift = await checkTemplateUpdates(dir);
    const line = driftMentionLine(drift);
    expect(line).not.toBeNull();
    expect(line as string).toContain("dev_framework_update");
    expect(line as string).toContain("1 to refresh");
    expect(line as string).toContain("to add");
    // FYI-only: the mention must never order the agent to start the
    // update (that hijacks the user's real request for housekeeping).
    expect(line as string).toContain("Do not start the update now");
    expect(line as string).not.toMatch(/^.*\bRun dev_framework_update\b/);
  });

  it("returns null when current", async () => {
    await installAll();
    const drift = await checkTemplateUpdates(dir);
    expect(driftMentionLine(drift)).toBeNull();
  });

  it("returns null on an empty tree", async () => {
    const drift = await checkTemplateUpdates(dir);
    expect(driftMentionLine(drift)).toBeNull();
  });
});

describe("runUpdateCommand", () => {
  function deps(overrides: Record<string, unknown> = {}) {
    const delivered: { text: string; delivery: unknown }[] = [];
    return {
      delivered,
      base: {
        directory: dir,
        delivery: "steer",
        checkAlive: () => {},
        deliver: async (text: string, delivery: unknown) => {
          delivered.push({ text, delivery });
        },
        ...overrides,
      },
    };
  }

  it("delivers the drift report with delivery passthrough", async () => {
    await installFirstOnly();
    const d = deps();
    await expect(runUpdateCommand(d.base)).resolves.toBe(true);
    expect(d.delivered).toHaveLength(1);
    expect(d.delivered[0]?.delivery).toBe("steer");
    expect(d.delivered[0]?.text).toContain("to add");
  });

  it("stays silent when current (no turn for nothing to do)", async () => {
    await installAll();
    const d = deps();
    await expect(runUpdateCommand(d.base)).resolves.toBe(false);
    expect(d.delivered).toHaveLength(0);
  });

  it("still hands off when empty (the /df-init redirect needs relay)", async () => {
    const d = deps();
    await expect(runUpdateCommand(d.base)).resolves.toBe(true);
    expect(d.delivered).toHaveLength(1);
    expect(d.delivered[0]?.text).toContain("/df-init");
  });

  it("refuses to deliver when stale", async () => {
    const d = deps({
      checkAlive: () => {
        throw new Error("retry /df-update");
      },
    });
    await expect(runUpdateCommand(d.base)).rejects.toThrow(/retry \/df-update/);
    expect(d.delivered).toHaveLength(0);
  });

  it("throws a recoverable error when delivery fails", async () => {
    await installFirstOnly();
    const d = deps({
      deliver: async () => {
        throw new Error("ConflictError");
      },
    });
    await expect(runUpdateCommand(d.base)).rejects.toThrow(/retry \/df-update/);
  });
});

describe("needsAgentHandoff", () => {
  it("is true for drift", async () => {
    await installFirstOnly();
    expect(needsAgentHandoff(await checkTemplateUpdates(dir))).toBe(true);
  });

  it("is false when current", async () => {
    await installAll();
    expect(needsAgentHandoff(await checkTemplateUpdates(dir))).toBe(false);
  });

  it("is true when empty (missing files read as add; the redirect needs relay)", async () => {
    const drift = await checkTemplateUpdates(dir);
    expect(drift.empty).toBe(true);
    expect(needsAgentHandoff(drift)).toBe(true);
  });
});

describe("summarizeDrift", () => {
  it("reports current with counts", async () => {
    await installAll();
    expect(summarizeDrift(await checkTemplateUpdates(dir))).toMatchObject({
      state: "current",
      refresh: 0,
      add: 0,
    });
  });

  it("reports drift with counts", async () => {
    const first = await installFirstOnly();
    await writeFile(join(dir, first), "customized", "utf8");
    const summary = summarizeDrift(await checkTemplateUpdates(dir));
    expect(summary.state).toBe("drifted");
    expect(summary.refresh).toBe(1);
    expect(summary.add).toBeGreaterThan(0);
    expect(summary.current + summary.refresh + summary.add).toBe(summary.total);
  });

  it("reports empty", async () => {
    const summary = summarizeDrift(await checkTemplateUpdates(dir));
    expect(summary.state).toBe("empty");
    expect(summary.current).toBe(0);
  });
});

describe("template diff fast path", () => {
  it("unifiedFileDiff marks removed and added lines", () => {
    const diff = unifiedFileDiff("a\nb\nc\n", "a\nB\nc\n", "f.md");
    expect(diff).toContain("-b");
    expect(diff).toContain("+B");
    expect(diff).toContain("--- deployed/f.md");
    expect(diff).toContain("+++ shipped/f.md");
  });

  it("unifiedFileDiff emits no content changes for identical content", () => {
    const diff = unifiedFileDiff("same\n", "same\n", "f.md");
    const contentChanges = diff.split("\n").filter((line) => /^[-+][^-+]/.test(line));
    expect(contentChanges).toEqual([]);
  });

  it("shippedTemplatePath maps DSH mirrors back to .opencode sources", () => {
    expect(shippedTemplatePath(".dsh/skills/peer-review/SKILL.md", ".dsh/skills")).toBe(
      ".opencode/skills/peer-review/SKILL.md",
    );
    expect(shippedTemplatePath(".opencode/agents/code-reviewer.md", ".dsh/skills")).toBe(
      ".opencode/agents/code-reviewer.md",
    );
  });

  it("loadTemplateDiffs returns a per-file diff for refreshes", async () => {
    const first = await installFirstOnly();
    await writeFile(join(dir, first), "customized", "utf8");
    const drift = await checkTemplateUpdates(dir);
    expect(drift.refresh).toContain(first);
    const diffs = await loadTemplateDiffs(dir, drift);
    const entry = diffs.find((d) => d.file === first);
    expect(entry).toBeDefined();
    expect(entry?.isAdd).toBe(false);
    expect(entry?.diff).toContain("-customized");
  });

  it("loadTemplateDiffs previews adds as new files", async () => {
    await installFirstOnly();
    const drift = await checkTemplateUpdates(dir);
    expect(drift.add.length).toBeGreaterThan(0);
    const diffs = await loadTemplateDiffs(dir, drift);
    const adds = diffs.filter((d) => d.isAdd);
    expect(adds.length).toBeGreaterThan(0);
    expect(adds[0]?.diff).toContain("(new file");
  });
});

describe("applyTemplateUpdates (one-call apply)", () => {
  it("applies drifted files and rechecks current", async () => {
    const all = await installAll();
    const first = all[0] as string;
    await writeFile(join(dir, first), "customized", "utf8");
    const { result, recheck } = await applyTemplateUpdates(dir, [first]);
    expect(result.applied).toEqual([first]);
    expect(result.skipped).toEqual([]);
    expect(recheck).toContain("templates current");
    const drift = await checkTemplateUpdates(dir);
    expect(drift.refresh).toEqual([]);
    expect(drift.add).toEqual([]);
  });

  it("refuses config and unknown paths structurally", async () => {
    await installAll();
    await writeFile(join(dir, ".dev-framework.yml"), "profile: standard\n", "utf8");
    const { result, recheck } = await applyTemplateUpdates(dir, [
      ".dev-framework.yml",
      "nope/missing.md",
    ]);
    expect(result.applied).toEqual([]);
    expect(result.skipped.map((s) => s.file).sort()).toEqual([
      ".dev-framework.yml",
      "nope/missing.md",
    ]);
    expect(recheck).toContain("templates current");
  });

  it("skips already-current files without writing", async () => {
    const all = await installAll();
    const { result } = await applyTemplateUpdates(dir, [all[0] as string]);
    expect(result.applied).toEqual([]);
    expect(result.skipped).toHaveLength(1);
  });
});
