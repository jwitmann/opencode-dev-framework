#!/usr/bin/env bash
# Release script for the opencode-dev-framework monorepo (plan 42).
#
# Usage:
#   ./scripts/release.sh [package] [patch|minor|major]
#
# Package defaults to `core` (`opencode-dev-framework`); `attribution`
# releases `opencode-dev-framework-attribution`. The bump type defaults to
# `patch`.
#
# What it does:
#   1. Runs the full validation suite for the target package (check,
#      lint:md, lint:dup, typecheck, test, build) plus the root gates.
#   2. Bumps the target package version via `npm version --workspace`.
#   3. Core releases also move the companion's `opencode-dev-framework`
#      dependency floor to the new core version (policy: the companion
#      range tracks core releases so it never goes stale).
#   4. Generates the package's changelog section (root CHANGELOG.md for
#      core; packages/odf-attribution/CHANGELOG.md, scoped to companion
#      commits, for the companion).
#   5. Commits and creates a git tag (`v*` for core, `odf-attribution-v*`
#      for the companion — the tag namespace CI publishes from).
#   6. Prints the push command (does NOT push automatically).
set -euo pipefail

PKG="${1:-core}"
if [[ "$PKG" == "core" || "$PKG" == "opencode-dev-framework" ]]; then
  WS="opencode-dev-framework"
  DIR="packages/odf-core"
  TAG_PREFIX="v"
elif [[ "$PKG" == "attribution" || "$PKG" == "opencode-dev-framework-attribution" ]]; then
  WS="opencode-dev-framework-attribution"
  DIR="packages/odf-attribution"
  TAG_PREFIX="odf-attribution-v"
else
  # First arg is the bump type; package defaults to core.
  WS="opencode-dev-framework"
  DIR="packages/odf-core"
  TAG_PREFIX="v"
  set -- "core" "$@"
  PKG="$1"
fi

BUMP="${2:-patch}"

if [[ "$BUMP" != "patch" && "$BUMP" != "minor" && "$BUMP" != "major" ]]; then
  echo "Usage: $0 [core|attribution] [patch|minor|major]"
  exit 1
fi

cd "$(dirname "$0")/.."

if [ -n "$(git status --porcelain)" ]; then
  echo "Working tree dirty — commit or stash unrelated changes, then re-run." >&2
  exit 1
fi

echo "==> Running validation for $WS..."
npm run check --workspace "$WS"
npm run lint:md --workspace "$WS"
npm run lint:dup --workspace "$WS"
npm run typecheck --workspace "$WS"
npm run test --workspace "$WS"
npm run build --workspace "$WS"
if [[ "$WS" == "opencode-dev-framework" ]]; then
  # CI gates core releases on the bench; run it here against the fresh dist
  # so a fixture drift fails before the tag, not after the push.
  npm run bench --workspace "$WS" -- --no-build
fi

echo ""
echo "==> Running root gates (whole-repo check, markdown, duplication)..."
npm run check
npm run lint:md
npm run lint:dup

echo ""
echo "==> Bumping version ($BUMP)..."
npm version --no-git-tag-version --workspace "$WS" "$BUMP"

NEW_VERSION=$(node -p "require('./$DIR/package.json').version")
TAG="$TAG_PREFIX$NEW_VERSION"

if [[ "$WS" == "opencode-dev-framework" ]]; then
  echo ""
  echo "==> Tracking core release in the companion dependency floor..."
  node -e "
    const fs = require('node:fs');
    const path = 'packages/odf-attribution/package.json';
    const pkg = JSON.parse(fs.readFileSync(path, 'utf8'));
    pkg.dependencies['opencode-dev-framework'] = '^$NEW_VERSION';
    fs.writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n');
  "

  # The floor edit above bypasses npm, leaving package-lock.json stale
  # (v1.20.0 shipped ^1.19.0 in the lock against ^1.20.0 in package.json).
  # Re-sync the lock before committing so `npm ci` stays honest.
  echo ""
  echo "==> Re-syncing package-lock.json with the new floor..."
  npm install --package-lock-only

  echo ""
  echo "==> Generating changelog..."
  PREV_TAG=$(git describe --tags --abbrev=0 --match 'v[0-9]*')
  ./scripts/changelog.sh "$PREV_TAG" "v$NEW_VERSION"
else
  echo ""
  echo "==> Generating changelog..."
  PREV_TAG=$(git describe --tags --abbrev=0 --match 'odf-attribution-v[0-9]*')
  ./scripts/changelog.sh --file "$DIR/CHANGELOG.md" --path "$DIR" "$PREV_TAG" "$TAG"
fi

echo ""
echo "==> Committing and tagging..."
if [[ "$WS" == "opencode-dev-framework" ]]; then
  git add "$DIR/package.json" packages/odf-attribution/package.json package-lock.json CHANGELOG.md
  git commit -m "Release $TAG"
else
  git add "$DIR/package.json" "$DIR/CHANGELOG.md" package-lock.json
  git commit -m "Release $TAG"
fi
git tag -a "$TAG" -m "Release $TAG"

echo ""
echo "==> Done! Current version: $NEW_VERSION"
echo ""
echo "To publish, push the tag:"
echo "  git push origin main --tags"
echo ""
echo "CI will publish $WS to npm automatically and attach this version's"
echo "CHANGELOG section as the GitHub release notes."
