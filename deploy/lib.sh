# Shared by deploy/release.sh and scripts/verify-live.sh (audit 2026-11-14, H1.3, H1.5): finding
# CI's push run of a commit, downloading and verifying its signed release artifact, and talking
# to Cloudflare (API, R2, the live site). Sourced, not run.
#
# Every outside program can be replaced, so tests/scripts/ can run both scripts with stand-ins
# and no network: CELARI_TEST_GH (gh), CELARI_TEST_CURL (curl, for the live site),
# CELARI_TEST_CF_API (a command that prints the JSON of one Cloudflare API path), CELARI_TEST_R2
# (a command that implements r2_s3 below), CELARI_TEST_NPM, CELARI_TEST_WRANGLER. See
# test_standins below: they are refused unless the run says it is a test.

REPO=Kubudak90/Zcash-wallet
CI_WORKFLOW=.github/workflows/ci.yml
R2_BUCKET=celari-app-wasm
# Cloudflare's limit for one static asset; larger files (the engine wasm) are served from R2.
STATIC_LIMIT=$((25 * 1024 * 1024))
EMPTY_SHA256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
# A Worker version id, as wrangler and the Cloudflare API print it.
VERSION_ID='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

die() {
  echo "error: $*" >&2
  exit 1
}

say() { printf '%s\n' "$*" >&2; }

# The stand-ins (review of the release pipeline, item 9). A release checked against a stand-in
# gh or deployed by a stand-in wrangler has checked and deployed nothing, so one that is set in
# a real run must never pass quietly: the names say what they are for (GH, CURL and NPM are
# names other tools and shells use), a run that has one set stops unless CELARI_TEST_STANDINS=1
# says it is a test, and then it says so in capitals. The old names are not read any more.
test_standins() {
  local t n set_ones=""
  for t in GH CURL CF_API R2 NPM WRANGLER; do
    n="CELARI_TEST_$t"
    [ -z "${!n:-}" ] || set_ones+=" $n"
  done
  [ -n "$set_ones" ] || return 0
  [ "${CELARI_TEST_STANDINS:-}" = 1 ] ||
    die "$(printf '%s' "$set_ones" | cut -c 2-) is set: a stand-in would replace a real tool. Unset it; only tests/scripts/ uses these (with CELARI_TEST_STANDINS=1)"
  say "#######################################################################"
  say "# WARNING: THIS IS A TEST RUN. Stand-ins replace the real tools:"
  say "#  $set_ones"
  say "# Nothing it reports is true of GitHub, Cloudflare or the live site."
  say "#######################################################################"
}
test_standins
GH="${CELARI_TEST_GH:-gh}"
CURL="${CELARI_TEST_CURL:-curl}"
NPM="${CELARI_TEST_NPM:-npm}"

# Limits for every request, so a stalled connection ends the run instead of hanging it (review
# item 10): seconds to connect, and for the whole transfer of an API answer or of a file (the
# engine wasm is about 60 MB).
CONNECT_TIMEOUT=20
API_MAX_TIME=120
FILE_MAX_TIME=1800

# curl_cfg <option> <value>: one line of a curl --config file. Secrets reach curl this way, on
# its standard input, never as arguments: those are readable by every user of the machine (ps)
# for as long as the request runs (review item 8).
curl_cfg() {
  local v="$2"
  case "$v" in *$'\n'* | *$'\r'*) die "a credential holds a line break" ;; esac
  v="${v//\\/\\\\}"
  v="${v//\"/\\\"}"
  printf '%s = "%s"\n' "$1" "$v"
}

# mapfile, and "${a[@]}" of an empty array under set -u: bash 4.4 or later (macOS ships 3.2).
need_bash44() {
  if [ "${BASH_VERSINFO[0]}" -lt 4 ] || { [ "${BASH_VERSINFO[0]}" -eq 4 ] && [ "${BASH_VERSINFO[1]}" -lt 4 ]; }; then
    die "needs bash 4.4 or later (this is $BASH_VERSION; on macOS: brew install bash, then run it with that bash)"
  fi
}

need_tools() {
  local t
  for t in "$@"; do command -v "$t" >/dev/null || die "$t not found"; done
}

if command -v sha256sum >/dev/null; then SHA256SUM=(sha256sum); else SHA256SUM=(shasum -a 256); fi

sha256_of() { "${SHA256SUM[@]}" <"$1" | cut -c 1-64; }

