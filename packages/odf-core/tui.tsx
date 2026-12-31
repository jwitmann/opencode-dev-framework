/** @jsxImportSource @opentui/solid */

import { resolve } from "node:path";
import { Plugin } from "@opencode/plugin/tui";
import { ODF_TOAST_EVENT, type OdfToast } from "./dist/adapters/opencode/notifications.js";
import {
  type BaselineAction,
  changeProfile,
  parseBaselineArgs,
  runBaselineCommand,
  verifyGate,
} from "./dist/core/commands.js";
import { loadConfig } from "./dist/core/config.js";
import { renderConfigStatus, renderHelp, renderRuntimeStatus } from "./dist/core/format-status.js";
import { runCommand } from "./dist/core/host.js";
import { readRuntimeStatus } from "./dist/core/runtime-status.js";
import type { Profile } from "./dist/core/types.js";

const PROFILES: Profile[] = ["off", "advisory", "standard", "strict"];

function parseOdfToast(value: unknown): OdfToast | null {
  if (value === null || typeof value !== "object") return null;
  if (!("title" in value) || typeof value.title !== "string") return null;
  if (!("message" in value) || typeof value.message !== "string") return null;
  if (!("variant" in value) || !isOdfToastVariant(value.variant)) return null;
  return { title: value.title, message: value.message, variant: value.variant };
}

function isOdfToastVariant(value: unknown): value is OdfToast["variant"] {
  return value === "info" || value === "success" || value === "warning" || value === "error";
}

