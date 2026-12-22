/**
 * Companion gate-time attribution evaluator (plan 48 slice 3): the
 * analysis bulk behind the core `AttributionEvaluator` port — run the
 * producer, translate via the core registry, blame through core's
 * runner, split into own/foreign/unattributable labels, and carry the
 * blame map along so the harness fold renders byte-identical rows.
 * Self-registers on import, like the scanner translators; `register.ts`
 * pulls it in so every host entry gets it with the translators.
 *
 * Behavior mirrors the retired core inline body closely: exit codes
 * 0 and 1 both carry findings, but any higher exit (fatal tool
 * failure — killed, misconfigured) fails closed as `AttributionError`
 * instead of parsing a partial stdout prefix as all-foreign (review
 * #11); a timed-out producer fails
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
import {
  normalizeProjectPath,
  splitCommand,
} from "opencode-dev-framework/dist/core/command-utils.js";
import { isAbortedSignal } from "opencode-dev-framework/dist/core/host.js";

const evaluator: AttributionEvaluator = {
  evaluate: async (input) => {
    let producerStdout = input.producerStdout;
    if (producerStdout === undefined) {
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
      if (producerResult.signal !== undefined) {
        // A killed producer lands on the synthesized exit code (`code ?? 1`),
        // which is also the producers' "findings present" code — so unlike a
        // fatal exit it would otherwise be attributed. Whatever it emitted
        // before dying is a partial feed, and attributing it could clear a
        // session finding that is really still there.
        throw new AttributionError(
          `Producer was killed by ${producerResult.signal} — refusing to attribute partial output`,
        );
      }
      if (producerResult.exitCode > 1) {
        // Partial stdout from a fatal run (killed, misconfigured)
        // must never read as a complete all-foreign feed.
        throw new AttributionError(
          `Producer exited with code ${producerResult.exitCode} — refusing to attribute partial output`,
        );
      }
      producerStdout = producerResult.stdout;
    }
    const translated = translateProducerOutput(producerStdout, input.format);
    // Findings partition (review #3): innermost-wins assigned this
    // entry a slice of the changed files; findings outside the
    // slice belong to a sibling entry (or no entry) and must not be
    // blamed or counted here — an unconditional root entry would
    // otherwise double-report a member's findings. An empty slice
    // (empty workspace parity) keeps the full feed.
    const slice = new Set(
      input.changedFiles.map((file) => normalizeProjectPath(file, input.directory)),
    );
    const findings =
      slice.size === 0
        ? translated
        : translated.filter((finding) =>
            slice.has(normalizeProjectPath(finding.path, input.directory)),
          );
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
