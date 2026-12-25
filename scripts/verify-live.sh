#!/usr/bin/env bash
# Checks that https://app.celariwallet.com serves exactly CI's signed build of the last release
# (audit 2026-11-14, H1.5): every file of the signed hash list, byte for byte, and the headers.
#
#   scripts/verify-live.sh [--commit <sha>] [--origin <https://...>] [--no-release-ok]
#
# Without --commit it checks the newest app-* tag reachable from origin/main, which must be
# signed, under its own name, by a key in origin/main's .github/allowed_signers
# (deploy/release.sh makes these tags). With --commit it checks that commit of main, against
# its newest signed release tag if it has one.
#
# The build it compares the site with (deploy/lib.sh; review of the release pipeline, item 5):
# the hash list and dist/ attached to the GitHub Release of the tag, which last; or, when the
# tag has no such release (or the commit no tag), the celari-release artifact of CI's push run
# of the commit, which GitHub deletes after 90 days. Either way the list must hash to the
# SHA-256 the signed tag's message records, carry CI's attestation for the commit (nothing is
# fetched from the site unless it verifies), and describe dist/ exactly (the tree check).
# A release whose list does not hash to the tag's value is refused, not passed over.
#
# Then every listed file is fetched with no redirect followed (a
# 3xx is a failure, never content), at the URL Cloudflare's html_handling serves it under
# (wrangler.toml of the commit: 404.html is /404), and hashed; _headers is not served and is
# skipped. The headers of /, of one script and of each engine wasm must carry every header
# public/_headers gives them. Scripts, styles and the page may name no hashed asset that is not
# in the list. security.txt must be listed; its Expires warns 30 days ahead and fails once past.
#
# After a rollback this reports a mismatch with the newest tag until --commit names the commit
# that is live; that is intended. Exit status 0 only if everything matches.
#
# --no-release-ok (the weekly run gives it): while origin/main has no app-* tag at all there is
# no release to compare the site with; that is said (a notice in GitHub Actions) and the status
# is 0. Once a release exists, "no release yet" means its tags are gone: find out why.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=deploy/lib.sh
. "$ROOT/deploy/lib.sh"
need_bash44
need_tools git jq node

commit_arg="" origin="https://app.celariwallet.com" no_release_ok=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --commit) commit_arg="${2:?--commit needs a commit}"; shift ;;
    --origin) origin="${2:?--origin needs a URL}"; shift ;;
    --no-release-ok) no_release_ok=1 ;;
    *) echo "usage: scripts/verify-live.sh [--commit <sha>] [--origin <https://...>] [--no-release-ok]" >&2; exit 2 ;;
  esac
  shift