# The hash list CI writes for dist/ (and scripts/webzjs-vendor.sha256 for vendor/).
hash_list() { (cd "$1" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 -r "${SHA256SUM[@]}"); }

file_size() { wc -c <"$1" | tr -d ' '; }

hex_to_base64() { node -e 'process.stdout.write(Buffer.from(process.argv[1], "hex").toString("base64"))' -- "$1"; }

# gh must know `attestation verify --source-digest` (gh 2.6x and later). Its help is read to the
# end before it is searched: piped into grep -q, gh was killed (SIGPIPE) whenever grep had found
# the option and left before gh finished writing, and pipefail then made that "update gh" for a
# gh that is new enough (about one run in eight; it stopped the release of 2026-12-28 twice).
need_gh_attestation() {
  local text
  text="$("$GH" attestation verify --help 2>&1)" && [[ "$text" == *--source-digest* ]] ||
    die "this gh cannot check an attestation's source commit (attestation verify --source-digest); update gh"
}

# The jobs of ci.yml a release needs, by name: typecheck and tests, the from-source build with
# the mainnet smoke test, and the attestation. Not the engine dependency audit: a newly published
# RustSec advisory turns that job red with no change in the repository, and must not block
# shipping a fix (DECISIONS, D1-R16); it is reviewed on its own. Renaming one of these jobs in
# ci.yml makes releases refuse until this list follows.
RELEASE_JOBS=(
  "Typecheck, unit and UI tests"
  "Build WebZjs from source, production build, mainnet smoke test"
  "Attest the release hash list"
)

# release_jobs_passed <run id>: every job of RELEASE_JOBS concluded success in the run's
# latest attempt.
release_jobs_passed() {
  local jobs j
  jobs="$("$GH" api -X GET "repos/$REPO/actions/runs/$1/jobs" -f filter=latest -f per_page=100 \
    --jq '.jobs[] | [.name, .conclusion] | @tsv')" || return 1
  for j in "${RELEASE_JOBS[@]}"; do
    grep -q -x -F -- "$j"$'\t'"success" <<<"$jobs" || { say "run $1: job \"$j\" did not pass"; return 1; }
  done
}

# find_push_run <commit>: the id of CI's push run of <commit> on main in this repository whose
# release jobs all passed. Several (re-runs): the newest such run; all are printed.
find_push_run() {
  local commit="$1" lines line id event branch sha conclusion path repo created
  lines="$("$GH" api -X GET "repos/$REPO/actions/workflows/ci.yml/runs" \
    -f event=push -f branch=main -f head_sha="$commit" -f status=completed -f per_page=100 \
    --jq '.workflow_runs[] | [.id, .event, .head_branch, .head_sha, .conclusion, .path, .head_repository.full_name, .created_at] | @tsv')" ||
    die "could not list the CI runs of $commit"
  local ok=()
  while IFS=$'\t' read -r id event branch sha conclusion path repo created; do
    [ -n "$id" ] || continue
    if [[ "$id" =~ ^[0-9]+$ ]] && [ "$event" = push ] && [ "$branch" = main ] && [ "$sha" = "$commit" ] &&
      [ "$path" = "$CI_WORKFLOW" ] && [ "$repo" = "$REPO" ] && release_jobs_passed "$id"; then
      ok+=("$created"$'\t'"$id")
      [ "$conclusion" = success ] || say "run $id concluded $conclusion, but its release jobs passed (a job outside them failed, e.g. the advisory audit)"
    else
      say "not used: run $id ($event of $branch at $sha, $conclusion, $path, $repo)"
    fi
  done <<<"$lines"
  [ "${#ok[@]}" -gt 0 ] ||
    die "no push run of $commit on main ($CI_WORKFLOW in $REPO) whose jobs $(printf '"%s", ' "${RELEASE_JOBS[@]}" | sed 's/, $//') all passed; push it to main and wait for CI"
  if [ "${#ok[@]}" -gt 1 ]; then
    say "several push runs of $commit passed their release jobs; using the newest:"
    printf '  %s\n' "${ok[@]}" >&2
  fi
  printf '%s\n' "${ok[@]}" | LC_ALL=C sort -r | head -n 1 | cut -f 2
}

