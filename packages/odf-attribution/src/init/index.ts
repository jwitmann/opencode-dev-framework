/**
 * Companion programmatic entry (plan 48 slice 2): the `run*Init`
 * entry points `bin/df` runs in-process. Re-exports the producer run
 * functions so the CLI keeps calling the same bodies the in-session
 * flows run — one home for the behavior on every surface. Importing this module registers the
 * whole companion (flows plus translators) as a side effect via the
 * registration module below — the CLI runs outside the host plugin
 * loader, so it needs everything registered, not just the flows.
 */

import "../register.js";

export type {
  AttributionInitOutcome,
  AttributionRefreshResult,
} from "./attribution-init.js";
export { runEslintInit } from "./eslint-init.js";
export { MANUAL_VALUE_FLAGS, parseManualInitArgTokens, runManualInit } from "./manual-init.js";
export type { SemgrepInitOutcome } from "./semgrep-init.js";
export { runSemgrepInit } from "./semgrep-init.js";
export { runTscInit } from "./tsc-init.js";
