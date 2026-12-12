/**
 * Pi registration entry (companion): hookless translator + init-flow
 * registration for the Pi host. Importing this module registers the
 * sarif, semgrep-json, eslint-json, and tsc translators and the three
 * producer init flows with the core registries as a side effect (via
 * the shared registration module); the default export is the extension
 * factory Pi calls with its API. Registration needs nothing from the
 * API, so the factory ignores it — the parameter exists only to
 * satisfy the factory shape (mirror of the OpenCode entry: hookless
 * companion, import does the work).
 */

import "../register.js";

/** Minimal API shape: registration needs nothing from the host. */
export interface PiApi {
  [key: string]: unknown;
}

export default function (_pi: PiApi): void {}