# download_release <run id> <dir>: the run's celari-release artifact, into <dir> (made here).
download_release() {
  "$GH" run download "$1" -R "$REPO" -n celari-release -D "$2" ||
    die "could not download celari-release of run $1. GitHub keeps an artifact for 90 days (and re-runs a run, gh run rerun $1 -R $REPO, for 30); after that the GitHub Release of the release's tag is the copy that lasts (deploy/release.sh makes it)"
}

# The copy of a release that lasts (review of the release pipeline, item 5). CI's artifact is
# gone after 90 days, so deploy/release.sh attaches the two things scripts/verify-live.sh needs
# to a GitHub Release of the release's signed tag:
RELEASE_LIST=celari-dist.sha256       # release/celari-dist.sha256 of the artifact, byte for byte
RELEASE_ARCHIVE=celari-dist.tar.gz    # its dist/
# Whoever can write to the repository can replace a release's assets, so neither is trusted as
# it comes: the signed tag's message records the list's SHA-256 (tag_list_sha) and the list
# must hash to it; the list must carry CI's attestation (verify_attestation), which GitHub
# keeps without a time limit; and the archive's dist/ must be exactly what the list says
# (check_release_tree).

# tag_list_sha <tag>: the SHA-256 of release/celari-dist.sha256 that the tag's message records,
# once and only once. Check the tag first (tag_signed).
tag_list_sha() {
  local sums
  sums="$(git -C "$ROOT" cat-file tag "refs/tags/$1" | sed -n 's/^release\/celari-dist\.sha256: \([0-9a-f]\{64\}\)$/\1/p')"
  [ "${#sums}" = 64 ] || return 1
  printf '%s\n' "$sums"
}

# pack_release <artifact dir> <assets dir>: the two assets, made from a checked artifact, and
# unpacked again to see that they give the same dist/.
pack_release() {
  local a="$1" out="$2"
  mkdir -p "$out"
  cp "$a/release/celari-dist.sha256" "$out/$RELEASE_LIST"
  # ustar and no AppleDouble entries: the same members whichever tar reads it.
  COPYFILE_DISABLE=1 tar --format=ustar -czf "$out/$RELEASE_ARCHIVE" -C "$a" dist || die "could not pack dist/"
  unpack_release "$out" "$out.check"
  hash_list "$out.check/dist" | cmp -s - "$out/$RELEASE_LIST" || die "$RELEASE_ARCHIVE does not unpack to the dist/ of the list"
  rm -rf "$out.check"
}

# publish_release <tag> <assets dir> <notes file>: pushes the tag and makes its GitHub Release
# with the two assets. --verify-tag: without it gh would make a missing tag itself, unsigned.
publish_release() {
  git -C "$ROOT" push --quiet origin "refs/tags/$1" || { say "git push origin $1 failed"; return 1; }
  "$GH" release create "$1" -R "$REPO" --verify-tag --title "$1" --notes-file "$3" "$2/$RELEASE_LIST" "$2/$RELEASE_ARCHIVE" >&2 ||
    { say "gh release create $1 failed"; return 1; }
}

# fetch_release <tag> <assets dir>: the two assets of the tag's GitHub Release; fails if there
# is no such release or it lacks one of them.
fetch_release() {
  "$GH" release download "$1" -R "$REPO" -p "$RELEASE_LIST" -p "$RELEASE_ARCHIVE" -D "$2" >/dev/null 2>&1 || return 1
  local f
  for f in "$2/$RELEASE_LIST" "$2/$RELEASE_ARCHIVE"; do
    [ -f "$f" ] && [ ! -L "$f" ] || return 1
  done
}

