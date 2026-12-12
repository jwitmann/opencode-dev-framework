/**
 * opencode-dev-framework-attribution plugin entry point (plan 42).
 *
 * Hookless companion: importing the translators registers them with
 * the core registry as a side effect; the plugin itself declares no
 * hooks. List it AFTER `opencode-dev-framework` in the host plugin
 * list so registration lands before the gate runs at idle. A gate
 * attribution step running before this plugin evaluates fails closed
 * ("unknown findings format") — safe, but load order is the contract.
 */

import { Plugin } from "@opencode/plugin";

// Translator registration (plan 42 seam): side-effect imports — the
// composition root (this entry), not core, owns registration.
import "./scanners/eslint.js";
import "./scanners/sarif.js";
import "./scanners/semgrep.js";
import "./scanners/tsc.js";

export default Plugin.define({
  id: "opencode-dev-framework-attribution",
  setup() {},
});
