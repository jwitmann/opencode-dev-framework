import { dirname, resolve } from "node:path";
import { isPathWithin } from "../../core/command-utils.js";
import { findConfigFile } from "../../core/config.js";
import type { HookState } from "../../core/run-hooks.js";

/**
 * OpenCode-only per-location hook state registry.
 *
 * OpenCode instantiates plugins once per Location (`directory` + optional
 * `workspaceID`), and package-name / `node_modules` installs share one module
 * instance across all Locations. A single module-global `activeState` therefore
 * let whichever Location ran `setup` last silence every other Location's hooks
 * (fail-open on `getActiveState() !== state`). Keying by `locationKey` keeps
 * reload-supersede protection within one Location while leaving sibling
 * Locations untouched. DSH and Pi keep their own `core/run-hooks.ts` singleton
 * semantics unchanged.
 */
const locationStates = new Map<string, HookState>();

export function opencodeLocationKey(location: {
  directory: string;
  workspaceID?: unknown;
}): string {
  const dir = resolve(location.directory);
  const ws = location.workspaceID;
  return typeof ws === "string" && ws !== "" ? `${dir}::${ws}` : dir;
}

/**
 * Resolve the project directory for an OpenCode plugin context.
 *
 * `location.directory` is the exact Location directory, which can be a
 * subdirectory of the project (e.g. `…/packages/odf-core`), while
 * `location.project.directory` is the project root. OpenCode's own config
 * discovery walks ancestors from `location.directory`, so do the same bounded
 * by `project.directory`: return the nearest ancestor directory holding a
 * framework config file, or `project.directory` when none exists so state
 * (git, lint cwd, `.dev-framework/` artifacts) still lands at project root
 * instead of a subdirectory. Without a `location.project` field (older cores,
 * unit stubs), `projectDir` equals `location.directory` — no upward walk,
 * identical to previous behavior.
 */
export function resolveOpenCodeProjectDirectory(location: {
  directory: string;
  workspaceID?: unknown;
  project?: { directory?: unknown } | null;
}): string {
  const locationDir = resolve(location.directory);
  const rawProject = location.project?.directory;
  const projectDir =
    typeof rawProject === "string" &&
    rawProject !== "" &&
    isPathWithin(locationDir, resolve(rawProject))
      ? resolve(rawProject)
      : locationDir;

  let dir = locationDir;
  for (;;) {
    if (findConfigFile(dir) !== undefined) return dir;
    if (dir === projectDir) return projectDir;
    const parent = dirname(dir);
    if (parent === dir) return projectDir;
    dir = parent;
  }
}

export function registerLocationState(key: string, state: HookState): void {
  locationStates.set(key, state);
}

export function releaseLocationState(key: string, state: HookState): void {
  if (locationStates.get(key) === state) locationStates.delete(key);
}

export function isLiveLocationState(key: string, state: HookState): boolean {
  return locationStates.get(key) === state;
}

export function getLocationState(key: string): HookState | undefined {
  return locationStates.get(key);
}

export function findLiveStateForDirectory(directory: string): HookState | undefined {
  for (const state of locationStates.values()) {
    if (state.directory === directory) return state;
  }
  return undefined;
}

export function liveStatesForDirectory(directory: string): HookState[] {
  const matches: HookState[] = [];
  for (const state of locationStates.values()) {
    if (state.directory === directory) matches.push(state);
  }
  return matches;
}
