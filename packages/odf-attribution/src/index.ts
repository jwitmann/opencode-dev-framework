/**
 * opencode-dev-framework-attribution plugin entry point (plan 42,
 * plan 48 slice 2).
 *
 * Hookless companion: importing the registration module registers the
 * finding translators and the producer init flows with the core
 * registries as a side effect; the plugin itself declares no hooks.
 * Companion-first in the host plugin list remains the convention, but
 * command registration no longer depends on it (plan 53): adapters
 * resolve flows at invoke time, long after every plugin has loaded,
 * so a companion that loads after core still yields working
 * `/df-init-*` commands.
 */

import { Plugin } from "@opencode/plugin";

// All side-effect registrations live in `./register.js` (host-free) so
// DSH/Pi hosts can load registrations without the OpenCode entry.
import "./register.js";

export default Plugin.define({
  id: "opencode-dev-framework-attribution",
  setup() {},
});
