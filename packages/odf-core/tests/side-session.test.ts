import { describe, expect, it } from "vitest";
import { hasSideThreadToolsMarker } from "../src/adapters/opencode/side-session";

function handoffToolMessage(extraAdd: unknown[] = []): Record<string, unknown> {
  return {
    role: "system",
    content: [],
    tools: {
      add: [
        {
          name: "handoff",
          description: "Hand work back to the main session",
          input: { type: "object", properties: { message: { type: "string" } } },
        },
        ...extraAdd,
      ],
      remove: [],
    },
  };
}

function userText(text: string): Record<string, unknown> {
  return { role: "user", content: [{ type: "text", text }] };
}

describe("hasSideThreadToolsMarker (in-process OpenCode /btw side discriminator)", () => {
  it("returns true for a system tools.add marker carrying handoff among side history", () => {
    const messages = [
      userText("main conversation copied into side thread"),
      handoffToolMessage(),
      userText("user's side question"),
    ];
    expect(hasSideThreadToolsMarker(messages)).toBe(true);
  });

  it("returns true when the marker is at index 0 after compaction replaced the notice", () => {
    // SessionSide.ownStart is 0 once compaction removes the notice; core still injects added tools.
    const messages = [
      handoffToolMessage(),
      { role: "assistant", content: [{ type: "text", text: "compaction summary" }] },
      userText("follow-up question"),
    ];
    expect(hasSideThreadToolsMarker(messages)).toBe(true);
  });

  it("finds handoff among other added tool entries", () => {
    const messages = [
      {
        role: "system",
        content: [],
        tools: {
          add: [{ name: "webfetch", description: "w" }, { name: "handoff" }],
          remove: [],
        },
      },
    ];
    expect(hasSideThreadToolsMarker(messages)).toBe(true);
  });

  it("returns false for ordinary conversation messages with no tool-change marker", () => {
    const messages = [
      { role: "system", content: [{ type: "text", text: "system instructions" }] },
      userText("please review this"),
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
    ];
    expect(hasSideThreadToolsMarker(messages)).toBe(false);
  });

  it("returns false when handoff is only mentioned in text (notice or prompt), never in tools.add", () => {
    const notice = {
      role: "user",
      content: [{ type: "text", text: "<side-thread>\ncall the handoff tool\n</side-thread>" }],
      metadata: { notice: "side-thread" },
    };
    expect(hasSideThreadToolsMarker([notice, userText("handoff?")])).toBe(false);
  });

  it("returns false when handoff is removed rather than added", () => {
    const messages = [{ role: "system", content: [], tools: { add: [], remove: ["handoff"] } }];
    expect(hasSideThreadToolsMarker(messages)).toBe(false);
  });

  it("returns false for tool maps not shaped as Message.tools (no tools.add array)", () => {
    const messages = [
      { role: "system", tools: { handoff: { description: "not a ToolChanges marker" } } },
      { role: "system", tools: [{ name: "handoff" }] },
    ];
    expect(hasSideThreadToolsMarker(messages)).toBe(false);
  });

  it("returns false when tools.add is attached to a non-system role", () => {
    const messages = [
      { role: "user", content: [], tools: { add: [{ name: "handoff" }] } },
      { role: "assistant", content: [], tools: { add: [{ name: "handoff" }] } },
    ];
    expect(hasSideThreadToolsMarker(messages)).toBe(false);
  });

  it("returns false for near-miss or malformed tool names and entries without throwing", () => {
    const entries: unknown[] = [
      { name: "handoff_tool" },
      { name: "Handoff" },
      { name: "HANDOFF" },
      { name: "" },
      { name: 123 },
      { name: null },
      { name: { toString: () => "handoff" } },
      "handoff",
      null,
      undefined,
      42,
    ];
    for (const entry of entries) {
      const messages = [{ role: "system", content: [], tools: { add: [entry] } }];
      expect(hasSideThreadToolsMarker(messages)).toBe(false);
    }
  });

  it("returns false when policy or transform omitted handoff from the added tools list", () => {
    // A /btw side thread whose policy denies `handoff` gets `added` = [] (no marker),
    // or a `tool.transform` swaps in other tools — neither may read as positive.
    const messages = [
      {
        role: "system",
        content: [],
        tools: { add: [{ name: "read" }, { name: "grep" }], remove: [] },
      },
      userText("side question"),
    ];
    expect(hasSideThreadToolsMarker(messages)).toBe(false);
  });

  it("returns false for malformed tools fields without throwing", () => {
    const malformedTools: unknown[] = [
      null,
      undefined,
      "handoff",
      123,
      [],
      {},
      { add: "handoff" },
      { add: null },
      { add: {} },
      { add: { name: "handoff" } },
      { add: { name: "handoff", description: "non-array object" } },
    ];
    for (const tools of malformedTools) {
      expect(hasSideThreadToolsMarker([{ role: "system", content: [], tools }])).toBe(false);
    }
  });

  it("returns false for non-array or non-object messages input without throwing", () => {
    for (const input of [undefined, null, {}, "handoff", 42, [null, undefined, "x", 7, {}]]) {
      expect(hasSideThreadToolsMarker(input)).toBe(false);
    }
  });
});
