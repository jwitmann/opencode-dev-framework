import { describe, expect, it } from "vitest";
import type { GateReport, GateStep } from "../src/core/gate.js";
import { appendFindingsBlock, type FindingsInput, renderFindings } from "../src/core/harness.js";
import type { CommandResult } from "../src/core/host.js";
import { expectGolden } from "./snapshot.js";

function result(over: Partial<CommandResult> = {}): CommandResult {
  return { stdout: "", stderr: "boom", exitCode: 1, timedOut: false, ...over };
}

function failedStep(name: string, command: string[] | undefined, outcome: CommandResult): GateStep {
  return command === undefined
    ? { name, skipped: false, result: outcome }
    : { name, command, skipped: false, result: outcome };
}

function baseInput(over: Partial<FindingsInput> = {}): FindingsInput {
  return {
    report: { ran: true, ok: false, steps: [], failedSteps: [] },
    reviewState: "present",
    reviewMissing: false,
    uncovered: [],
    preflightOpen: false,
    preflightTasks: [],
    weakenings: [],
    budget: 10,
    ...over,
  };
}

function gateOnly(...failedSteps: GateStep[]): FindingsInput {
  return baseInput({
    report: { ran: true, ok: false, steps: [], failedSteps },
  });
}

describe("renderFindings", () => {
  it("gate-only single failure renders the block with a Rerun line", () => {
    const step = failedStep("test", ["npm", "test"], result());
    const block = renderFindings(gateOnly(step));
    expect(block).toBe("Findings (1 blocking):\n- [gate] test failed (exit 1)\nRerun: npm test");
  });

  it("gate + review input renders two rows with no Rerun (review reason present)", () => {
    const step = failedStep("lint:src/a.ts", ["npm", "run", "lint", "--", "src/a.ts"], result());
    const block = renderFindings(
      baseInput({
        report: { ran: true, ok: false, steps: [step], failedSteps: [step] },
        reviewMissing: true,
        reviewState: "stale",
        uncovered: ["src/b.ts"],
      }),
    );
    expect(block).toBe(
      "Findings (2 blocking):\n" +
        "- [gate] lint:src/a.ts failed (exit 1)\n" +
        "- [review] artifact stale — uncovered: src/b.ts",
    );
  });

  it("pins the headline per-file lint case", () => {
    const step = failedStep("lint:src/a.ts", ["eslint", "src/a.ts"], result());
    const block = renderFindings(gateOnly(step));
    expect(block).toBe(
      "Findings (1 blocking):\n- [gate] lint:src/a.ts failed (exit 1)\nRerun: eslint src/a.ts",
    );
  });

  it("multi-failure renders no Rerun line", () => {
    const a = failedStep("test", ["npm", "test"], result());
    const b = failedStep("typecheck", ["go", "build", "./..."], result({ exitCode: 2 }));
    const block = renderFindings(gateOnly(a, b));
    expect(block).toBe(
      "Findings (2 blocking):\n- [gate] test failed (exit 1)\n- [gate] typecheck failed (exit 2)",
    );
    expect(block).not.toContain("Rerun:");
  });

  it("an unsubstituted command renders no Rerun line", () => {
    const step = failedStep("test", ["npm", "test", "--", "{files}"], result());
    const block = renderFindings(gateOnly(step));
    expect(block).toContain("- [gate] test failed (exit 1)");
    expect(block).not.toContain("Rerun:");
  });

  it("stability step renders no-result with no Rerun", () => {
    const block = renderFindings(
      baseInput({
        report: {
          ran: true,
          ok: false,
          steps: [{ name: "stability", skipped: false }],
          failedSteps: [{ name: "stability", skipped: false }],
        },
      }),
    );
    expect(block).toBe("Findings (1 blocking):\n- [gate] stability no result");
  });

  it("missing review renders no uncovered suffix and no Rerun", () => {
    const block = renderFindings(baseInput({ reviewMissing: true, reviewState: "missing" }));
    expect(block).toBe("Findings (1 blocking):\n- [review] artifact missing");
  });

  it("stale review names five uncovered files plus the overflow count", () => {
    const uncovered = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"];
    const block = renderFindings(
      baseInput({ reviewMissing: true, reviewState: "stale", uncovered }),
    );
    expect(block).toBe(
      "Findings (1 blocking):\n- [review] artifact stale — uncovered: a.ts, b.ts, c.ts, d.ts, e.ts (+2 more)",
    );
    expect(block).not.toContain("Rerun:");
  });

  it("preflight renders one row per task with no Rerun", () => {
    const block = renderFindings(
      baseInput({ preflightOpen: true, preflightTasks: ["Read the module", "Check the tests"] }),
    );
    expect(block).toBe(
      "Findings (2 blocking):\n- [preflight] Read the module not recorded\n- [preflight] Check the tests not recorded",
    );
    expect(block).not.toContain("Rerun:");
  });

  it("weakened renders one row per string with no Rerun", () => {
    const block = renderFindings(
      baseInput({ weakenings: ["require_review: true → false", "timeout: 300 → 60"] }),
    );
    expect(block).toBe(
      "Findings (2 blocking):\n- [weakened] require_review: true → false\n- [weakened] timeout: 300 → 60",
    );
    expect(block).not.toContain("Rerun:");
  });

  it("twelve findings render ten rows plus the upward overflow line", () => {
    const steps = Array.from({ length: 12 }, (_, i) =>
      failedStep(`check-${i}`, ["cmd", `${i}`], result()),
    );
    const block = renderFindings(gateOnly(...steps));
    const lines = block.split("\n");
    expect(lines[0]).toBe("Findings (12 blocking):");
    expect(lines).toHaveLength(12);
    expect(lines[11]).toBe("- +2 more (see full text above)");
    expect(block).not.toContain("Rerun:");
  });

  it("ten findings render no overflow line; eleven render a +1 line", () => {
    const ten = Array.from({ length: 10 }, (_, i) =>
      failedStep(`check-${i}`, ["cmd", `${i}`], result()),
    );
    expect(renderFindings(gateOnly(...ten)).split("\n")).toHaveLength(11);
    const eleven = [...ten, failedStep("check-10", ["cmd", "10"], result())];
    const block = renderFindings(gateOnly(...eleven));
    expect(block).toContain("Findings (11 blocking):");
    expect(block).toContain("- +1 more (see full text above)");
  });

  it("a non-ran report with missing review renders the review row and no Rerun", () => {
    const block = renderFindings(
      baseInput({
        report: {
          ran: false,
          reason: "deferred: review unmet",
          steps: [],
          ok: false,
          failedSteps: [],
        },
        reviewMissing: true,
        reviewState: "missing",
      }),
    );
    expect(block).toBe("Findings (1 blocking):\n- [review] artifact missing");
  });

  it("skipped and clean-pass members never render; empty input yields empty", () => {
    const skipped: GateStep = { name: "x", skipped: true, reason: "ghost" };
    const clean: GateStep = {
      name: "y",
      skipped: false,
      result: result({ exitCode: 0, stderr: "" }),
    };
    const report: GateReport = {
      ran: true,
      ok: false,
      steps: [skipped, clean],
      failedSteps: [skipped, clean],
    };
    expect(renderFindings(baseInput({ report }))).toBe("");
    expect(
      renderFindings(baseInput({ report: { ran: true, ok: true, steps: [], failedSteps: [] } })),
    ).toBe("");
  });

  it("custom budgets cut at the configured row count", () => {
    const steps = Array.from({ length: 5 }, (_, i) =>
      failedStep(`check-${i}`, ["cmd", `${i}`], result()),
    );
    const block = renderFindings({ ...gateOnly(...steps), budget: 3 });
    expect(block).toBe(
      "Findings (5 blocking):\n- [gate] check-0 failed (exit 1)\n- [gate] check-1 failed (exit 1)\n- [gate] check-2 failed (exit 1)\n- +2 more (see full text above)",
    );
  });

  it("degenerate budgets render the count with no rows and no rerun (review hardening)", () => {
    const steps = [
      failedStep("test", ["npm", "test"], result()),
      failedStep("typecheck", ["tsc"], result()),
    ];
    for (const budget of [0, -2, Number.NaN]) {
      const block = renderFindings({ ...gateOnly(...steps), budget });
      expect(block).toBe("Findings (2 blocking):\n- +2 more (see full text above)");
    }
  });
});

