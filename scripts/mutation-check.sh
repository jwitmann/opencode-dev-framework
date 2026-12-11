#!/usr/bin/env bash
# Scoped pre-release mutation check (plan 36: mutation testing, adopted manual).
#
# Usage:
#   ./scripts/mutation-check.sh [base-ref]   (default: latest tag reachable from HEAD)
#
# Runs Stryker from a /tmp sandbox (package.json is never touched;
# reports also land in /tmp, never the repo) against src files changed
# since base-ref. Report-only: a human triages survivors into real test
# gaps vs equivalent/message noise.
# See "Scoped mutation check (pre-tag)" in docs/dev/releasing.md.
set -euo pipefail

cd "$(dirname "$0")/.."

BASE="${1:-$(git describe --tags --abbrev=0)}"
if ! git rev-parse --verify --quiet "$BASE" >/dev/null; then
  echo "Unknown base ref: $BASE (pass a tag or commit explicitly)" >&2
  exit 1
fi

# git diff runs unmasked so a real failure aborts (fail-closed); only the
# grep-no-match case (exit 1, empty result) is tolerated.
DIFF_OUTPUT="$(git diff --name-only "$BASE" -- packages)"
mapfile -t CHANGED < <(printf '%s\n' "$DIFF_OUTPUT" | grep '\.ts$' | grep -v '\.test\.ts$' || true)
if [ "${#CHANGED[@]}" -eq 0 ]; then
  echo "Nothing to mutate since $BASE."
  exit 0
fi

SANDBOX="/tmp/stryker-pkgs"
if [ ! -x "$SANDBOX/node_modules/.bin/stryker" ]; then
  echo "First run: installing the Stryker sandbox in $SANDBOX (repo untouched)..."
  mkdir -p "$SANDBOX"
  (cd "$SANDBOX" && npm init -y >/dev/null 2>&1 && npm install --no-audit --no-fund \
    @stryker-mutator/core@10.1.1 @stryker-mutator/vitest-runner@10.1.1 typescript@5.9.3)
fi

CONFIG_BASE="/tmp/stryker.release"
REPORT_BASE="/tmp/stryker.release"
mkdir -p "$REPORT_BASE"

# Tests assume the package directory as cwd (e.g. relative
# `src/...` reads), and each package owns its vitest run — so run
# Stryker once per affected package with cwd set to it. Running from
# the repo root breaks cwd-relative tests in the dry run, which fails
# the whole check (tooling failure, not product signal).
declare -A SEEN_PKGS=()
for f in "${CHANGED[@]}"; do
  # f looks like packages/<dir>/src/... — the workspace root is the
  # first two segments.
  pkgdir="$(echo "$f" | cut -d/ -f1-2)"
  if [[ -z "${SEEN_PKGS[$pkgdir]:-}" ]]; then
    SEEN_PKGS[$pkgdir]=1
    rel_files=()
    for g in "${CHANGED[@]}"; do
      if [[ "$g" == "$pkgdir/"* ]]; then
        rel_files+=("${g#$pkgdir/}")
      fi
    done
    pkgname="$(basename "$pkgdir")"
    echo "Mutating ${#rel_files[@]} file(s) in $pkgdir:"
    printf '  %s\n' "${rel_files[@]}"
    node -e '
const files = process.argv.slice(2);
process.stdout.write(JSON.stringify({
  "$schema": "https://stryker-mutator.io/schema/stryker-schema.json",
  mutate: files,
  testRunner: "vitest",
  reporters: ["clear-text", "json"],
  jsonReporter: { fileName: process.argv[1] },
  fileLogLevel: "off",
  coverageAnalysis: "all",
  // Tests whose fixtures live outside the package (repo-root examples/)
  // cannot run in the per-package sandbox — stryker mirrors only the
  // package dir. They still run in the full CI npm test; the loader they
  // pin (config.ts) keeps its mutation kill signal via config.test.ts
  // and config-reload.test.ts.
  ignorePatterns: ["tests/examples.test.ts"],
  timeoutMS: 180000,
  cleanTempDir: true,
}, null, 2));
' "$REPORT_BASE/$pkgname/mutation.json" "${rel_files[@]}" >"$CONFIG_BASE.$pkgname.json"
    mkdir -p "$REPORT_BASE/$pkgname"
    (cd "$pkgdir" && OPENCODE_DEV_FRAMEWORK_LOG_FILE="" "$SANDBOX/node_modules/.bin/stryker" run "$CONFIG_BASE.$pkgname.json")
  fi
done
