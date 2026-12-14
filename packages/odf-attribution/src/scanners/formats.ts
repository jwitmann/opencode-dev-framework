/**
 * Producer `format` keys (plan 48 slice 2): the translator-registry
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

/**
 * Opt-in sanitized SARIF variant (plan 50): same mapping and strictness
 * as `sarif`, but snippet/message evidence is dropped — the message is
 * a synthesized pointer and no rule URL is carried.
 */
export const SARIF_SANITIZED_FORMAT = "sarif-sanitized";

/**
 * Opt-in sanitized Semgrep JSON variant (plan 50): same mapping and
 * strictness as `semgrep-json`, but `extra.lines`/`extra.message`
 * evidence is dropped in favor of a synthesized pointer message.
 */
export const SEMGREP_JSON_SANITIZED_FORMAT = "semgrep-json-sanitized";

/** ESLint JSON-formatter translator key. */
export const ESLINT_JSON_FORMAT = "eslint-json";

/** tsc translator key (one finding per `path(line,col)` diagnostic). */
export const TSC_FORMAT = "tsc";