done
[[ "$origin" =~ ^https://[A-Za-z0-9.-]+$ ]] || die "--origin must be https://<host>"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0
fail() {
  printf 'FAIL  %s\n' "$*" | cat -v
  failures=$((failures + 1))
}
warn() {
  printf 'WARN  %s\n' "$*" | cat -v
  if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::warning title=verify-live::$*"; fi
}

git -C "$ROOT" fetch --quiet --tags origin main || die "git fetch origin main failed"
# The scripts that run are this checkout's (review item 19). CI checks out main; elsewhere, say
# when they are not the reviewed ones.
same_as origin/main scripts/verify-live.sh deploy/lib.sh deploy/cloudflare/config.mjs ||
  warn "scripts/verify-live.sh, deploy/lib.sh or deploy/cloudflare/config.mjs of this checkout is not origin/main's: this result is that of unreviewed scripts (git diff origin/main -- scripts/verify-live.sh deploy/)"
main_signers "$work/signers"
tag=""
if [ -n "$commit_arg" ]; then
  commit="$(git -C "$ROOT" rev-parse --verify --quiet "$commit_arg^{commit}")" || die "$commit_arg is not a commit"
  git -C "$ROOT" merge-base --is-ancestor "$commit" origin/main || die "$commit is not on origin/main"
  # Its newest signed release tag, if it was released.
  while IFS= read -r t; do
    if [ "$(git -C "$ROOT" rev-parse "$t^{commit}")" = "$commit" ] && tag_signed "$t" "$work/signers"; then
      tag="$t"
      break
    fi
  done < <(release_tags)
  if [ -n "$tag" ]; then
    echo "commit $commit (--commit; signed tag $tag)"
  else
    echo "commit $commit (--commit; it has no signed release tag, so only CI's artifact and attestation speak for the build)"
  fi
else
  tag="$(newest_release_tag)"
  if [ -z "$tag" ]; then
    [ "$no_release_ok" = 1 ] || die "no app-* release tag on origin/main yet; name the live commit with --commit"
    echo "no release yet: origin/main has no app-* tag, so there is no signed release to compare $origin with. Nothing was checked."
    if [ -n "${GITHUB_ACTIONS:-}" ]; then
      echo "::notice title=verify-live::No release yet: origin/main has no app-* tag, nothing was checked. After the first release this means its tags are gone."
      [ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "No release yet: \`main\` has no \`app-*\` tag, so nothing was checked. After the first release this means its tags are gone." >>"$GITHUB_STEP_SUMMARY"
    fi
    exit 0
  fi
  tag_signed "$tag" "$work/signers" ||
    die "release tag $tag is not signed, under this name, by a key in .github/allowed_signers of origin/main"
  commit="$(git -C "$ROOT" rev-parse "$tag^{commit}")"
  echo "commit $commit (signed tag $tag)"
fi

need_gh_attestation
list="$work/a/release/celari-dist.sha256"
list_sha=""
if [ -n "$tag" ]; then
  list_sha="$(tag_list_sha "$tag")" ||
    die "the message of the signed tag $tag does not record the SHA-256 of release/celari-dist.sha256 (one line), so no list can be checked against it"
fi
if [ -n "$tag" ] && fetch_release "$tag" "$work/assets"; then
  build="GitHub Release $tag"
  got="$(sha256_of "$work/assets/$RELEASE_LIST")"
  [ "$got" = "$list_sha" ] ||
    die "$RELEASE_LIST of the $build hashes to $got; the signed tag records $list_sha. The release's assets are not the ones that were released"
  need_tools tar
  unpack_release "$work/assets" "$work/a"
else
  [ -z "$tag" ] || echo "the GitHub Release of $tag has no $RELEASE_LIST and $RELEASE_ARCHIVE: using CI's artifact, which is deleted after 90 days (deploy/release.sh --publish $tag makes the release)"
  run="$(find_push_run "$commit")"
  build="CI run $run"
  download_release "$run" "$work/a"
  [ -f "$list" ] && [ ! -L "$list" ] || die "the artifact has no release/celari-dist.sha256"
  got="$(sha256_of "$list")"
  [ -z "$list_sha" ] || [ "$got" = "$list_sha" ] ||
    die "release/celari-dist.sha256 of $build hashes to $got; the signed tag $tag records $list_sha. This is not the build that was released"
fi
verify_attestation "$list" "$commit"
check_release_tree "$work/a" "$commit"
echo "$build: the signed list verifies and matches its dist/ ($(wc -l <"$list" | tr -d ' ') files)"

html_handling=auto-trailing-slash
if git -C "$ROOT" show "$commit:deploy/cloudflare/wrangler.toml" >"$work/wrangler.toml" 2>/dev/null; then
  html_handling="$(node "$ROOT/deploy/cloudflare/config.mjs" html-handling "$work/wrangler.toml")" ||
    die "wrangler.toml at $commit cannot be read"
  [ -n "$html_handling" ] || die "no html_handling from wrangler.toml at $commit"
fi

# url_path <listed path without ./>: where Cloudflare serves it.
url_path() {
  local p="/$1"
  case "$p" in
    /index.html) echo / ;;
    */index.html) case "$html_handling" in none) echo "$p" ;; drop-trailing-slash) echo "${p%/index.html}" ;; *) echo "${p%index.html}" ;; esac ;;
    *.html) case "$html_handling" in none) echo "$p" ;; force-trailing-slash) echo "${p%.html}/" ;; *) echo "${p%.html}" ;; esac ;;
    *) echo "$p" ;;
  esac
}