# unpack_release <assets dir> <artifact dir>: lays the assets out as CI's artifact is (dist/ and
# release/celari-dist.sha256), for check_release_tree. The archive is judged by its listing
# before anything is unpacked: regular files and directories under dist/ only, so nothing can
# land outside <artifact dir>, by a path or through a link.
unpack_release() {
  local assets="$1" a="$2" names kinds outside="" n
  names="$(tar -tzf "$assets/$RELEASE_ARCHIVE" 2>/dev/null)" &&
    kinds="$(tar -tvzf "$assets/$RELEASE_ARCHIVE" 2>/dev/null | cut -c 1 | LC_ALL=C sort -u | tr -d '\n')" ||
    die "$RELEASE_ARCHIVE of the release cannot be read"
  # A member is dist itself or below it, and no part of its path is "..".
  while IFS= read -r n; do
    case "/$n/" in
      */../*) outside+="$n"$'\n' ;;
      /dist/*) ;;
      *) outside+="$n"$'\n' ;;
    esac
  done <<<"$names"
  [ -n "$names" ] && [ -z "$outside" ] && [[ "$kinds" =~ ^[d-]+$ ]] ||
    die "$RELEASE_ARCHIVE of the release may hold only regular files and directories under dist/; it holds entry types '$kinds'$(printf '%s' "${outside:+ and: $outside}" | tr '\n' ' ' | cat -v)"
  mkdir -p "$a/release"
  tar -xzf "$assets/$RELEASE_ARCHIVE" -C "$a" || die "$RELEASE_ARCHIVE of the release could not be unpacked"
  cp "$assets/$RELEASE_LIST" "$a/release/celari-dist.sha256"
}

# verify_attestation <list file> <commit>: the list was signed by this repository's CI workflow,
# on GitHub's runners, for a push of <commit> to main.
verify_attestation() {
  "$GH" attestation verify "$1" -R "$REPO" \
    --signer-workflow "$REPO/$CI_WORKFLOW" \
    --source-ref refs/heads/main \
    --source-digest "$2" \
    --deny-self-hosted-runners ||
    die "the attestation of $(basename "$1") does not verify for $2 (signed by $REPO/$CI_WORKFLOW on refs/heads/main)"
}

# check_release_tree <artifact dir> <commit>: the artifact is exactly dist/ and
# release/celari-dist.sha256, and dist/ is what the (attested) list says; its wasm files are the
# commit's pinned engine, its CSP and _headers are the commit's.
check_release_tree() {
  local a="$1" commit="$2" odd top inner
  odd="$(find "$a" ! -type f ! -type d -exec ls -ldb -- {} + 2>&1)" || odd="${odd:-the artifact cannot be listed}"
  [ -z "$odd" ] || die "the artifact holds entries that are not regular files or directories: $(printf '%s' "$odd" | cat -v)"
  top="$(cd "$a" && find . -mindepth 1 -maxdepth 1 -print | LC_ALL=C sort)"
  inner="$(cd "$a" && find release -mindepth 1 -print 2>/dev/null)"
  [ "$top" = $'./dist\n./release' ] && [ "$inner" = release/celari-dist.sha256 ] && [ -d "$a/dist" ] ||
    die "the artifact must hold exactly dist/ and release/celari-dist.sha256; it holds: $(printf '%s\n%s\n' "$top" "$inner" | tr '\n' ' ' | cat -v)"
  hash_list "$a/dist" | cmp -s - "$a/release/celari-dist.sha256" ||
    die "dist/ does not match release/celari-dist.sha256: $(hash_list "$a/dist" | diff "$a/release/celari-dist.sha256" - | cat -v | head -n 20)"

  local pinned wasm sum
  pinned="$(git -C "$ROOT" show "$commit:scripts/webzjs-vendor.sha256")" || die "no scripts/webzjs-vendor.sha256 at $commit"
  # sed, not grep | cut: grep finding nothing would end the script (pipefail) before the message.
  wasm="$(sed -n 's/^\([0-9a-f]\{64\}\)  .*\.wasm$/\1/p' "$a/release/celari-dist.sha256")"
  [ -n "$wasm" ] || die "release/celari-dist.sha256 lists no .wasm"
  for sum in $wasm; do
    grep -q "^$sum  \./" <<<"$pinned" || die "a wasm of dist/ ($sum) is not in scripts/webzjs-vendor.sha256 at $commit"
  done

  local headers csp meta
  headers="$(git -C "$ROOT" show "$commit:public/_headers")" || die "no public/_headers at $commit"
  cmp -s <(printf '%s\n' "$headers") "$a/dist/_headers" || die "dist/_headers is not public/_headers of $commit"
  csp="$(sed -n 's/^  Content-Security-Policy: //p' <<<"$headers")"
  csp="${csp%; frame-ancestors \'none\'}"
  [ -n "$csp" ] || die "no Content-Security-Policy in public/_headers at $commit"
  meta="$(sed -n 's|.*<meta http-equiv="Content-Security-Policy" content="\([^"]*\)" />.*|\1|p' "$a/dist/index.html")"
  [ "$meta" = "$csp" ] || die "the CSP <meta> of dist/index.html is not the CSP of $commit"
}

# The Cloudflare API: cf_api <path> prints the JSON of GET /client/v4/<path>, and fails unless
# Cloudflare answered success.
cf_api() {
  local out
  if [ -n "${CELARI_TEST_CF_API:-}" ]; then
    out="$("$CELARI_TEST_CF_API" "$1")" || return 1
  else
    [ -n "${CLOUDFLARE_API_TOKEN:-}" ] || die "set CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID); see deploy/README.md"
    out="$(curl_cfg header "Authorization: Bearer $CLOUDFLARE_API_TOKEN" |
      curl --config - --proto =https --tlsv1.2 -sS --connect-timeout "$CONNECT_TIMEOUT" --max-time "$API_MAX_TIME" \
        "https://api.cloudflare.com/client/v4/$1")" || return 1
  fi
  jq -e '.success == true' >/dev/null <<<"$out" || { say "Cloudflare API $1: $(jq -c '.errors // .' <<<"$out" 2>/dev/null)"; return 1; }
  printf '%s\n' "$out"
}

# R2 through its S3 API, so an upload carries its SHA-256 (the Worker serves only objects with
# one; R2 computes none itself) and is a single PUT (multipart objects have none either):
#   r2 head <key>                 prints "<http status> <size> <x-amz-checksum-sha256, base64>"
#   r2 get <key> <file>
#   r2 put <key> <file> <sha256>  a single-part PUT with x-amz-checksum-sha256, only if the key is absent
r2() {
  if [ -n "${CELARI_TEST_R2:-}" ]; then "$CELARI_TEST_R2" "$@"; else r2_s3 "$@"; fi
}

# r2_curl <max seconds> <curl arguments>: a signed request; the key pair goes in on standard input.
r2_curl() {
  local max="$1"
  shift
  curl_cfg user "$R2_ACCESS_KEY_ID:$R2_SECRET_ACCESS_KEY" |
    curl --config - --proto =https --tlsv1.2 -sS --connect-timeout "$CONNECT_TIMEOUT" --max-time "$max" \
      --aws-sigv4 "aws:amz:auto:s3" "$@"
}

r2_s3() {
  local op="$1" key="$2" url hdr code v
  for v in CLOUDFLARE_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY; do
    [ -n "${!v:-}" ] || die "set $v (an R2 API token for $R2_BUCKET; see deploy/README.md)"
  done
  url="https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com/$R2_BUCKET/$key"
  case "$op" in
    head)
      hdr="$(mktemp)"
      code="$(r2_curl "$API_MAX_TIME" -I -H 'x-amz-checksum-mode: ENABLED' -H "x-amz-content-sha256: $EMPTY_SHA256" \
        -D "$hdr" -o /dev/null -w '%{http_code}' "$url")" || { rm -f "$hdr"; return 1; }
      printf '%s %s %s\n' "$code" \
        "$(tr -d '\r' <"$hdr" | sed -n 's/^[Cc]ontent-[Ll]ength: *//p' | tail -n 1)" \
        "$(tr -d '\r' <"$hdr" | sed -n 's/^[Xx]-[Aa]mz-[Cc]hecksum-[Ss][Hh][Aa]256: *//p' | tail -n 1)"
      rm -f "$hdr"
      ;;
    get)
      r2_curl "$FILE_MAX_TIME" -f -H "x-amz-content-sha256: $EMPTY_SHA256" -o "$3" "$url"
      ;;
    put)
      r2_curl "$FILE_MAX_TIME" -f -X PUT -H 'Content-Type: application/wasm' -H 'If-None-Match: *' \
        -H "x-amz-checksum-sha256: $(hex_to_base64 "$4")" -H "x-amz-content-sha256: $4" \
        --upload-file "$3" "$url" -o /dev/null
      ;;
    *) die "r2: unknown operation $op" ;;
  esac
}