describe("appendFindingsBlock", () => {
  it("returns the summary untouched when findings are empty", () => {
    expect(appendFindingsBlock("base", "")).toBe("base");
  });

  it("joins the block after a blank line", () => {
    expect(appendFindingsBlock("base", "Findings (1 blocking):\n- [gate] x failed (exit 1)")).toBe(
      "base\n\nFindings (1 blocking):\n- [gate] x failed (exit 1)",
    );
  });
});

describe("findings goldens (plan 39 mechanism)", () => {
  it("gate + review block", () => {
    const step = failedStep("lint:src/a.ts", ["npm", "run", "lint", "--", "src/a.ts"], result());
    expectGolden(
      renderFindings(
        baseInput({
          report: { ran: true, ok: false, steps: [step], failedSteps: [step] },
          reviewMissing: true,
          reviewState: "stale",
          uncovered: ["src/b.ts"],
        }),
      ),
      "harness/findings-gate-review.txt",
    );
  });

  it("single failure with rerun", () => {
    const step = failedStep("test", ["npm", "test"], result());
    expectGolden(renderFindings(gateOnly(step)), "harness/findings-rerun.txt");
  });

  it("overflow block", () => {
    const steps = Array.from({ length: 12 }, (_, i) =>
      failedStep(`check-${i}`, ["cmd", `${i}`], result()),
    );
    expectGolden(renderFindings(gateOnly(...steps)), "harness/findings-overflow.txt");
  });
});
