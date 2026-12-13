import { describe, expect, it } from "vitest";

/**
 * Build-artifact smoke test (plan 42, reviewer-required): unit tests
 * exercise source, but only this test proves the PUBLISHED companion
 * artifact resolves its translators through a real registry. It imports
 * the built companion `dist` end-to-end (which pulls the built core `dist`
 * through the workspace symlink) and resolves `semgrep-json` through the
 * real registry. Entry importability of both packages is covered by
 * `scripts/verify-dist.mjs` in `npm run build` / CI. Fails without a prior
 * build — the companion `pretest` builds both packages first.
 */

describe("built companion dist", () => {
  it("entry import registers semgrep-json through the real registry", async () => {
    await import("../dist/index.js");
    const { translateProducerOutput } = await import(
      "opencode-dev-framework/dist/core/attribution.js"
    );
    const findings = translateProducerOutput(
      JSON.stringify({
        results: [
          {
            check_id: "smoke",
            path: "smoke.py",
            start: { line: 1, col: 1 },
            end: { line: 1, col: 9 },
            extra: { message: "smoke finding" },
          },
        ],
      }),
      "semgrep-json",
    );
    expect(findings).toEqual([
      {
        path: "smoke.py",
        startLine: 1,
        endLine: 1,
        startColumn: 1,
        endColumn: 9,
        ruleId: "smoke",
        message: "smoke finding",
      },
    ]);
  });
});