# r2_check <key> <size> <sha256 hex> <scratch file>: "absent", or "ok" when the object is what
# the Worker checks (size and stored SHA-256) and its bytes hash the same; anything else stops.
r2_check() {
  local key="$1" size="$2" sha="$3" tmp="$4" head code have_size have_sum
  head="$(r2 head "$key")" || die "R2: could not read $key"
  read -r code have_size have_sum <<<"$head"
  case "$code" in
    404) echo absent; return 0 ;;
    200) ;;
    *) die "R2: HEAD $key answered $code" ;;
  esac
  [ "$have_size" = "$size" ] || die "R2: $key exists with $have_size bytes, not $size; refusing (an engine key is never overwritten)"
  [ -n "$have_sum" ] || die "R2: $key exists without a SHA-256 checksum, so the Worker would answer 503; refusing (it is never overwritten: give the engine a new name, or delete the object by hand after checking it)"
  [ "$have_sum" = "$(hex_to_base64 "$sha")" ] || die "R2: $key exists with another SHA-256 checksum; refusing"
  r2 get "$key" "$tmp" || die "R2: could not download $key"
  [ "$(sha256_of "$tmp")" = "$sha" ] || die "R2: the bytes of $key do not hash to $sha; refusing"
  rm -f "$tmp"
  echo ok
}

