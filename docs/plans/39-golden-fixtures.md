# Plan 39 — fixture-blessed golden tests (Feature C)

Kind: detailed implementation plan (`APPROVED` gospel 2026-12-10 —
user-directed implementation order "C 1st" following the rev-2 review;
all findings applied. Follow exactly, justify deviations, confirm
material deviations first).

## 1. Goal

Pin the full text of the four rendering-shaped outputs whose shape is
the contract (skeleton, continuation blocks, trial rows, wizard brief)
in committed `.txt` fixtures. Any shape change — intended or not —
fails with a fixture diff; the diff is the review. Runner-native
mechanism, no new test framework.

## 2. Non-goals

- No change to behavioral tests: tripwires, lint-clean-markdown,
  semantic `toContain`s, counters-as-objects, all logic tests stay
  exactly as they are. Doubled guards (fragment + golden) are the
  default; a purely-redundant text fragment may be removed iff the
  golden fixture contains the asserted string verbatim
  (post-normalization) — entailment, not discretion. Structural
  assertions (counts, shapes, parsed objects) are never redundant and
  never go. Every removal is named in the review artifact with its
  entailing golden line.
- No `reviewerGateBrief` golden (input embeds the skeleton — would
  duplicate it), no `formatList`/`statusTemplates` golden (no shaping
  gap), no TUI coverage (Solid renderer, different test story), no
  bench changes (already golden via `--rebase`).
- No CI changes: `npm test` stays compare-only. Never add `-u` to CI.

## 3. New helper: `tests/snapshot.ts`

One thin wrapper (the single convention point):

```ts
export function expectGolden(actual: string, fixture: string): void
```

- `fixture` is relative to `tests/__snapshots__/` (e.g.
  `"review/skeleton-two-files.txt"`); the helper resolves it with the
  neighbor-idiom `dirname(fileURLToPath(import.meta.url))` + `join`
  (never `process.cwd()`), so paths hold regardless of invocation
  directory.
- Inputs are strings: renderers returning `string[]`
  (`formatTrialRun`, `formatWizardBrief`) are joined by the call site
  with `"\n"`; the helper owns the trailing newline only.
- Normalization before compare: replace every occurrence of
  `os.tmpdir()` with `<tmp>`; enforce exactly one trailing newline
  (append if missing, collapse multiples).
- Compare via `expect(normalized).toMatchFileSnapshot(absPath)`;
  `absPath` is resolved from the fixture root inside the helper — no
  caller path math.
- No update logic, no env reads: bless mode is stock `vitest -u`,
  never a second flag. CI safety is the runner's default (compare-only
  without `-u`).

## 4. Conversions (additive — existing its stay)

- `tests/review.test.ts`: `skeleton matches the golden two-file shape`,
  `skeleton matches the golden thirty-file shape` — render the same
  inputs as the neighboring fragment tests, `expectGolden` the full
  text.
- `tests/harness.test.ts` (`continuationMessage` describe): one golden
  `it` per reason (gate, review, preflight, weakened) rendering the
  same inputs as the existing fragment tests.
- `tests/installer.test.ts`: golden `formatTrialRun` pass row, fail
  row, empty set (hand-written `TrialRunResult` object literals with
  fixed `durationMs` — never live `trialRunDetectedCommands` output,
  whose measured durations would pin wall-clock text); golden
  `formatWizardBrief` for the literal unenforceable brief; golden
  wizard brief from the live `buildWizardBrief` case (its `trial` is
  empty so no durations render; tmpdir normalization is
  belt-and-braces).
- New files: `tests/__snapshots__/review/*.txt`,
  `tests/__snapshots__/harness/continuation-*.txt`,
  `tests/__snapshots__/installer/*.txt`. First run creates them;
  author reviews the created diff before commit (a passing creation run
  is not an approval — the diff is).

## 5. Bless flow (process, enforced by review not tooling)

Local: `npx vitest run -u <file>` regenerates; author reads the
fixture diff; the review artifact names every fixture diff; full
suite green after. CI: unchanged. New-output rule: no fixture is
committed without its first green compare run and a reviewed diff.

## 6. Verification (gospel acceptance)

1. Full suite green with fixtures in place; no existing assertion
   weakened or removed except entailment-licensed fragment removals
   (each named in the artifact with its golden line).
2. Demonstration: a deliberate one-word change to the skeleton
   template fails exactly the skeleton goldens; `vitest -u` re-blesses;
   the resulting diff shows only the intended lines; suite green after.
3. Empirical CI-safety check (observed 2026-12-10, recorded): a
   scratch `toMatchFileSnapshot` test creates its fixture and passes on
   first run (creation passes vacuously — hence the new-output rule);
   with the fixture deleted, `CI=true npx vitest run` FAILS (1 failed,
   does not recreate). Compare-only under CI confirmed on evidence; no
   `--ci` pin needed. Probe files removed after.
4. `lint:md` clean on touched docs; review battery (docs + tests:
   full battery — new helper module + converted tests are product-test
   code).

## 7. Residuals (accepted, stated)

- Bless-and-wave: `-u` without reading the diff rubber-stamps drift.
  Mitigated by small coverage (four areas, readable diffs) + the
  artifact-names-fixture-diffs rule. No tooling block — a `--ci`-style
  local guard would fight legitimate local use.
- Tmpdir normalization is prefix-based (`os.tmpdir()`); outputs
  embedding other volatile data (timestamps, measured durations, PIDs,
  macOS `/private` symlink prefixes) must not be golden-covered without
  extending the normalizer — a conversion that needs new normalization
  states it in the review artifact. Trial-row goldens pin fixed
  `durationMs` literals instead of scrubbing, to keep the normalizer
  minimal.
