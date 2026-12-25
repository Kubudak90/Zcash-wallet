#!/usr/bin/env bash
# Checks that every git commit the engine build pins is on a branch or tag of the upstream
# repository it names (audit 2026-11-14, L15). A pin is reviewed against upstream; a commit
# that exists only in a fork's network (GitHub serves any commit of a fork under the parent's
# name), or on a branch that was force-pushed away, is not what the review saw.
#
# The pins: WEBZJS_REPO and WEBZJS_COMMIT in scripts/build-webzjs.sh, and every
# `source = "git+..."` line of engine/webzjs.Cargo.lock and engine/zcash_client_memory/Cargo.lock,
# whatever its query (?rev=, ?branch=, ?tag= or none): cargo builds the commit after '#'.
# A line it cannot parse, or a host other than github.com, fails the check.
#
# For each (repository, commit) the default branch is tried first, then every branch and
# every tag (gh api --paginate); the commit passes once a compare `<ref>...<commit>` says
# identical or behind, i.e. the commit is in the ref's history. A compare that fails (404,
# network) counts as "not on this ref", so the check fails closed.
#
# Usage: scripts/check-pins.sh
# Needs gh with a token (GH_TOKEN in CI; contents: read is enough for public repositories).
# Runs with bash 3.2 too (macOS). Exit status 0 only if every pin passes, 1 if one does not,
# 2 on a usage error.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The stand-in for gh that scripts/test-check-pins.sh uses. Named so that nothing sets it by
# accident, refused unless the run says it is a test, and announced (review of the release
# pipeline, item 9; it was GH, which replaced gh in any run that happened to have it set).
GH=gh
if [ -n "${CELARI_TEST_GH:-}" ]; then
  if [ "${CELARI_TEST_STANDINS:-}" != 1 ]; then
    echo "error: CELARI_TEST_GH is set: a stand-in would replace gh. Unset it; only scripts/test-check-pins.sh uses it (with CELARI_TEST_STANDINS=1)" >&2
    exit 2
  fi
  echo "WARNING: THIS IS A TEST RUN: $CELARI_TEST_GH stands in for gh. Nothing it reports is true of GitHub." >&2
  GH="$CELARI_TEST_GH"
fi
BUILD_SCRIPT="$ROOT/scripts/build-webzjs.sh"
LOCKFILES=("$ROOT/engine/webzjs.Cargo.lock" "$ROOT/engine/zcash_client_memory/Cargo.lock")

[ "$#" -eq 0 ] || { echo "usage: scripts/check-pins.sh" >&2; exit 2; }

status=0
pins=()

# "owner/repo sha" from an https://github.com/<owner>/<repo>[.git] URL and a full commit id.
add_pin() {
  local where="$1" url="$2" sha="$3" re='^https://github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)$'
  url="${url%/}"
  url="${url%.git}"
  # The commit first: a second =~ would overwrite BASH_REMATCH.
  if [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]] || [[ ! "$url" =~ $re ]]; then
    printf 'error: %s: not a github.com repository with a full commit: %s %s\n' "$where" "$url" "$sha" | cat -v >&2
    status=1
    return
  fi
  pins+=("${BASH_REMATCH[1]}/${BASH_REMATCH[2]} $sha")
}

repo="$(sed -n 's/^WEBZJS_REPO="\(.*\)"$/\1/p' "$BUILD_SCRIPT")"
commit="$(sed -n 's/^WEBZJS_COMMIT="\(.*\)"$/\1/p' "$BUILD_SCRIPT")"
if [ -z "$repo" ] || [ -z "$commit" ] || [ "$(wc -l <<<"$repo")" -ne 1 ] || [ "$(wc -l <<<"$commit")" -ne 1 ]; then
  echo "error: scripts/build-webzjs.sh must set WEBZJS_REPO and WEBZJS_COMMIT once each" >&2
  exit 1
fi
add_pin scripts/build-webzjs.sh "$repo" "$commit"

for lock in "${LOCKFILES[@]}"; do
  [ -f "$lock" ] || { echo "error: ${lock#"$ROOT/"} not found" >&2; exit 1; }
  n=0
  while IFS= read -r line; do
    n=$((n + 1))
    case "$line" in
      'source = "git+'*) ;;
      *) continue ;;
    esac
    # source = "git+<url>[?<query>]#<commit>"
    if [[ "$line" =~ ^source\ =\ \"git\+([^?#\"]+)(\?[^#\"]*)?#([^\"]*)\"$ ]]; then
      add_pin "${lock#"$ROOT/"}:$n" "${BASH_REMATCH[1]}" "${BASH_REMATCH[3]}"
    else
      printf 'error: %s:%d: cannot parse %s\n' "${lock#"$ROOT/"}" "$n" "$line" | cat -v >&2
      status=1
    fi
  done <"$lock"
done

# Percent-encodes a ref for a URL path; '/' stays, as GitHub's compare takes branch names
# with slashes (ec2/bundler) as they are.
urlref() {
  local s="$1" out="" c i
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in
      [A-Za-z0-9._/-]) out+="$c" ;;
      *) out+="$(printf '%%%02X' "'$c")" ;;
    esac
  done
  printf '%s' "$out"
}

# 0 if `sha` is in the history of `ref` of `repo` (compare status identical or behind).
on_ref() {
  local repo="$1" ref="$2" sha="$3" st
  st="$("$GH" api "repos/$repo/compare/$(urlref "$ref")...$sha" --jq .status 2>/dev/null)" || return 1
  [ "$st" = identical ] || [ "$st" = behind ]
}

# Each pin once. A read loop, not mapfile: that is bash 4 (review item 21).
unique=()
while IFS= read -r pin; do
  if [ -n "$pin" ]; then unique+=("$pin"); fi
done < <(printf '%s\n' ${pins[@]+"${pins[@]}"} | LC_ALL=C sort -u)
for pin in ${unique[@]+"${unique[@]}"}; do
  repo="${pin% *}"
  sha="${pin#* }"
  found=""
  if default="$("$GH" api "repos/$repo" --jq .default_branch 2>/dev/null)" && [ -n "$default" ] &&
    on_ref "$repo" "$default" "$sha"; then
    found="branch $default (default)"
  else
    while IFS= read -r ref; do
      [ -n "$ref" ] && [ "$ref" != "$default" ] || continue
      if on_ref "$repo" "$ref" "$sha"; then found="branch $ref"; break; fi
    done < <("$GH" api --paginate "repos/$repo/branches" --jq '.[].name' 2>/dev/null || true)
    if [ -z "$found" ]; then
      while IFS= read -r ref; do
        [ -n "$ref" ] || continue
        if on_ref "$repo" "$ref" "$sha"; then found="tag $ref"; break; fi
      done < <("$GH" api --paginate "repos/$repo/tags" --jq '.[].name' 2>/dev/null || true)
    fi
  fi
  if [ -n "$found" ]; then
    printf 'ok      %s %s is on %s\n' "$repo" "$sha" "$found" | cat -v
  else
    printf 'error:  %s %s is on no branch or tag of %s (or GitHub could not be asked)\n' "$repo" "$sha" "$repo" | cat -v >&2
    status=1
  fi
done
exit "$status"