# http_get <url> <body file> <headers file> [header...]: one request to the live site, no
# redirect followed (a 3xx is an answer, never content); prints the status.
http_get() {
  local url="$1" body="$2" hdrs="$3" extra=() h
  shift 3
  for h in "$@"; do extra+=(-H "$h"); done
  "$CURL" --proto =https --tlsv1.2 -sS --connect-timeout "$CONNECT_TIMEOUT" --max-time "$FILE_MAX_TIME" --max-redirs 0 \
    "${extra[@]}" -D "$hdrs" -o "$body" -w '%{http_code}' "$url"
}

# header_value <headers file> <name>: the last value of a response header (case-insensitive).
header_value() {
  tr -d '\r' <"$1" | awk -v n="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')" '
    { i = index($0, ":"); if (i > 0 && tolower(substr($0, 1, i - 1)) == n) { v = substr($0, i + 1); sub(/^[ \t]+/, "", v); out = v } }
    END { if (out != "") print out }'
}

# live_version <worker name>: the id of the version that serves all of the Worker's traffic,
# or "split" during a gradual deployment (read-only).
live_version() {
  local deps
  deps="$(cf_api "accounts/${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID}/workers/scripts/$1/deployments")" || return 1
  jq -r '.result.deployments[0].versions // [] | if length == 1 and .[0].percentage == 100 then .[0].version_id else "split" end' <<<"$deps"
}

