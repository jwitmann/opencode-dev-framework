#!/usr/bin/env bash
# Changelog generator for opencode-dev-framework.
#
# Single source of truth, published twice: CHANGELOG.md ships in the repo
# (and the npm tarball), and CI uses the version's section as the GitHub
# release body. Bash-native, no dependencies, fully offline.
#
# Usage:
#   ./scripts/changelog.sh [--file <path>] [--path <dir>] <prev-ref> <label> [date]
#     Prepend a section headed `## [<label>]` to <file> (default CHANGELOG.md)
#     covering <prev-ref>..HEAD. With --path, only commits touching <dir>
#     are included. Release commits ("Release v*" / "Release
#     odf-attribution-v*") are excluded; the release commit itself is created
#     after generation, so it never appears.
#   ./scripts/changelog.sh --backfill [--file <path>] [--path <dir>] [--tag-regex <re>]
#     Rewrite <file> from scratch for every tag matching <re> (default
#     '^v1\.', newest first), using each tag's date. Idempotent.
set -euo pipefail

cd "$(dirname "$0")/.."

CHANGELOG_FILE="CHANGELOG.md"
PATHSPEC=""
TAG_REGEX='^v1\.'
BACKFILL=0
while [[ "${1:-}" == --* ]]; do
  case "$1" in
    --file) CHANGELOG_FILE="$2"; shift 2 ;;
    --path) PATHSPEC="$2"; shift 2 ;;
    --tag-regex) TAG_REGEX="$2"; shift 2 ;;
    --backfill) BACKFILL=1; shift ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

REPO_URL="https://github.com/jwitmann/opencode-dev-framework"

section_for() {
  local prev="$1" range_end="$2" version="$3" date="$4"
  local feats="" fixes="" docs="" other=""
  local -a log_args=(log --reverse --format='%H %s' "${prev}..${range_end}")
  if [ -n "${5:-}" ]; then log_args+=(-- "$5"); fi

  while IFS= read -r line; do
    local hash="${line%% *}"
    local subject="${line#* }"
    # Some historical subjects embed literal \n sequences — keep the head.
    subject="${subject%%\\n*}"
    case "$subject" in
      Release\ v*|Release\ odf-attribution-v*) continue ;;
    esac
    local type="${subject%%:*}"
    # Conventional-commit scopes and breaking-change markers are not part
    # of the bucket key: `feat(attribution)!: ...` buckets as `feat`.
    # (Without this, every scoped commit landed in "Other".)
    type="${type%%(*}"
    type="${type%!}"
    local rest="${subject#*: }"
    [ "$rest" = "$subject" ] && rest="$subject"
    local entry="- ${rest} ([\`${hash:0:7}\`](${REPO_URL}/commit/${hash}))"
    case "$type" in
      feat) feats+="${entry}"$'\n' ;;
      fix) fixes+="${entry}"$'\n' ;;
      docs) docs+="${entry}"$'\n' ;;
      *) other+="${entry}"$'\n' ;;
    esac
  done < <(git "${log_args[@]}")

  {
    echo "## [${version}] - ${date}"
    echo ""
    if [ -n "$feats" ]; then echo "### Features"; echo ""; printf '%s' "$feats"; echo ""; fi
    if [ -n "$fixes" ]; then echo "### Fixes"; echo ""; printf '%s' "$fixes"; echo ""; fi
    if [ -n "$docs" ]; then echo "### Documentation"; echo ""; printf '%s' "$docs"; echo ""; fi
    if [ -n "$other" ]; then echo "### Other"; echo ""; printf '%s' "$other"; echo ""; fi
  }
}

write_header() {
  {
    echo "# Changelog"
    echo ""
    echo "<!-- markdownlint-disable MD024 --><!-- repeated bucket headings -->"
    echo ""
    echo "Generated from conventional commits (\`scripts/changelog.sh\`)."
    echo "Single source: CI publishes each version's section as the GitHub"
    echo "release notes, so this file and the release page never diverge."
    echo ""
  }
}

