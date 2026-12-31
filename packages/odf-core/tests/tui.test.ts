import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import tuiModule from "../tui.tsx";

describe("TUI plugin module", () => {
  it("exports a V2 plugin with id opencode-dev-framework", () => {
    const mod = tuiModule as unknown as { id: string; setup: unknown };
    expect(mod.id).toBe("opencode-dev-framework");
    expect(typeof mod.setup).toBe("function");
  });

  it("emits the declaration entry named by the package exports map", () => {
    const declaration = new URL("../dist/tui.d.ts", import.meta.url);
    expect(existsSync(declaration)).toBe(true);
    expect(readFileSync(declaration, "utf8")).toContain("Plugin.Definition");
  });

  it("registers all six /df-* commands via keymap.layer with slash name", async () => {
    const layers: Array<{
      commands?: Array<{ id: string; slash?: { name: string }; run: unknown }>;
    }> = [];
    const ctx: Record<string, unknown> = {
      location: { directory: "/project" },
      data: { location: { default: () => ({ directory: "/project" }) } },
      keymap: {
        layer: (fn: () => { commands: unknown[] }) => {
          layers.push(fn() as never);
        },
      },
      ui: {
        dialog: {
          alert: async () => {},
          select: async () => undefined,
          show: () => {},
          clear: () => {},
        },
        toast: { show: () => {} },
      },
    };
    const mod = tuiModule as unknown as { setup: (c: unknown) => Promise<void> };
    await mod.setup(ctx);
    expect(layers).toHaveLength(1);
    const commands = layers[0].commands ?? [];
    expect(commands).toHaveLength(6);
    const ids = commands.map((c) => c.id).sort();
    expect(ids).toEqual([
      "df-baseline",
      "df-help",
      "df-profile",
      "df-runtime",
      "df-status",
      "df-verify",
    ]);
    for (const c of commands) {
      expect(c.slash?.name).toBe(c.id);
      expect(c.run).toBeTypeOf("function");
    }
  });

  it("opens a status dialog when /df-status runs", async () => {
    let alertCalled = false;
    let alertOptions: { title: string; message: string } | undefined;
    let setOptions: { size?: string; centered?: boolean } | undefined;
    const layers: Array<{ commands?: Array<{ id: string; run: unknown }> }> = [];
    const ctx: Record<string, unknown> = {
      location: { directory: "/project" },
      data: { location: { default: () => ({ directory: "/project" }) } },
      keymap: {
        layer: (fn: () => { commands: unknown[] }) => {
          layers.push(fn() as never);
        },
      },
      ui: {
        dialog: {
          alert: async (opts: { title: string; message: string }) => {
            alertCalled = true;
            alertOptions = opts;
          },
          set: (opts: { size?: string; centered?: boolean }) => {
            setOptions = opts;
          },
          select: async () => undefined,
          show: () => {},
          clear: () => {},
        },
        toast: { show: () => {} },
      },
    };
    const mod = tuiModule as unknown as { setup: (c: unknown) => Promise<void> };
    await mod.setup(ctx);
    const cmd = layers[0].commands?.find((c) => c.id === "df-status") as
      | { run: () => unknown }
      | undefined;
    await cmd?.run();
    expect(alertCalled).toBe(true);
    // The dialog title carries the heading; the message must not repeat it.
    expect(alertOptions?.title).toBe("opencode-dev-framework status");
    expect(alertOptions?.message.split("\n")[0]).not.toBe("opencode-dev-framework status");
    // Long content gets the large centered presentation.
    expect(setOptions).toEqual({ size: "large", centered: true });
  });

  it("opens a runtime dialog with snapshot version and hook method", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { writeRuntimeStatus } = await import("../src/core/runtime-status");
    const dir = mkdtempSync(join(tmpdir(), "df-tui-runtime-"));
    try {
      await writeRuntimeStatus(dir, { idleHookVia: "experimental.idle", continuation: "armed" });
      let alertMessage = "";
      let setCalled = false;
      const layers: Array<{ commands?: Array<{ id: string; run: unknown }> }> = [];
      const ctx: Record<string, unknown> = {
        location: { directory: dir },
        data: { location: { default: () => ({ directory: dir }) } },
        keymap: {
          layer: (fn: () => { commands: unknown[] }) => {
            layers.push(fn() as never);
          },
        },
        ui: {
          dialog: {
            alert: async (opts: { message: string }) => {
              alertMessage = opts.message;
            },
            set: () => {
              setCalled = true;
            },
            select: async () => undefined,
            show: () => {},
            clear: () => {},
          },
          toast: { show: () => {} },
        },
      };
      const mod = tuiModule as unknown as { setup: (c: unknown) => Promise<void> };
      await mod.setup(ctx);
      const cmd = layers[0].commands?.find((c) => c.id === "df-runtime") as
        | { run: () => unknown }
        | undefined;
      await cmd?.run();
      expect(alertMessage).toContain("registered via experimental.idle");
      expect(alertMessage).toMatch(/v\d+\.\d+\.\d+/);
      expect(setCalled).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("opens a profile picker when /df-profile runs without an argument", async () => {
    let selectCalled = false;
    const layers: Array<{ commands?: Array<{ id: string; run: unknown }> }> = [];
    const ctx: Record<string, unknown> = {
      location: { directory: "/project" },
      data: { location: { default: () => ({ directory: "/project" }) } },
      keymap: {
        layer: (fn: () => { commands: unknown[] }) => {
          layers.push(fn() as never);
        },
      },
      ui: {
        dialog: {
          alert: async () => {},
          select: async () => {
            selectCalled = true;
            return undefined;
          },
          show: () => {},
          clear: () => {},
        },
        toast: { show: () => {} },
      },
    };
    const mod = tuiModule as unknown as { setup: (c: unknown) => Promise<void> };
    await mod.setup(ctx);
    const cmd = layers[0].commands?.find((c) => c.id === "df-profile") as
      | { run: (i?: string) => unknown }
      | undefined;
    await cmd?.run("");
    expect(selectCalled).toBe(true);
  });

  it("handles /df-profile with invalid argument via toast without dialog", async () => {
    let selectCalled = false;
    let toastMessage = "";
    const layers: Array<{ commands?: Array<{ id: string; run: unknown }> }> = [];
    const ctx: Record<string, unknown> = {
      location: { directory: "/project" },
      data: { location: { default: () => ({ directory: "/project" }) } },
      keymap: {
        layer: (fn: () => { commands: unknown[] }) => {
          layers.push(fn() as never);
        },
      },
      ui: {
        dialog: {
          alert: async () => {},
          select: async () => {
            selectCalled = true;
            return undefined;
          },
          show: () => {},
          clear: () => {},
        },
        toast: {
          show: (opts: { message: string }) => {
            toastMessage = opts.message;
          },
        },
      },
    };
    const mod = tuiModule as unknown as { setup: (c: unknown) => Promise<void> };
    await mod.setup(ctx);
    const cmd = layers[0].commands?.find((c) => c.id === "df-profile") as
      | { run: (i?: string) => unknown }
      | undefined;
    await cmd?.run("invalid-profile");
    expect(toastMessage).toContain("Usage");
    expect(selectCalled).toBe(false);
  });

  it("toasts server notifications and ignores anything else", async () => {
    const listeners: Array<(event: { details: { type: string; data: unknown } }) => void> = [];
    const shown: unknown[] = [];
    const ctx: Record<string, unknown> = {
      location: { directory: "/project" },
      data: {
        location: { default: () => ({ directory: "/project" }) },
        listen: (handler: (event: { details: { type: string; data: unknown } }) => void) => {
          listeners.push(handler);
          return () => {};
        },
      },
      ui: {
        dialog: {
          alert: async () => {},
          select: async () => undefined,
          show: () => {},
          clear: () => {},
        },
        toast: {
          show: (opts: unknown) => {
            shown.push(opts);
          },
        },
      },
    };
    const mod = tuiModule as unknown as { setup: (c: unknown) => Promise<void> };
    await mod.setup(ctx);
    expect(listeners).toHaveLength(1);
    const fire = listeners[0];
    fire({
      details: {
        type: "rpc.opencode-dev-framework.toast",
        data: { title: "df-init-semgrep", message: "initializing", variant: "info" },
      },
    });
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ title: "df-init-semgrep", message: "initializing" });
    fire({ details: { type: "session.status", data: {} } });
    fire({
      details: {
        type: "rpc.opencode-dev-framework.toast",
        data: { title: "df-init-semgrep", message: 42, variant: "info" },
      },
    });
    fire({
      details: { type: "rpc.other-plugin.toast", data: { message: "nope", variant: "info" } },
    });
    expect(shown).toHaveLength(1);
  });

  function createToastCtx(unsubscribe: () => void, useSlot: boolean) {
    const listeners: Array<(event: { details: unknown }) => void> = [];
    const shown: unknown[] = [];
    const ctx: Record<string, unknown> = {
      location: { directory: "/project/a" },
      data: {
        location: { default: () => ({ directory: "/project/a" }) },
        listen: (fn: (event: { details: unknown }) => void) => {
          listeners.push(fn);
          return unsubscribe;
        },
      },
      keymap: { layer: () => {} },
      ui: {
        ...(useSlot
          ? {
              slot: (claim: { append: string; render: () => unknown }) => {
                claim.render();
              },
            }
          : {}),
        dialog: { alert: async () => {}, select: async () => undefined, set: () => {} },
        toast: {
          show: (opts: unknown) => {
            shown.push(opts);
          },
        },
      },
    };
    return { ctx, listeners, shown };
  }

  it.each([
    ["fallback path", false],
    ["slot path", true],
  ])("returns setup cleanup that unsubscribes data.listen (%s)", async (_label, useSlot) => {
    const unsubscribe = vi.fn();
    const { ctx } = createToastCtx(unsubscribe, useSlot);
    const mod = tuiModule as unknown as {
      setup: (c: unknown) => Promise<(() => void) | undefined>;
    };
    const cleanup = await mod.setup(ctx);
    expect(typeof cleanup).toBe("function");
    cleanup?.();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("ignores toast RPC events from another location directory, accepts own or unlocated", async () => {
    const unsubscribe = vi.fn();
    const { ctx, listeners, shown } = createToastCtx(unsubscribe, false);
    const mod = tuiModule as unknown as { setup: (c: unknown) => Promise<unknown> };
    await mod.setup(ctx);
    expect(listeners).toHaveLength(1);
    const fire = listeners[0];

    fire({
      details: {
        type: "rpc.opencode-dev-framework.toast",
        location: { directory: "/project/b" },
        data: { title: "other", message: "other project", variant: "info" },
      },
    });
    expect(shown).toHaveLength(0);

    fire({
      details: {
        type: "rpc.opencode-dev-framework.toast",
        location: { directory: "/project/a" },
        data: { title: "own", message: "own project", variant: "info" },
      },
    });
    expect(shown).toHaveLength(1);

    fire({
      details: {
        type: "rpc.opencode-dev-framework.toast",
        data: { title: "unlocated", message: "no location field", variant: "info" },
      },
    });
    expect(shown).toHaveLength(2);
  });

  it("emits TUI declarations after the atomic swap (tui.tsx resolves ./dist, absent on a clean checkout)", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      scripts: Record<string, string>;
    };
    const build = pkg.scripts.build ?? "";
    const commitAt = build.indexOf("build-staging.mjs commit");
    expect(commitAt).toBeGreaterThanOrEqual(0);
    expect(build).toContain("npm run build:tui");
    expect(build.indexOf("npm run build:tui")).toBeGreaterThan(commitAt);
    // Pre-commit declaration emit breaks a clean checkout: tui.tsx imports
    // `./dist/...` and CI has no prior dist to resolve against (2026-12-13).
    expect(build).not.toContain("build:tui:staging");
    const tuiScript = pkg.scripts["build:tui"] ?? "";
    expect(tuiScript).toContain("tsconfig.tui.json");
    expect(tuiScript).toMatch(/--outDir dist(?:\s|$)/);
  });
});
