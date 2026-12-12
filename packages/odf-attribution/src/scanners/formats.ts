/**
 * Producer `format` keys (plan 48 slice 2): the four translator-registry
 * keys the companion owns, in a side-effect-free module. Scanner
 * modules (which register translators on import) and init flows (which
 * must import the keys WITHOUT registering translators — the
 * translator-absent precheck is only reachable when the flow import
 * stays registration-free) both import from here; scanner modules
 * re-export for their existing consumers.
 */

/** SARIF interchange translator key (reference producer: `semgrep --sarif`). */
export const SARIF_FORMAT = "sarif";

/** Semgrep JSON translator key (`semgrep --json` shape). */
export const SEMGREP_JSON_FORMAT = "semgrep-json";

/** ESLint JSON-formatter translator key. */
export const ESLINT_JSON_FORMAT = "eslint-json";

/** tsc translator key (one finding per `path(line,col)` diagnostic). */
export const TSC_FORMAT = "tsc";
