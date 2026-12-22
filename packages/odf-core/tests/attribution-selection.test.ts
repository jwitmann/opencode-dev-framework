import { describe, expect, it } from "vitest";
import {
  type AttributionEntrySelection,
  selectAttributionEntries,
} from "../src/core/attribution-selection";
import type { AttributionConfig } from "../src/core/types";

// Plan 49 slice 2: pure scope selection — run-if-intersect,
// innermost-wins per translator, unmatched files fail closed.
const armed = (overrides: Partial<AttributionConfig>): AttributionConfig => ({
  findings: true,
  check: "scan",
  producer: "produce",
  format: "sarif",
  ...overrides,
});

const byName = (
  selection: ReturnType<typeof selectAttributionEntries>,
  name: string,
): AttributionEntrySelection | undefined =>
  selection.perEntry.find((row) => row.entry.name === name);

describe("attribution scope selection (plan 49 slice 2)", () => {
  it("assigns nested files to the innermost scope within a format", () => {
    const selection = selectAttributionEntries(
      [
        armed({ name: "root" }),
        armed({ name: "packages", scope: "packages" }),
        armed({ name: "core", scope: "packages/odf-core" }),
      ],
      ["packages/odf-core/src/a.ts", "packages/other/b.ts", "docs/c.md"],
    );
    expect(byName(selection, "core")?.files).toEqual(["packages/odf-core/src/a.ts"]);
    expect(byName(selection, "packages")?.files).toEqual(["packages/other/b.ts"]);
    expect(byName(selection, "root")?.files).toEqual(["docs/c.md"]);
    expect(selection.unmatched).toEqual([]);
  });

  it("skips every scoped block when no changed file intersects (zero-found)", () => {
    const selection = selectAttributionEntries(
      [
        armed({ name: "core", scope: "packages/odf-core" }),
        armed({ name: "tools", scope: "tools" }),
      ],
      [],
    );
    expect(byName(selection, "core")).toMatchObject({ skipped: true, files: [] });
    expect(byName(selection, "tools")).toMatchObject({ skipped: true, files: [] });
    expect(selection.unmatched).toEqual([]);
    expect(selection.unmatchedFailClosed).toBe(false);
  });

  it("never skips an unconditional entry, even on an empty workspace", () => {
    const selection = selectAttributionEntries([armed({ name: "legacy" })], []);
    expect(byName(selection, "legacy")).toMatchObject({ skipped: false, files: [] });
  });

  it("prefers the narrower glob segment at equal depth", () => {
    const selection = selectAttributionEntries(
      [armed({ name: "star", scope: "a/*" }), armed({ name: "question", scope: "a/?" })],
      ["a/x/f.ts"],
    );
    expect(byName(selection, "question")?.files).toEqual(["a/x/f.ts"]);
    expect(byName(selection, "star")?.skipped).toBe(true);
  });

  it("dedupes workspace files after normalization", () => {
    const selection = selectAttributionEntries(
      [armed({ name: "root" })],
      ["./a.ts", "a.ts", "b//c.ts"],
    );
    expect(byName(selection, "root")?.files).toEqual(["a.ts", "b/c.ts"]);
  });

  it("treats an inert-only entry list as feature-off", () => {
    const selection = selectAttributionEntries([armed({ name: "off", findings: false })], ["a.ts"]);
    expect(selection.perEntry).toEqual([]);
    expect(selection.unmatched).toEqual([]);
    expect(selection.unmatchedFailClosed).toBe(false);
  });

  it("normalizes aliased changed-file paths before matching scopes", () => {
    const selection = selectAttributionEntries(
      [armed({ name: "foo", scope: "packages/foo" })],
      ["././packages/foo/a.ts", "sub/../packages/foo/b.ts"],
    );
    expect(byName(selection, "foo")?.files).toEqual(["packages/foo/a.ts", "packages/foo/b.ts"]);
    expect(selection.unmatched).toEqual([]);
  });

  it("expands a scope to descendants, including dotfiles", () => {
    const selection = selectAttributionEntries(
      [armed({ name: "foo", scope: "packages/foo" })],
      ["packages/foo/src/deep/a.ts", "packages/foo/.envrc", "packages/foobar/b.ts"],
    );
    expect(byName(selection, "foo")?.files).toEqual([
      "packages/foo/src/deep/a.ts",
      "packages/foo/.envrc",
    ]);
    expect(selection.unmatched).toEqual(["packages/foobar/b.ts"]);
  });

  it("runs a normalized-root scope unconditionally", () => {
    const selection = selectAttributionEntries(
      [armed({ name: "root", scope: "." })],
      ["anywhere/a.ts"],
    );
    expect(byName(selection, "root")).toMatchObject({ skipped: false, files: ["anywhere/a.ts"] });
  });

  it("names a present-but-undiscoverable scope as a loud skip, never a pass", () => {
    const selection = selectAttributionEntries(
      [armed({ name: "ghost", scope: "packages/ghost" })],
      ["docs/a.md"],
    );
    const row = byName(selection, "ghost");
    expect(row?.skipped).toBe(true);
    expect(row?.skipReason).toBe("out-of-scope");
    expect(row?.files).toEqual([]);
  });

  it("fails closed on changed files matching no scope, naming the gap", () => {
    const selection = selectAttributionEntries(
      [armed({ name: "core", scope: "packages/odf-core" })],
      ["tools/x.ts"],
    );
    expect(selection.unmatched).toEqual(["tools/x.ts"]);
    expect(selection.unmatchedFailClosed).toBe(true);
  });

  it("assigns a file to one block per translator when formats overlap", () => {
    const selection = selectAttributionEntries(
      [
        armed({ name: "sarif-block", scope: "packages", format: "sarif" }),
        armed({ name: "json-block", scope: "packages", format: "semgrep-json" }),
      ],
      ["packages/a.ts"],
    );
    expect(byName(selection, "sarif-block")?.files).toEqual(["packages/a.ts"]);
    expect(byName(selection, "json-block")?.files).toEqual(["packages/a.ts"]);
    expect(selection.unmatched).toEqual([]);
  });

  it("ignores inert entries entirely", () => {
    const selection = selectAttributionEntries(
      [
        armed({ name: "off", scope: "packages", findings: false }),
        armed({ name: "on", scope: "packages/odf-core" }),
      ],
      ["packages/odf-core/a.ts"],
    );
    expect(selection.perEntry).toHaveLength(1);
    expect(byName(selection, "on")?.files).toEqual(["packages/odf-core/a.ts"]);
    expect(selection.unmatched).toEqual([]);
  });

  it("matches glob-segment scopes through the shared matcher", () => {
    const selection = selectAttributionEntries(
      [armed({ name: "pack", scope: "packages/pack*" })],
      ["packages/packages-foo/a.ts", "packages/other/b.ts"],
    );
    expect(byName(selection, "pack")?.files).toEqual(["packages/packages-foo/a.ts"]);
    expect(selection.unmatched).toEqual(["packages/other/b.ts"]);
  });

  it("prefers a literal segment over a glob segment at equal depth", () => {
    const selection = selectAttributionEntries(
      [
        armed({ name: "glob", scope: "packages/a?c" }),
        armed({ name: "literal", scope: "packages/abc" }),
      ],
      ["packages/abc/a.ts"],
    );
    expect(byName(selection, "literal")?.files).toEqual(["packages/abc/a.ts"]);
    expect(byName(selection, "glob")?.skipped).toBe(true);
  });

  it("breaks equal-specificity ties to the first declared entry (review pin)", () => {
    const selection = selectAttributionEntries(
      [
        armed({ name: "first", scope: "packages/a", producer: "produce-1" }),
        armed({ name: "second", scope: "packages/a", producer: "produce-2" }),
      ],
      ["packages/a/x.ts"],
    );
    expect(byName(selection, "first")?.files).toEqual(["packages/a/x.ts"]);
    expect(byName(selection, "second")).toMatchObject({ skipped: true, files: [] });
  });
});