# Collapse accidental blank runs (buckets, section joints) and strip
# trailing blank lines — generated file only, no fenced blocks to protect.
normalize() {
  awk 'BEGIN{blanks=0} /^$/{blanks++; if (blanks<=1) print; next} {blanks=0; print}' "$1" > "$1.tmp"
  printf '%s\n' "$(cat "$1.tmp")" > "$1"
  rm -f "$1.tmp"
}

if [ "$BACKFILL" = 1 ]; then
  # A typo'd or too-narrow regex yields no tags at all; saying so beats
  # reporting every section as un-tagged.
  regex_rc=0
  printf '\n' | grep -qE "$TAG_REGEX" || regex_rc=$?
  if [ "$regex_rc" -eq 2 ]; then
    echo "Invalid --tag-regex '${TAG_REGEX}'." >&2
    exit 1
  fi
  mapfile -t tags < <(git tag --sort=-v:refname | grep -E "$TAG_REGEX" || true)
  if [ "${#tags[@]}" -eq 0 ]; then
    echo "No tags matched '${TAG_REGEX}' — refusing to rewrite $CHANGELOG_FILE from an empty tag list." >&2
    exit 1
  fi
  # Backfill rewrites the file from the tag list alone, so any section
  # without a matching tag (v1.5.1 was released without a tag; a hand-added
  # `Unreleased` heading also qualifies) is silently deleted. Refuse rather
  # than lose release notes; dropping a section has to be a deliberate edit.
  mapfile -t labels < <(grep -oE '^## \[[^]]+\]' "$CHANGELOG_FILE" 2>/dev/null |
    sed -E 's/^## \[(.*)\]$/\1/' || true)
  missing=()
  for label in "${labels[@]}"; do
    found=0
    for tag in "${tags[@]}"; do
      if [ "$tag" = "$label" ]; then found=1; break; fi
    done
    if [ "$found" = 0 ]; then missing+=("$label"); fi
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "Refusing to backfill $CHANGELOG_FILE: these sections would be dropped (no matching tag):" >&2
    printf '  %s\n' "${missing[@]}" >&2
    echo "A tag is a release record, never minted to satisfy this script: the release owner restores it or the section goes deliberately." >&2
    echo "Tags considered: '${TAG_REGEX}' (override with --tag-regex)." >&2
    exit 1
  fi
  {
    write_header
    for idx in "${!tags[@]}"; do
      tag="${tags[idx]}"
      if [ "$idx" -eq $((${#tags[@]} - 1)) ]; then
        # Oldest tag: no predecessor in range, seed instead of an empty section.
        echo "## [${tag}] - $(git log -1 --format=%cs "$tag")"
        echo ""
        echo "Initial stable release line."
        echo ""
        continue
      fi
      prev="${tags[idx+1]}"
      section_for "$prev" "$tag" "$tag" "$(git log -1 --format=%cs "$tag")" "$PATHSPEC"
    done
  } > "$CHANGELOG_FILE"
  normalize "$CHANGELOG_FILE"
  echo "Backfilled $CHANGELOG_FILE (${#tags[@]} versions)."
  exit 0
fi

if [ $# -lt 2 ]; then
  echo "Usage: $0 [--file <path>] [--path <dir>] <prev-ref> <label> [date]" >&2
  exit 1
fi

tmp="$(mktemp)"
section_for "$1" "HEAD" "$2" "${3:-$(date +%F)}" "$PATHSPEC" > "$tmp"
{
  write_header
  cat "$tmp"
  if [ -f "$CHANGELOG_FILE" ]; then
    awk '/^## \[/{on=1} on' "$CHANGELOG_FILE" || true
  fi
} > "$CHANGELOG_FILE.new"
normalize "$CHANGELOG_FILE.new"
mv "$CHANGELOG_FILE.new" "$CHANGELOG_FILE"
rm -f "$tmp"
echo "Prepended $2 section to $CHANGELOG_FILE."
