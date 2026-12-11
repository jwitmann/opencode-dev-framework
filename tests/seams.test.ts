import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Two-package seam enforcement (plan 41): `src/core/**` never imports
 * from `src/scanners/**`. Scanners import core (and node:/relative),
 * never the reverse — the day the core names a scanner, the split
 * this file protects becomes a fork with shared history. Adapters
 * (composition roots) may import scanners for registration side
 * effects; tests may import anything.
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

describe("two-package seam", () => {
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

  it("scanners import only core, node builtins, or siblings", () => {
    const violations: string[] = [];
    for (const file of sourceFiles(join(ROOT, "scanners"))) {
      const source = readFileSync(file, "utf8");
      for (const spec of importSources(source)) {
        const allowed =
          spec.startsWith("../core/") ||
          spec.startsWith("./") ||
          spec.startsWith("node:") ||
          spec === "..";
        if (!allowed) violations.push(`${file} imports ${spec}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("every adapter entry registers the semgrep translator", () => {
    // Composition roots (not core) own registration: side-effect import.
    for (const adapter of ["opencode", "dsh", "pi"]) {
      const source = readFileSync(join(ROOT, "adapters", adapter, "index.ts"), "utf8");
      expect(source).toContain('"../../scanners/semgrep.js"');
    }
  });
});
