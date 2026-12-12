import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Two-package seam enforcement, companion side (plan 42): `src/**`
 * imports only the core package, node builtins, or relative paths —
 * never anything else (no second scanner home, no host SDK beyond the
 * entry's plugin definition). The entry point owns registration.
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

describe("two-package seam (companion side)", () => {
  it("companion src imports only core, node builtins, or relative paths", () => {
    const violations: string[] = [];
    for (const file of sourceFiles(ROOT)) {
      const source = readFileSync(file, "utf8");
      for (const spec of importSources(source)) {
        const allowed =
          spec === "opencode-dev-framework" ||
          spec.startsWith("opencode-dev-framework/") ||
          spec.startsWith("node:") ||
          spec.startsWith("./") ||
          spec.startsWith("../") ||
          spec === "@opencode/plugin";
        if (!allowed) violations.push(`${file} imports ${spec}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("companion entry registers all four translators", () => {
    const source = readFileSync(join(ROOT, "index.ts"), "utf8");
    expect(source).toContain('"./scanners/sarif.js"');
    expect(source).toContain('"./scanners/semgrep.js"');
    expect(source).toContain('"./scanners/eslint.js"');
    expect(source).toContain('"./scanners/tsc.js"');
  });

  it("companion imports the host plugin SDK by bare specifier only", () => {
    // Spike-caught loader rule: absolute-path SDK imports fail at boot;
    // the built dist must reference the host's bare specifier.
    const violations: string[] = [];
    for (const file of sourceFiles(ROOT)) {
      const source = readFileSync(file, "utf8");
      if (source.includes("@opencode/plugin") && !source.includes('"@opencode/plugin"')) {
        violations.push(`${file} names the SDK without a bare import`);
      }
      if (source.includes("/node_modules/")) violations.push(`${file} references node_modules`);
    }
    expect(violations).toEqual([]);
  });
});
