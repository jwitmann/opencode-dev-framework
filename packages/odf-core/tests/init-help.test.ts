import { describe, expect, it, vi } from "vitest";

/**
 * Plan 48 slice 2 fail-before: `renderHelp` builds the `df-init-*`
 * producer list from the registered init flows instead of a static
 * list, so help matches capability on every tree. No flow registered
 * → no producer command advertised; a registered flow → advertised.
 *
 * Fresh module graph per test: the init-flow registry is
 * module-global, so absence and presence need isolated graphs.
 */

describe("renderHelp init commands follow the flow registry", () => {
  it("advertises no df-init-* producer command when no flow is registered", async () => {
    vi.resetModules();
    const { renderHelp } = await import("../src/core/format-status.js");
    const help = renderHelp();
    expect(help).toContain("/df-init ");
    expect(help).not.toContain("/df-init-semgrep");
    expect(help).not.toContain("/df-init-tsc");
    expect(help).not.toContain("/df-init-eslint");
  });

  it("advertises a registered flow's command", async () => {
    vi.resetModules();
    const [{ renderHelp }, { registerInitFlow }] = await Promise.all([
      import("../src/core/format-status.js"),
      import("../src/core/attribution.js"),
    ]);
    registerInitFlow({
      label: "semgrep",
      format: "test-semgrep",
      helpLine: "Wire a semgrep findings producer (stub flow)",
      parseArgs: () => ({ refresh: false }),
      runCommand: async () => false,
    });
    expect(renderHelp()).toContain("/df-init-semgrep");
  });
});
