/**
 * Companion gate-time attribution evaluator (plan 48 slice 3): the
 * analysis bulk behind the core `AttributionEvaluator` port — run the
 * producer, translate via the core registry, blame through core's
 * runner, split into own/foreign/unattributable labels, and carry the
 * blame map along so the harness fold renders byte-identical rows.
 * Self-registers on import, like the scanner translators; `register.ts`
 * pulls it in so every host entry gets it with the translators.
 *
 * Behavior mirrors the retired core inline body closely: exit code is
 * ignored (0 and 1 both carry findings); a timed-out producer fails
 * closed; translation/blame failures propagate as `AttributionError`
 * (the harness blocks on the gate's merits); unknown errors propagate.
 * With one deliberate edge: a producer run reporting `cancelled`
 * without an aborted signal surfaces as `AttributionError` (block)
 * where the inline body returned cancelled — hosts abort the signal
 * when they cancel, and the harness's post-evaluate signal check still
 * converts a real abort to cancelled. Recorded, not hidden.
 */

import {
  AttributionError,
  type AttributionEvaluator,
  blameFindings,
  registerAttributionEvaluator,
  splitFindingsLabeled,
  translateProducerOutput,
} from "opencode-dev-framework/dist/core/attribution.js";
import { splitCommand } from "opencode-dev-framework/dist/core/command-utils.js";
import { isAbortedSignal } from "opencode-dev-framework/dist/core/host.js";

const evaluator: AttributionEvaluator = {
  evaluate: async (input) => {
    const producerResult = await input.run(splitCommand(input.producer), {
      cwd: input.directory,
      timeout: input.timeout,
      signal: input.signal,
    });
    if (producerResult.cancelled === true || isAbortedSignal(input.signal)) {
      throw new AttributionError("Producer run was cancelled");
    }
    if (producerResult.timedOut) {
      // Parsing partial output could under-report and wrongly clear a
      // session finding — that skip is what keeps this fail-closed.
      throw new AttributionError("Producer timed out");
    }
    const findings = translateProducerOutput(producerResult.stdout, input.format);
    const blamed = await blameFindings(
      input.run,
      input.directory,
      findings,
      input.timeout,
      input.signal,
    );
    const { own, foreign, unattributable } = splitFindingsLabeled(
      findings,
      blamed.blame,
      blamed.raced,
      Math.floor(input.sessionStartedAt / 1000),
    );
    return { own, foreign, unattributable, blame: blamed.blame, raced: blamed.raced };
  },
};

registerAttributionEvaluator(evaluator);
