import { Rpc } from "@opencode/plugin/rpc";

/** Plugin id shared by the server entry and the TUI companion. */
export const ODF_PLUGIN_ID = "opencode-dev-framework";

/**
 * Server→TUI notifications: the server entry registers this definition
 * and emits `toast` for interim command feedback; `tui.tsx` listens for
 * `rpc.<id>.toast` on the event stream and renders it. Plain JSON-schema
 * shapes (no Effect dependency) so both processes share this module.
 */
export const OdfNotifications = Rpc.define({
  id: ODF_PLUGIN_ID,
  methods: {},
  events: {
    toast: {
      schema: {
        type: "object",
        properties: {
          title: { type: "string" },
          message: { type: "string" },
          variant: { enum: ["info", "success", "warning", "error"] },
        },
        required: ["title", "message", "variant"],
      },
    },
  },
});

export type OdfToast = {
  readonly title: string;
  readonly message: string;
  readonly variant: "info" | "success" | "warning" | "error";
};

/** Wire event type for `rpc.<id>.toast`, shared so neither side hardcodes it. */
export const ODF_TOAST_EVENT = `rpc.${OdfNotifications.id}.toast`;