# live_config <expected.json> <origin> <scratch dir>: the live Worker's settings in the shape of
# config.mjs expectedConfig (read-only). From the API: compatibility date and flags, bindings,
# workers.dev and preview URLs, logpush, observability, custom domains and zone routes. From
# requests to the site: not_found_handling (a navigation to a path that does not exist) and
# whether html_handling redirects (/index.html). Also writes <scratch>/version (the deployed
# version id) and <scratch>/builds (the Workers Builds triggers: Git integration).
live_config() {
  local want="$1" origin="$2" s="$3" acc name settings sub domains zones routes z tag nf html code ctype
  acc="${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID}"
  name="$(jq -r .name "$want")"
  settings="$(cf_api "accounts/$acc/workers/scripts/$name/settings")" || die "could not read the settings of $name"
  sub="$(cf_api "accounts/$acc/workers/scripts/$name/subdomain")" || die "could not read the workers.dev setting of $name"
  domains="$(cf_api "accounts/$acc/workers/domains?service=$name")" || die "could not read the custom domains"
  routes="$(jq -c '[.result[]? | select(.service == $n) | "custom_domain \(.hostname)"]' --arg n "$name" <<<"$domains")"
  zones="$(cf_api "zones?account.id=$acc&per_page=50")" || die "could not list the zones"
  for z in $(jq -r '.result[]?.id' <<<"$zones"); do
    local zr
    zr="$(cf_api "zones/$z/workers/routes")" || die "could not read the Worker routes of zone $z"
    routes="$(jq -c --argjson have "$routes" --arg n "$name" '$have + [.result[]? | select(.script == $n) | "route \(.pattern)"]' <<<"$zr")"
  done

  live_version "$name" >"$s/version" || die "could not read the deployments of $name"
  [ "$(cat "$s/version")" != split ] || die "$name is in a gradual deployment (several versions); finish or roll it back first"

  tag="$(cf_api "accounts/$acc/workers/scripts" | jq -r --arg n "$name" '.result[]? | select(.id == $n) | .tag')" ||
    die "could not list the Worker scripts"
  if [ -n "$tag" ] && cf_api "accounts/$acc/builds/workers/$tag/triggers" >"$s/builds.json"; then
    jq -r '.result // [] | length' "$s/builds.json" >"$s/builds"
  else
    echo unknown >"$s/builds"
  fi

  code="$(http_get "$origin/.well-known/celari-preflight-$RANDOM$RANDOM" "$s/nf.body" "$s/nf.h" \
    'Sec-Fetch-Mode: navigate' 'Sec-Fetch-Dest: document')" || die "could not reach $origin"
  ctype="$(header_value "$s/nf.h" content-type)"
  case "$code" in
    200) nf=single-page-application ;;
    404) if [[ "$ctype" == text/html* ]]; then nf=404-page; else nf=none; fi ;;
    *) nf="unknown (HTTP $code)" ;;
  esac
  code="$(http_get "$origin/index.html" "$s/ix.body" "$s/ix.h" 'Sec-Fetch-Mode: navigate' 'Sec-Fetch-Dest: document')" ||
    die "could not reach $origin"
  case "$code" in
    200) html=none ;;
    307 | 308) if [ "$(header_value "$s/ix.h" location)" = / ]; then html=redirects; else html="unknown (HTTP $code to $(header_value "$s/ix.h" location))"; fi ;;
    *) html="unknown (HTTP $code)" ;;
  esac

  jq -n --arg name "$name" --argjson s "$settings" --argjson sub "$sub" --argjson routes "$routes" \
    --arg nf "$nf" --arg html "$html" '{
      name: $name,
      compatibility_date: $s.result.compatibility_date,
      compatibility_flags: ($s.result.compatibility_flags // [] | sort),
      bindings: ([$s.result.bindings[]? | "\(.type) \(.name)" + (if .bucket_name then " \(.bucket_name)" else "" end)] | sort),
      workers_dev: $sub.result.enabled,
      preview_urls: $sub.result.previews_enabled,
      logpush: ($s.result.logpush // false),
      observability: ($s.result.observability.enabled // false),
      routes: ($routes | sort),
      html_handling: $html,
      not_found_handling: $nf
    }'
}

# release_tags: the app-* tags reachable from origin/main, newest first (fetch them first:
# git fetch --tags origin main).
release_tags() {
  git -C "$ROOT" tag --merged origin/main --sort=-creatordate --list 'app-*'
}

# newest_release_tag: the newest of them, or nothing.
newest_release_tag() {
  release_tags | head -n 1
}

# main_signers <file>: .github/allowed_signers of origin/main, the keys that may sign release
# tags today (a key removed there no longer counts, whatever the checkout holds).
main_signers() {
  git -C "$ROOT" show origin/main:.github/allowed_signers >"$1" 2>/dev/null || : >"$1"
}

# tag_signed <tag> <allowed signers file>: <tag> is an annotated tag signed by a listed key,
# and the signed object carries this very name (a signed tag copied under another name, an old
# release presented as the newest, does not count).
tag_signed() {
  local tag="$1" signers="$2" oid
  oid="$(git -C "$ROOT" rev-parse -q --verify "refs/tags/$tag")" || return 1
  [ "$(git -C "$ROOT" cat-file -t "$oid")" = tag ] || return 1
  [ "$(git -C "$ROOT" cat-file tag "$oid" | sed -n -e '/^$/q' -e 's/^tag //p')" = "$tag" ] || return 1
  git -C "$ROOT" -c gpg.ssh.allowedSignersFile="$signers" verify-tag "$oid" >/dev/null 2>&1
}

# newest_signed_release_tag <allowed signers file>: the newest release tag that tag_signed
# accepts, or nothing; every newer tag it passes over is named.
newest_signed_release_tag() {
  local signers="$1" t
  while IFS= read -r t; do
    [ -n "$t" ] || continue
    if tag_signed "$t" "$signers"; then
      printf '%s\n' "$t"
      return 0
    fi
    say "ignoring tag $t: not signed, under this name, by a key in .github/allowed_signers of origin/main"
  done < <(release_tags)
}

# same_as <rev> <file>...: each file of the checkout is byte for byte the one of <rev>.
same_as() {
  local rev="$1" f
  shift
  for f in "$@"; do
    git -C "$ROOT" cat-file -e "$rev:$f" 2>/dev/null || return 1
    git -C "$ROOT" show "$rev:$f" | cmp -s - "$ROOT/$f" || return 1
  done
}
