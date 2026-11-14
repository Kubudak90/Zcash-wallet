#!/usr/bin/env bash
# Checks scripts/verify-live.sh (audit 2026-11-14, H1.5; reviewer R9) in a throwaway repository,
# with a stand-in gh and a stand-in curl that plays the live site from a directory the way
# Cloudflare's static assets do (auto-trailing-slash: /404.html answers 307 to /404). No network.
# Needs bash >= 4.4, git, jq, node, ssh-keygen.
#
# Usage: tests/scripts/test-verify-live.sh     (exit status 0 only if every case passes)
set -uo pipefail
# No case reads the terminal: a stand-in that waited for input would hang the run.
exec </dev/null

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
passed=0
failed=0
export GIT_CONFIG_NOSYSTEM=1 HOME="$tmp/home"
mkdir -p "$HOME" "$tmp/bin"
git config --global init.defaultBranch main
git config --global user.name t
git config --global user.email t@example.invalid
if ! command -v sha256sum >/dev/null; then
  printf '#!/bin/sh\nexec shasum -a 256 "$@"\n' >"$tmp/bin/sha256sum"
  chmod +x "$tmp/bin/sha256sum"
fi
export PATH="$tmp/bin:$PATH"

# gh: tests/scripts/fake-gh.sh, shared with test-release.sh.
cp "$ROOT/tests/scripts/fake-gh.sh" "$tmp/bin/fake-gh"

# The live site: files under $FAKE/live, every response with $FAKE/live.headers (plus a year of
# caching under /assets/), the HTML rules of auto-trailing-slash, and per-path overrides in
# $FAKE/override/<path with / as _>.{code,headers}.
cat >"$tmp/bin/fake-curl" <<'EOF'
#!/usr/bin/env bash
printf 'curl %s\n' "$*" >>"$FAKE/calls"
body="" hdrs="" url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) body="$2"; shift ;; -D) hdrs="$2"; shift ;; -w | -H | --proto | --max-redirs | --connect-timeout | --max-time) shift ;;
    https://*) url="$1" ;;
  esac
  shift
