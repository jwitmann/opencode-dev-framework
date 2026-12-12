import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Two-package seam enforcement, core side (plan 42): `src/**` never
 * imports from `scanners/` or the companion package. Scanners live
 * companion-side; core programs to its own ports only. Adapters
 * (composition roots) no longer register translators either — that
 * moved to the companion entry point.
 */

const ROOT = join(__dirname, "..", "src");

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(full));
    else if (entry.name.endsWith(".ts")) found.push(full);
  }
  return found;
}

function importSources(source: string): string[] {
  const imports: string[] = [];
  for (const match of source.matchAll(/from\s+["']([^"']+)["']/g)) imports.push(match[1]);
  return imports;
}

describe("two-package seam (core side)", () => {
  it("core never imports from scanners", () => {
    const violations: string[] = [];
    for (const file of sourceFiles(join(ROOT, "core"))) {
      const source = readFileSync(file, "utf8");
      for (const spec of importSources(source)) {
        if (spec.includes("scanners/") || spec.startsWith("../scanners")) {
          violations.push(`${file} imports ${spec}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("no core file names the companion package or a scanner format", () => {
    const violations: string[] = [];
    for (const file of sourceFiles(ROOT)) {
      const source = readFileSync(file, "utf8");
      for (const spec of importSources(source)) {
        if (
          spec.includes("semgrep") ||
          spec.includes("odf-semgrep") ||
          spec.includes("odf-attribution")
        ) {
          violations.push(`${file} imports ${spec}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("no adapter entry registers translators", () => {
    for (const adapter of ["opencode", "dsh", "pi"]) {
      const source = readFileSync(join(ROOT, "adapters", adapter, "index.ts"), "utf8");
      expect(source).not.toContain("scanners/semgrep");
      expect(source).not.toContain("scanners/sarif");
    }
  });
});