export default Plugin.define({
  id: "opencode-dev-framework",
  setup(ctx) {
    const cleanups: Array<() => void> = [];
    const cleanup = () => {
      for (const dispose of cleanups) dispose();
    };

    const getDirectory = (): string => {
      const loc = ctx.location as unknown as { directory?: string } | undefined;
      if (loc?.directory) return loc.directory;
      try {
        const def = (
          ctx.data as unknown as { location: { default: () => { directory: string } | undefined } }
        ).location.default();
        if (def?.directory) return def.directory;
      } catch {
        // ignore
      }
      return process.cwd();
    };

    // Server→TUI toasts (`rpc.<id>.toast`, emitted by long server
    // commands as interim feedback). Guarded: hosts without an event
    // stream run the commands with no interim feedback, unchanged.
    // `ctx.data` is passed raw by the host (not in `owned`), so return
    // cleanup unsubscribing `data.listen` ourselves on deactivate/hot-reload.
    try {
      const data = ctx.data as unknown as {
        listen?: (
          handler: (event: {
            details: { type: string; data: unknown; location?: { directory?: unknown } };
          }) => void,
        ) => (() => void) | undefined;
      };
      if (typeof data.listen === "function") {
        const unsubscribe = data.listen((event) => {
          if (event.details.type !== ODF_TOAST_EVENT) return;
          // RPC events fan out across all server locations; scope toasts to ours
          // with the same exact resolved-Location match the server adapter uses.
          const eventDir = event.details.location?.directory;
          if (typeof eventDir === "string" && eventDir !== "") {
            if (resolve(eventDir) !== resolve(getDirectory())) return;
          }
          const toast = parseOdfToast(event.details.data);
          if (toast === null) return;
          ctx.ui.toast.show({ ...toast, duration: 10_000 });
        });
        if (typeof unsubscribe === "function") cleanups.push(unsubscribe);
      }
    } catch {
      // No event stream — toasts unavailable, commands still work.
    }

    const register = () => {
      try {
        (ctx as unknown as { keymap?: { layer: (fn: () => unknown) => void } }).keymap?.layer?.(
          () => ({
            mode: "global",
            commands: [
              {
                id: "df-status",
                title: "dev-framework status",
                description: "Show the current dev-framework configuration",
                group: "dev-framework",
                palette: true,
                slash: { name: "df-status" },
                run: () => {
                  const dir = getDirectory();
                  const config = loadConfig(dir);
                  // The dialog title already carries the heading; drop the
                  // duplicated first line from the shared text renderer.
                  const message = renderConfigStatus(config).split("\n").slice(2).join("\n");
                  const shown = ctx.ui.dialog.alert({
                    title: "opencode-dev-framework status",
                    message,
                  });
                  // Presentation is core-owned (alert takes no layout opts);
                  // large+centered is the available lever for long content.
                  ctx.ui.dialog.set({ size: "large", centered: true });
                  void shown;
                },
              },
              {
                id: "df-help",
                title: "dev-framework help",
                description: "List available dev-framework commands",
                slash: { name: "df-help" },
                group: "dev-framework",
                palette: true,
                run: () => {
                  void ctx.ui.dialog.alert({
                    title: "dev-framework commands",
                    // The dialog title already carries the heading; drop the
                    // duplicated first line from the shared text renderer.
                    message: renderHelp().split("\n").slice(2).join("\n"),
                  });
                },
              },
              {
                id: "df-profile",
                title: "dev-framework profile",
                description: "Change the active dev-framework profile",
                group: "dev-framework",
                palette: true,
                slash: { name: "df-profile", arguments: true },
                run: async (input?: string) => {
                  const dir = getDirectory();
                  const raw = (input ?? "").trim();
                  const arg = raw === "df-profile" ? "" : raw;
                  if (arg && (PROFILES as string[]).includes(arg)) {
                    const message = await changeProfile(dir, arg as Profile);
                    ctx.ui.toast.show({ message, variant: "success" });
                    return;
                  }
                  if (arg) {
                    ctx.ui.toast.show({
                      message: `Usage: /df-profile <${PROFILES.join("|")}>`,
                      variant: "warning",
                    });
                    return;
                  }
                  const selected = await ctx.ui.dialog.select({
                    title: "dev-framework profile",
                    options: PROFILES.map((p) => ({ title: p, value: p })),
                  });
                  if (selected) {
                    const message = await changeProfile(dir, selected as Profile);
                    ctx.ui.toast.show({ message, variant: "success" });
                  }
                },
              },
              {
                id: "df-runtime",
                title: "dev-framework runtime",
                description: "Show plugin version and live hook/gate runtime state",
                group: "dev-framework",
                palette: true,
                slash: { name: "df-runtime" },
                run: async () => {
                  const dir = getDirectory();
                  const snapshot = await readRuntimeStatus(dir);
                  const shown = ctx.ui.dialog.alert({
                    title: "dev-framework runtime",
                    // The dialog title already carries the heading; drop the
                    // duplicated first line from the shared text renderer.
                    message: renderRuntimeStatus(snapshot).split("\n").slice(2).join("\n"),
                  });
                  ctx.ui.dialog.set({ size: "large", centered: true });
                  await shown;
                },
              },
              {
                id: "df-verify",
                title: "dev-framework verify",
                description: "Run the dev-framework completion gate",
                group: "dev-framework",
                palette: true,
                slash: { name: "df-verify" },
                run: async () => {
                  const dir = getDirectory();
                  const config = loadConfig(dir);
                  const { summary, report } = await verifyGate(runCommand, dir, config);
                  const shown = ctx.ui.dialog.alert({
                    title: report.ok ? "dev-framework gate passed" : "dev-framework gate failed",
                    message: summary,
                  });
                  ctx.ui.dialog.set({ size: "large", centered: true });
                  await shown;
                  ctx.ui.toast.show({ message: summary, variant: report.ok ? "success" : "error" });
                },
              },
              {
                id: "df-baseline",
                title: "dev-framework baseline",
                description: "Print, write, or prune the failure baseline",
                group: "dev-framework",
                palette: true,
                slash: { name: "df-baseline", arguments: true },
                run: async (input?: string) => {
                  const dir = getDirectory();
                  let action: BaselineAction;
                  try {
                    action = parseBaselineArgs(input ?? "");
                  } catch (error) {
                    ctx.ui.toast.show({ message: (error as Error).message, variant: "warning" });
                    return;
                  }
                  const result = await runBaselineCommand({
                    directory: dir,
                    run: runCommand,
                    action,
                  });
                  if (action === "print" && !result.isError) {
                    const shown = ctx.ui.dialog.alert({
                      title: "dev-framework baseline",
                      message: result.text,
                    });
                    ctx.ui.dialog.set({ size: "large", centered: true });
                    await shown;
                    return;
                  }
                  ctx.ui.toast.show({
                    message: result.text,
                    variant: result.isError ? "error" : "success",
                  });
                },
              },
            ],
          }),
        );
      } catch (e) {
        try {
          console.warn("[opencode-dev-framework:tui] keymap registration failed:", String(e));
        } catch {
          // console may be unavailable in this host; keymap failure stays silent.
        }
      }
    };

    try {
      const slot = (
        ctx.ui as unknown as { slot?: (claim: { append: string; render: () => unknown }) => void }
      ).slot;
      if (typeof slot === "function") {
        slot({
          append: "app",
          render() {
            register();
            return null as unknown as null;
          },
        });
        return cleanup;
      }
    } catch {
      // ignore, fallback below
    }

    register();
    return cleanup;
  },
});