done
p="/${url#https://*/}"
[ "$url" = "${url#https://*/}" ] && p=/
o="$FAKE/override/$(printf '%s' "$p" | tr '/' '_')"
: >"$body"
if [ -f "$o.code" ]; then cp "$o.headers" "$hdrs"; cat "$o.code"; exit 0; fi
answer() {
  cp "$FAKE/live.headers" "$hdrs"
  case "$p" in /assets/*) echo 'Cache-Control: public, max-age=31536000, immutable' >>"$hdrs" ;; esac
  cp "$1" "$body"
  printf 200
}
if [ "$p" = / ]; then answer "$FAKE/live/index.html"
elif [[ "$p" == *.html ]]; then printf 'location: %s\n' "${p%.html}" >"$hdrs"; [ "$p" = /index.html ] && printf 'location: /\n' >"$hdrs"; printf 307
elif [ -f "$FAKE/live$p" ]; then answer "$FAKE/live$p"
elif [ -f "$FAKE/live$p.html" ]; then answer "$FAKE/live$p.html"
else printf 'content-type: text/plain\n' >"$hdrs"; printf 404
fi
EOF
# On PATH under the real names, so nothing real runs even if a stand-in is not used.
for real in gh curl; do
  printf '#!/bin/sh\necho "the real %s was called: $*" >&2\nprintf "real-%s %%s\\n" "$*" >>"$FAKE/calls"\nexit 97\n' "$real" "$real" >"$tmp/bin/$real"
done
chmod +x "$tmp/bin/"*
export CELARI_TEST_STANDINS=1 CELARI_TEST_GH="$tmp/bin/fake-gh" CELARI_TEST_CURL="$tmp/bin/fake-curl" FAKE="$tmp/fake"
# The names the stand-ins had before (review item 9) are not read: these would fail every case.
export GH=false CURL=false

## The repository: one released commit on main with a signed app-* tag.
ssh-keygen -q -t ed25519 -N '' -C release -f "$tmp/key"
ssh-keygen -q -t ed25519 -N '' -C other -f "$tmp/otherkey"
R="$tmp/repo"
mkdir -p "$R/scripts" "$R/deploy/cloudflare" "$R/public" "$R/.github"
cp "$ROOT/scripts/verify-live.sh" "$R/scripts/"
cp "$ROOT/deploy/lib.sh" "$R/deploy/"
cp "$ROOT/deploy/cloudflare/config.mjs" "$ROOT/deploy/cloudflare/wrangler.toml" "$R/deploy/cloudflare/"
cp "$ROOT/public/_headers" "$R/public/"
printf 'release namespaces="git" %s\n' "$(cut -d ' ' -f 1,2 "$tmp/key.pub")" >"$R/.github/allowed_signers"

D="$tmp/dist"
mkdir -p "$D/assets" "$D/.well-known"
{ head -c 26214400 /dev/zero; printf 'engine'; } >"$D/assets/webzjs_wallet_bg-N3wN3wN3.wasm"
printf 'console.log("app"); new URL("webzjs_wallet_bg-N3wN3wN3.wasm", import.meta.url)\n' >"$D/assets/index-AAAAAAAA.js"
printf '@font-face{src:url(/assets/geist-latin-wght-normal-BgDaEnEv.woff2)}\n' >"$D/assets/index-BBBBBBBB.css"
printf 'font' >"$D/assets/geist-latin-wght-normal-BgDaEnEv.woff2"
printf '<!doctype html><title>Not found</title>\n' >"$D/404.html"
cp "$ROOT/public/_headers" "$D/_headers"
CSP="$(sed -n 's/^  Content-Security-Policy: //p' "$ROOT/public/_headers")"
CSP="${CSP%; frame-ancestors \'none\'}"
index() {
  printf '<!doctype html>\n<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="%s" />\n<script type="module" src="/assets/index-AAAAAAAA.js"></script><link rel="stylesheet" href="/assets/index-BBBBBBBB.css">%s\n' "$CSP" "${1:-}" >"$D/index.html"
}
index
expires() { printf 'Contact: https://github.com/Kubudak90/Zcash-wallet/security/advisories/new\nExpires: %s\n' "$1" >"$D/.well-known/security.txt"; }
in_days() { node -e 'console.log(new Date(Date.now() + Number(process.argv[1]) * 86400e3).toISOString().replace(/\.\d+Z$/, "Z"))' -- "$1"; }
expires "$(in_days 200)"
printf '%s  ./webzjs-wallet/webzjs_wallet_bg.wasm\n' "$(sha256sum "$D/assets/webzjs_wallet_bg-N3wN3wN3.wasm" | cut -c 1-64)" >"$R/scripts/webzjs-vendor.sha256"

git -C "$R" init -q
git -C "$R" add -A
git -C "$R" commit -q -m release
C="$(git -C "$R" rev-parse HEAD)"
git -C "$R" config gpg.format ssh
git -C "$R" config user.signingkey "$tmp/key"
git -C "$R" tag -s -m "Release" app-2026-11-14-"${C:0:7}"
git clone -q --bare "$R" "$tmp/origin.git"
git -C "$R" remote add origin "$tmp/origin.git"

# fresh: the artifact of $D as CI signs it, and a site that serves exactly that.
fresh() {
  rm -rf "$FAKE"
  mkdir -p "$FAKE/gh/artifact/release" "$FAKE/override"
  cp -R "$D" "$FAKE/gh/artifact/dist"
  (cd "$D" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) >"$FAKE/gh/artifact/release/celari-dist.sha256"
  cp "$FAKE/gh/artifact/release/celari-dist.sha256" "$FAKE/gh/signed_list"
  printf '901\tpush\tmain\t%s\tsuccess\t.github/workflows/ci.yml\tKubudak90/Zcash-wallet\t2026-11-14T10:00:00Z\n' "$C" >"$FAKE/gh/runs"
  printf '%s\n' "$C" >"$FAKE/gh/attest_commit"
  printf 'Typecheck, unit and UI tests\tsuccess\nEngine dependencies (advisories, sources, licences)\tsuccess\nBuild WebZjs from source, production build, mainnet smoke test\tsuccess\nAttest the release hash list\tsuccess\n' >"$FAKE/gh/jobs"
  cp -R "$D" "$FAKE/live"
  rm "$FAKE/live/_headers"
  sed -n 's/^  //p' "$ROOT/public/_headers" | grep -v '^Cache-Control' >"$FAKE/live.headers"
  echo 'content-type: text/html' >>"$FAKE/live.headers"
}
override() { printf '%s' "$2" >"$FAKE/override/$(printf '%s' "$1" | tr '/' '_').code"; printf '%s' "$3" >"$FAKE/override/$(printf '%s' "$1" | tr '/' '_').headers"; }
verify() { bash "$R/scripts/verify-live.sh" "$@"; }

expect() {
  local want="$1" name="$2" pat="$3" out got
  shift 3
  out="$("$@" 2>&1)"
  got=$?
  if [ "$got" = "$want" ] && { [ -z "$pat" ] || grep -q -E -- "$pat" <<<"$out"; }; then
    echo "ok      $name"
    passed=$((passed + 1))
  else
    echo "FAILED  $name: exit $got, expected $want${pat:+, output matching /$pat/}"
    printf '%s\n' "$out" | tail -n 20 | sed 's/^/        /'
    failed=$((failed + 1))
  fi
}
check() {
  local name="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    echo "ok      $name"
    passed=$((passed + 1))
  else
    echo "FAILED  $name"
    failed=$((failed + 1))
  fi
}

fresh
expect 0 "(a) the site serves the signed build of the newest signed tag" "^ok: https://app.celariwallet.com serves" verify
check "(a) ... every listed file but _headers was fetched" test "$(grep -c '^curl ' "$FAKE/calls")" = "$(($(wc -l <"$FAKE/gh/signed_list") - 1))"
check "(e) ... gh attestation verify was asked for this repository, ci.yml, refs/heads/main, the commit, GitHub's runners" \
  grep -q -x -E -- "gh attestation verify [^ ]+/celari-dist\.sha256 -R Kubudak90/Zcash-wallet --signer-workflow Kubudak90/Zcash-wallet/\.github/workflows/ci\.yml --source-ref refs/heads/main --source-digest $C --deny-self-hosted-runners" "$FAKE/calls"
check "(g) ... 404.html was fetched as /404 (auto-trailing-slash), not /404.html" bash -c 'grep -q "https://app.celariwallet.com/404 *$" "$1" && ! grep -q "/404.html" "$1"' _ "$FAKE/calls"
check "(a) ... index.html as /" grep -q 'https://app.celariwallet.com/ *$' "$FAKE/calls"
check "(a) ... no redirect followed" bash -c '! grep -q -E -- "(^| )(-L|--location)( |$)" "$1"' _ "$FAKE/calls"

check "(a) ... each request with a time limit" bash -c '! grep "^curl " "$1" | grep -q -v -E -- "--connect-timeout [0-9]+ --max-time [0-9]+ "' _ "$FAKE/calls"

fresh
expect 1 "stand-ins without CELARI_TEST_STANDINS=1: refused" "is set: a stand-in would replace a real tool" env -u CELARI_TEST_STANDINS bash "$R/scripts/verify-live.sh"
check "... before anything was called" test ! -e "$FAKE/calls"

fresh
expect 0 "(a) with --commit" "serves the signed build of $C" verify --commit "$C"

fresh
printf 'console.log("app!"); new URL("webzjs_wallet_bg-N3wN3wN3.wasm", import.meta.url)\n' >"$FAKE/live/assets/index-AAAAAAAA.js"
expect 1 "(b) one script differs from the signed list" "/assets/index-AAAAAAAA.js .*serves" verify

fresh
printf 'x' >>"$FAKE/live/assets/webzjs_wallet_bg-N3wN3wN3.wasm"
expect 1 "(b) the engine differs" "webzjs_wallet_bg-N3wN3wN3.wasm .*serves" verify

index '<script src="/assets/missing-ZZZZZZZZ.js"></script>'
fresh
expect 1 "(c) the page refers to an asset that is not in the list" "refers to missing-ZZZZZZZZ.js" verify
index

fresh
sed -i.bak "s/frame-ancestors 'none'/frame-ancestors *;/" "$FAKE/live.headers"
expect 1 "(d) the CSP header differs" "Content-Security-Policy is" verify

fresh
grep -v '^Strict-Transport-Security' "$FAKE/live.headers" >"$FAKE/h" && mv "$FAKE/h" "$FAKE/live.headers"
expect 1 "(d) a header of public/_headers is missing" "Strict-Transport-Security is '<missing>'" verify

fresh
touch "$FAKE/gh/attest_fail"
expect 1 "(e) the attestation does not verify" "does not verify" verify
check "(e) ... nothing was fetched from the site" bash -c '! grep -q "^curl " "$1"' _ "$FAKE/calls"

fresh
printf '%s\n' 0000000000000000000000000000000000000000 >"$FAKE/gh/attest_commit"
expect 1 "(e) the attestation of this list was made for another commit (--source-digest)" "does not verify for $C" verify
check "(e) ... nothing was fetched from the site" bash -c '! grep -q "^curl " "$1"' _ "$FAKE/calls"

rm "$D/.well-known/security.txt"
fresh
expect 1 "(f) no security.txt in the signed list" "no .well-known/security.txt" verify
expires "$(in_days 200)"

expires "$(in_days 10)"
fresh
expect 0 "security.txt expiring within 30 days: a warning" "WARN +security.txt expires" verify
expires "$(in_days -1)"
fresh
expect 1 "security.txt expired: a failure" "security.txt expired" verify
expires "$(in_days 200)"

fresh
override /assets/index-BBBBBBBB.css 302 'location: https://elsewhere.example/x.css'
expect 1 "(g) a 3xx on a listed path counts as a failure, not content" "index-BBBBBBBB.css\): HTTP 302" verify

fresh
override /404 307 'location: /404/'
expect 1 "(g) /404 answering a redirect (another html_handling) fails" "/404 \(404.html\): HTTP 307" verify

fresh
printf 'other' >"$FAKE/live/404.html"
expect 1 "(g) /404 serving other bytes fails" "/404 \(404.html\): serves" verify

# A signed release tag under another name (an old release presented as the newest) is not one.
fresh
T="app-2026-11-14-${C:0:7}"
signed="$(git -C "$R" rev-parse "refs/tags/$T")"
git -C "$R" update-ref refs/tags/app-2026-11-20-0000000 "$signed"
git -C "$R" tag -d "$T" >/dev/null
git -C "$R" push -q origin ":refs/tags/$T" refs/tags/app-2026-11-20-0000000
expect 1 "a signed release tag copied under another name" "app-2026-11-20-0000000 is not signed, under this name, by a key" verify
check "... nothing was fetched or downloaded" bash -c '! grep -q -E "^(curl|gh run download) " "$1" 2>/dev/null' _ "$FAKE/calls"
git -C "$R" tag -d app-2026-11-20-0000000 >/dev/null
git -C "$R" update-ref "refs/tags/$T" "$signed"
git -C "$R" push -q origin ":refs/tags/app-2026-11-20-0000000" "refs/tags/$T"

# The keys are origin/main's, not the checkout's file.
fresh
printf 'other namespaces="git" %s\n' "$(cut -d ' ' -f 1,2 "$tmp/otherkey.pub")" >"$R/.github/allowed_signers"
expect 0 "the checkout's .github/allowed_signers lists another key: origin/main's file decides" "signed tag $T" verify
git -C "$R" checkout -q -- .github/allowed_signers

fresh
git -C "$R" tag -d app-2026-11-14-"${C:0:7}" >/dev/null
git -C "$R" config user.signingkey "$tmp/otherkey"
git -C "$R" tag -s -m "Release" app-2026-11-14-"${C:0:7}"
git -C "$R" push -q -f origin "refs/tags/app-2026-11-14-${C:0:7}"
expect 1 "a release tag signed by a key not in .github/allowed_signers" "not signed, under this name, by a key in .github/allowed_signers" verify
check "... nothing was fetched or downloaded" bash -c '! grep -q -E "^(curl|gh run download) " "$1" 2>/dev/null' _ "$FAKE/calls"
git -C "$R" tag -d app-2026-11-14-"${C:0:7}" >/dev/null
git -C "$R" tag -a -m "Release" app-2026-11-14-"${C:0:7}"
git -C "$R" push -q -f origin "refs/tags/app-2026-11-14-${C:0:7}"
expect 1 "an unsigned release tag" "not signed, under this name, by a key" verify

fresh
git -C "$R" tag -d app-2026-11-14-"${C:0:7}" >/dev/null
git -C "$R" push -q origin ":refs/tags/app-2026-11-14-${C:0:7}"
expect 1 "no release tag and no --commit" "no app-\* release tag" verify

fresh
expect 1 "an origin that is not https://<host>" "must be https" verify --commit "$C" --origin http://app.celariwallet.com

echo "$passed passed, $failed failed"
[ "$failed" = 0 ]