## Every listed file, byte for byte.
mkdir -p "$work/h"
js_path="" engines=()
while IFS= read -r line; do
  sum="${line:0:64}" rel="${line:68}"
  [ "$rel" = _headers ] && continue
  u="$(url_path "$rel")"
  hf="$work/h/$(printf '%s' "$u" | tr -c 'A-Za-z0-9' '_')"
  if ! code="$(http_get "$origin$u" "$work/body" "$hf")"; then
    fail "$u: no answer"
    continue
  fi
  if [ "$code" != 200 ]; then
    fail "$u ($rel): HTTP $code $(header_value "$hf" location)"
    continue
  fi
  got="$(sha256_of "$work/body")"
  [ "$got" = "$sum" ] || fail "$u ($rel): serves $got, the signed list says $sum"
  [[ -z "$js_path" && "$rel" == assets/*.js ]] && js_path="$u"
  [ "$(file_size "$work/a/dist/$rel")" -gt "$STATIC_LIMIT" ] && engines+=("$u")
done <"$list"

## Headers: every header public/_headers gives the path (the Worker sends the same for engines).
# expected_headers <url path>: "Name: value" lines of the blocks of dist/_headers that match it.
expected_headers() {
  awk -v p="$1" '
    /^#/ || /^[ \t]*$/ { next }
    /^[^ \t]/ { pat = $0; sub(/[ \t]+$/, "", pat); on = (pat ~ /\*$/) ? (index(p, substr(pat, 1, length(pat) - 1)) == 1) : (p == pat); next }
    on { sub(/^[ \t]+/, ""); print }' "$work/a/dist/_headers"
}
for u in / ${js_path:+"$js_path"} "${engines[@]}"; do
  hf="$work/h/$(printf '%s' "$u" | tr -c 'A-Za-z0-9' '_')"
  [ -f "$hf" ] || { fail "$u: not fetched, so its headers were not checked"; continue; }
  while IFS= read -r h; do
    name="${h%%:*}" want="${h#*: }"
    have="$(header_value "$hf" "$name")"
    [ "$have" = "$want" ] || fail "$u: $name is '${have:-<missing>}', public/_headers says '$want'"
  done < <(expected_headers "$u")
done
[ -n "$js_path" ] || fail "no script under assets/ in the list"
[ "${#engines[@]}" -gt 0 ] || fail "no engine (a file over 25 MiB) in the list"

## Hashed asset names the page, scripts and styles refer to must all be listed.
grep -E '^[0-9a-f]{64}  \./assets/' "$list" | cut -c 69- | sed 's|^assets/||' | LC_ALL=C sort -u >"$work/listed"
while IFS= read -r ref; do
  name="${ref##*/}"
  grep -q -x -F -- "$name" "$work/listed" || fail "a file of the build refers to $ref, which is not in the signed list"
done < <(cd "$work/a/dist" && find . -type f \( -name '*.html' -o -name '*.js' -o -name '*.css' \) -print0 |
  xargs -0 grep -h -o -E '[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(js|mjs|css|wasm|woff2?)\b' | LC_ALL=C sort -u)

## security.txt (RFC 9116).
if grep -q -E '^[0-9a-f]{64}  \./\.well-known/security\.txt$' "$list"; then
  expires="$(tr -d '\r' <"$work/a/dist/.well-known/security.txt" | sed -n 's/^Expires: *//p' | head -n 1)"
  if [ -z "$expires" ]; then
    fail "security.txt has no Expires"
  else
    exp_s="$(node -e 'const t = Date.parse(process.argv[1]); process.stdout.write(Number.isNaN(t) ? "" : String(Math.floor(t / 1000)))' -- "$expires")"
    now_s="$(date -u +%s)"
    if [ -z "$exp_s" ]; then
      fail "security.txt Expires is not a date: $expires"
    elif [ "$exp_s" -le "$now_s" ]; then
      fail "security.txt expired on $expires"
    elif [ "$exp_s" -le $((now_s + 30 * 86400)) ]; then
      warn "security.txt expires on $expires, within 30 days: renew it (public/.well-known/security.txt) and release"
    fi
  fi
else
  fail "the signed list has no .well-known/security.txt"
fi

if [ "$failures" -gt 0 ]; then
  echo "$failures check(s) failed: $origin does not serve the signed build of $commit"
  exit 1
fi
echo "ok: $origin serves the signed build of $commit ($build), headers included"
