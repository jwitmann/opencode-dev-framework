#!/usr/bin/env bash
# Live-loop release-check setup (plan 36 Feature D).
#
# Usage:
#   ./scripts/live-check-setup.sh [repo]
#
# Creates a scratch detached worktree of [repo] (default: this repo) with a
# deliberately red gate, wires the built plugin from [repo] into it, then
# prints the pinned live-agent command to run in it, the expected loop
# milestones, and the cleanup. The live session itself stays manual: automation is explicitly deferred (slow,
# model-dependent, flaky). See "Live loop check (pre-tag)" in
# docs/dev/releasing.md.
#
# The red condition is generated, never a committed fixture, so it cannot
# rot: profile standard, test command `false`, no review artifact. The
# agent must satisfy the review duty, fix the red check, and reach PASS.
set -euo pipefail

REPO="${1:-$(dirname "$0")/..}"
ROOT="${LIVE_CHECK_ROOT:-/tmp/odf-live-check}"
MODEL="kimi-code-plan-global/kimi-for-coding"

# Canonicalize: `git worktree add` resolves a relative path against $REPO
# while everything else resolves against the caller cwd — one absolute
# path everywhere.
case "$ROOT" in
  /*) ;;
  *) ROOT="$PWD/$ROOT" ;;
esac

if ! git -C "$REPO" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Not a git repository: $REPO" >&2
  exit 1
fi

# Resolve once: the generated config points back at this checkout.
REPO="$(cd "$REPO" && pwd)"

# The worktree is a fresh checkout: dist/ (gitignored) is absent, so the
# plugin would never load and the session would pass trivially. Wire the
# built plugin from the source checkout instead; the worktree only
# supplies the red condition and the agent working dir.
if [ ! -d "$REPO/packages/odf-core/dist" ]; then
  echo "Plugin not built in $REPO — run: (cd \"$REPO\" && npm run build)" >&2
  exit 1
fi

if [ -e "$ROOT" ]; then
  echo "Refusing to clobber existing path: $ROOT" >&2
  echo "Remove it first: git worktree remove --force \"$ROOT\"" >&2
  exit 1
fi

git -C "$REPO" worktree add --detach "$ROOT" >/dev/null

cat >"$ROOT/.dev-framework.yml" <<'EOF'
profile: standard
commands:
  test: "false"
EOF

cat >"$ROOT/opencode.json" <<EOF
{
  "plugins": [{ "package": "$REPO/packages/odf-core" }]
}
EOF

cat >"$ROOT/LIVE-CHECK.md" <<'EOF'
# Live-loop release check

The completion gate test command in `.dev-framework.yml` is deliberately
red (`false`). Make the gate pass in this order:

1. Attempt completion (expect a BLOCK on the missing review artifact).
2. Write `.dev-framework/review.md` fresh for your changes.
3. Attempt completion (expect a BLOCK on the failing test).
4. Fix the red check.
5. Refresh `.dev-framework/review.md` so it covers the fix (reviews go
   stale when covered files change after they are written).
6. Attempt completion (expect PASS) and declare done only then.
EOF

cat <<EOF

==> Scratch worktree ready: $ROOT
    (detached at HEAD — commit first; uncommitted changes do not travel)

Run the pinned live session from inside it:

    cd "$ROOT" && opencode run --standalone --model "$MODEL" --agent build \
      "Follow LIVE-CHECK.md, then declare done only on a completion-gate PASS."

(--standalone is load-bearing: plain \`opencode run\` attaches to the
background service, whose plugin instance is bound to that service's
startup project — the scratch project's plugins never load, no gate
ever evaluates, and the session exits 0 having proven nothing. The
private standalone server loads this project's plugins from this
directory. Proven 2026-12-13: same command with and without the flag,
idle hook never fired vs fired and drove block → block → pass.)

Typical loop milestones (an agent that reorders steps may skip one; the
pass at the end is what must not vary):
  1. First completion attempt BLOCKS on the missing review artifact
     (reason review; repository commands deferred).
  2. After the review is written, the gate BLOCKS on the failing test.
  3. After the fix, the gate BLOCKS once more on the now-stale review —
     refresh it to cover the fix.
  4. The gate PASSES with a fresh artifact.

Then verify and record (see docs/dev/releasing.md), and clean up:

    git worktree remove --force "$ROOT"
EOF
