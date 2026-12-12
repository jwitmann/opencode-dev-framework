/**
 * opencode-dev-framework-attribution plugin entry point (plan 42,
 * plan 48 slice 2).
 *
 * Hookless companion: importing the registration module registers the
 * finding translators and the producer init flows with the core
 * registries as a side effect; the plugin itself declares no hooks.
 * List it BEFORE `opencode-dev-framework` in the host plugin list so
 * registration lands before adapter setup runs at load and the gate
 * runs at idle. A gate attribution step running before this plugin
 * evaluates fails closed ("unknown findings format") — safe, but
 * companion-first is the contract.
 */

import { Plugin } from "@opencode/plugin";

// All side-effect registrations live in `./register.js` (host-free) so
// DSH/Pi hosts can load registrations without the OpenCode entry.
import "./register.js";

export default Plugin.define({
  id: "opencode-dev-framework-attribution",
  setup() {},
});
