/**
 * DSH registration entry (companion): hookless translator + init-flow
 * registration for the DSH host. Importing this module registers the
 * sarif, semgrep-json, eslint-json, and tsc translators and the three
 * producer init flows with the core registries as a side effect (via
 * the shared registration module); the layer shape below
 * (`name`/`inject`/`apply`) is the minimum a DSH bundle entry
 * requires. No hooks, no tools, no host SDK import — the host passes
 * `ctx`, but registration needs nothing from it, so the context type
 * stays local (mirror of core's self-contained DSH adapter:
 * structural context, never a host import).
 */

import "../register.js";

export const name = "opencode-dev-framework-attribution-dsh";

export const inject = [] as const;

/** Minimal context shape: registration needs nothing from the host. */
export interface DshContext {
  [key: string]: unknown;
}

export function apply(_ctx: DshContext): () => void {
  return () => {};
}
