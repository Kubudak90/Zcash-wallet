#!/usr/bin/env bash
# Checks scripts/verify-live.sh (audit 2026-11-14, H1.5; reviewer R9) in a throwaway repository,
# with a stand-in gh and a stand-in curl that plays the live site from a directory the way
# Cloudflare's static assets do (auto-trailing-slash: /404.html answers 307 to /404). No network.
# Needs bash >= 4.4, git, jq, node, ssh-keygen, tar, and python3 for the cases with crafted
# archives (skipped, and said, without it).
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
# caching under /assets/, and $FAKE/html.cache on the pages), the HTML rules of
# auto-trailing-slash, and per-path overrides in $FAKE/override/<path with / as _>.{code,headers}.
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
  case "$p" in
    /assets/*) echo 'Cache-Control: public, max-age=31536000, immutable' >>"$hdrs" ;;
    / | /404) cat "$FAKE/html.cache" >>"$hdrs" ;;
  esac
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
export CELARI_TEST_STANDINS=1 CELARI_TEST_GH="$tmp/bin/fake-gh" CELARI_TEST_CURL="$tmp/bin/fake-curl" FAKE="$tmp/fake" FAKE_ORIGIN="$tmp/origin.git"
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
T="app-2026-11-14-${C:0:7}"
git -C "$R" config gpg.format ssh
git -C "$R" config user.signingkey "$tmp/key"
git clone -q --bare "$R" "$tmp/origin.git"
git -C "$R" remote add origin "$tmp/origin.git"

# retag <-s|-a> <message> [<name>]: the only app-* tag, here and on origin, is this one of $C.
retag() {
  local repo t
  for repo in "$R" "$tmp/origin.git"; do
    for t in $(git -C "$repo" tag --list 'app-*'); do git -C "$repo" tag -d "$t" >/dev/null; done
  done
  GIT_COMMITTER_DATE=2026-11-14T12:00:00Z git -C "$R" tag "$1" -m "$2" "${3:-$T}" "$C"
  git -C "$R" push -q origin "refs/tags/${3:-$T}"
}
# release_message <SHA-256 of the list>: the tag message deploy/release.sh writes.
release_message() {
  printf 'Release %s to app.celariwallet.com\n\nCommit: %s\nCI run: https://github.com/Kubudak90/Zcash-wallet/actions/runs/901\nrelease/celari-dist.sha256: %s\nWorker version: 22222222-2222-4222-8222-222222222222\nPrevious version: 11111111-1111-4111-8111-111111111111\n' "${C:0:12}" "$C" "$1"
}
list_sha() { sha256sum "$FAKE/gh/signed_list" | cut -c 1-64; }

# fresh: a release of $D as deploy/release.sh leaves it (the signed tag whose message records
# the SHA-256 of the hash list; a GitHub Release of it with the list and dist/ as a tar.gz),
# CI's run and artifact of it, and a site that serves exactly that.
fresh() {
  rm -rf "$FAKE"
  mkdir -p "$FAKE/gh/artifact/release" "$FAKE/gh/releases/$T" "$FAKE/override"
  cp -R "$D" "$FAKE/gh/artifact/dist"
  (cd "$D" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) >"$FAKE/gh/artifact/release/celari-dist.sha256"
  cp "$FAKE/gh/artifact/release/celari-dist.sha256" "$FAKE/gh/signed_list"
  cp "$FAKE/gh/signed_list" "$FAKE/gh/releases/$T/celari-dist.sha256"
  COPYFILE_DISABLE=1 tar -czf "$FAKE/gh/releases/$T/celari-dist.tar.gz" -C "$tmp" dist
  git -C "$R" config user.signingkey "$tmp/key"
  retag -s "$(release_message "$(list_sha)")"
  printf '901\tpush\tmain\t%s\tsuccess\t.github/workflows/ci.yml\tKubudak90/Zcash-wallet\t2026-11-14T10:00:00Z\n' "$C" >"$FAKE/gh/runs"
  printf '%s\n' "$C" >"$FAKE/gh/attest_commit"
  printf 'Typecheck, unit and UI tests\tsuccess\nEngine dependencies (advisories, sources, licences)\tsuccess\nBuild WebZjs from source, production build, mainnet smoke test\tsuccess\nAttest the release hash list\tsuccess\n' >"$FAKE/gh/jobs"
  cp -R "$D" "$FAKE/live"
  rm "$FAKE/live/_headers"
  sed -n 's/^  //p' "$ROOT/public/_headers" | grep -v '^Cache-Control' >"$FAKE/live.headers"
  echo 'content-type: text/html' >>"$FAKE/live.headers"
  echo 'Cache-Control: public, max-age=0, must-revalidate, no-transform' >"$FAKE/html.cache"
}
override() { printf '%s' "$2" >"$FAKE/override/$(printf '%s' "$1" | tr '/' '_').code"; printf '%s' "$3" >"$FAKE/override/$(printf '%s' "$1" | tr '/' '_').headers"; }
verify() { bash "$R/scripts/verify-live.sh" "$@"; }

expect() {
  local want="$1" name="$2" pat="$3" out got
  shift 3
  out="$("$@" 2>&1)"
  got=$?
  # For checks of more of what the case printed.
  printf '%s\n' "$out" >"$tmp/last-output"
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
# Review item 5: the build comes from the GitHub Release of the tag, which lasts.
check "(5) ... the build is the GitHub Release's, CI's artifact was not asked for" bash -c '
  grep -q -x -E "gh release download $2 -R Kubudak90/Zcash-wallet -p celari-dist\.sha256 -p celari-dist\.tar\.gz -D [^ ]+" "$1" && ! grep -q -E "^gh (run download|api) " "$1"' _ "$FAKE/calls" "$T"
check "(5) ... and it says so" grep -q "^GitHub Release $T: the signed list verifies and matches its dist/" "$tmp/last-output"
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
check "(5) ... the commit's signed release tag and its GitHub Release are used" bash -c 'grep -q "^commit $2 (--commit; signed tag $3)" "$1" && grep -q "^GitHub Release $3: " "$1"' _ "$tmp/last-output" "$C" "$T"

# Review item 5: CI's artifact is deleted after 90 days; the release must still be checkable.
fresh
rm -rf "$FAKE/gh/artifact"
: >"$FAKE/gh/runs"
expect 0 "(5) CI's artifact and run are gone (after 90 days): the GitHub Release is enough" "^ok: https://app.celariwallet.com serves the signed build of $C \(GitHub Release $T\)" verify

fresh
rm -rf "$FAKE/gh/releases"
expect 0 "(5) the tag has no GitHub Release: CI's artifact is used, while it exists" "^ok: .* \(CI run 901\)" verify
check "(5) ... and it says that this copy does not last" grep -q "using CI's artifact, which is deleted after 90 days" "$tmp/last-output"
fresh
rm "$FAKE/gh/releases/$T/celari-dist.tar.gz"
expect 0 "(5) the GitHub Release lacks the archive: CI's artifact is used" "^ok: .* \(CI run 901\)" verify

fresh
rm -rf "$FAKE/gh/releases" "$FAKE/gh/artifact"
expect 1 "(5) neither a GitHub Release nor CI's artifact: it fails and names both" "could not download celari-release of run 901\. GitHub keeps an artifact for 90 days.*GitHub Release" verify
check "(5) ... nothing was fetched from the site" bash -c '! grep -q "^curl " "$1"' _ "$FAKE/calls"

# The release's assets are not trusted as they come.
fresh
printf 'evil()\n' >"$tmp/evil.js"
{ grep -v 'index-AAAAAAAA.js' "$FAKE/gh/signed_list"; printf '%s  ./assets/index-AAAAAAAA.js\n' "$(sha256sum "$tmp/evil.js" | cut -c 1-64)"; } | LC_ALL=C sort -k 2 >"$FAKE/gh/releases/$T/celari-dist.sha256"
expect 1 "(5) the release's list was replaced: its SHA-256 is not the one the signed tag records" "celari-dist.sha256 of the GitHub Release $T hashes to [0-9a-f]{64}; the signed tag records $(list_sha)" verify
check "(5) ... refused: no fallback to CI's artifact, nothing fetched from the site" bash -c '! grep -q -E "^(curl|gh run download|gh api) " "$1"' _ "$FAKE/calls"
# ... even when the attestation would verify for the replaced list (a list CI signed for
# another build of the commit): the tag's hash is what ties the release to one build.
fresh
cp "$tmp/evil.js" "$FAKE/gh/artifact/dist/assets/index-AAAAAAAA.js"
(cd "$FAKE/gh/artifact/dist" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) >"$FAKE/gh/artifact/release/celari-dist.sha256"
want="$(list_sha)"
cp "$FAKE/gh/artifact/release/celari-dist.sha256" "$FAKE/gh/signed_list"
rm -rf "$FAKE/gh/releases"
expect 1 "(5) no GitHub Release, and CI's artifact is another attested build of the commit: not the tag's" "release/celari-dist.sha256 of CI run 901 hashes to [0-9a-f]{64}; the signed tag $T records $want" verify
check "(5) ... nothing fetched from the site" bash -c '! grep -q "^curl " "$1"' _ "$FAKE/calls"

fresh
mkdir "$tmp/other" && cp -R "$D" "$tmp/other/dist"
printf 'evil()\n' >"$tmp/other/dist/assets/index-AAAAAAAA.js"
COPYFILE_DISABLE=1 tar -czf "$FAKE/gh/releases/$T/celari-dist.tar.gz" -C "$tmp/other" dist
expect 1 "(5) the release's archive holds another script than the list says" "dist/ does not match release/celari-dist.sha256" verify
check "(5) ... nothing fetched from the site" bash -c '! grep -q "^curl " "$1"' _ "$FAKE/calls"

fresh
printf 'extra' >"$tmp/other/extra.txt"
cp "$D/assets/index-AAAAAAAA.js" "$tmp/other/dist/assets/index-AAAAAAAA.js"
COPYFILE_DISABLE=1 tar -czf "$FAKE/gh/releases/$T/celari-dist.tar.gz" -C "$tmp/other" dist extra.txt
expect 1 "(5) the release's archive holds a file outside dist/" "may hold only regular files and directories under dist/.*extra\.txt" verify
rm -rf "$tmp/other"

# Archives no tar would make by itself: a link, a path that climbs out, an absolute path.
if command -v python3 >/dev/null; then
  crafted() {
    python3 - "$FAKE/gh/releases/$T/celari-dist.tar.gz" "$D" "$@" <<'PY'
import io, sys, tarfile
out, dist, kind, name, target = sys.argv[1:6]
with tarfile.open(out, 'w:gz', format=tarfile.USTAR_FORMAT) as t:
    t.add(dist, arcname='dist')
    ti = tarfile.TarInfo(name)
    if kind == 'file':
        ti.size = 4
        t.addfile(ti, io.BytesIO(b'evil'))
    else:
        ti.type = tarfile.SYMTYPE if kind == 'symlink' else tarfile.LNKTYPE
        ti.linkname = target
        t.addfile(ti)
PY
  }
  for c in "symlink dist/assets/link $tmp/outside" "hardlink dist/assets/link dist/index.html" "file dist/../outside-climb -" "file $tmp/outside-abs -" "file release/celari-dist.sha256 -"; do
    fresh
    # shellcheck disable=SC2086
    crafted $c
    expect 1 "(5) the release's archive holds a ${c%% *}: ${c#* }" "may hold only regular files and directories under dist/" verify
    check "(5) ... nothing was unpacked outside, nothing fetched from the site" bash -c '! ls "$2"/outside* >/dev/null 2>&1 && ! grep -q "^curl " "$1"' _ "$FAKE/calls" "$tmp"
  done
else
  echo "skipped (5) crafted archives: no python3"
fi

fresh
retag -s "Release without the hash of its list"
expect 1 "(5) a signed release tag whose message records no list hash" "does not record the SHA-256 of release/celari-dist.sha256" verify
check "(5) ... nothing downloaded or fetched" bash -c '! grep -q -E "^(curl|gh run download|gh release download) " "$1" 2>/dev/null' _ "$FAKE/calls"
fresh
retag -s "$(release_message "$(list_sha)"; printf 'release/celari-dist.sha256: %064d\n' 0)"
expect 1 "(5) a signed release tag whose message records two list hashes" "does not record the SHA-256 of release/celari-dist.sha256" verify

fresh
retag -a "$(release_message "$(printf '%064d' 0)")"
expect 0 "(5) --commit of a commit whose only app-* tag is unsigned: the tag, and the hash it names, count for nothing" "^commit $C \(--commit; it has no signed release tag" verify --commit "$C"
check "(5) ... the GitHub Release was not asked for" bash -c '! grep -q "^gh release" "$1"' _ "$FAKE/calls"

fresh
git -C "$R" tag -d "$T" >/dev/null
git -C "$R" push -q origin ":refs/tags/$T"
expect 0 "(5) --commit of a commit that has no release tag: CI's artifact and attestation only, and it says so" "^commit $C \(--commit; it has no signed release tag" verify --commit "$C"
check "(5) ... the GitHub Release was not asked for" bash -c '! grep -q "^gh release" "$1"' _ "$FAKE/calls"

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

# Seen live on 2026-12-28: without no-transform Cloudflare adds its scripts to the pages.
fresh
echo 'Cache-Control: public, max-age=0, must-revalidate' >"$FAKE/html.cache"
expect 1 "(d) the page is served without no-transform" "/: Cache-Control is 'public, max-age=0, must-revalidate', public/_headers says '.*, no-transform'" verify

fresh
touch "$FAKE/gh/attest_fail"
expect 1 "(e) the attestation does not verify" "does not verify" verify
check "(e) ... nothing was fetched from the site" bash -c '! grep -q "^curl " "$1"' _ "$FAKE/calls"

fresh
printf '%s\n' 0000000000000000000000000000000000000000 >"$FAKE/gh/attest_commit"
expect 1 "(e) the attestation of this list was made for another commit (--source-digest)" "does not verify for $C" verify
check "(e) ... nothing was fetched from the site" bash -c '! grep -q "^curl " "$1"' _ "$FAKE/calls"

# Seen on 2026-12-28: a gh that names the option was now and then taken for one that does not,
# because the check stopped reading before gh had finished writing (fake-gh.sh's long help).
fresh
expect 0 "(e) gh goes on writing its help after --source-digest: it is not taken for an old gh" "^ok: https://app.celariwallet.com serves" verify

fresh
touch "$FAKE/gh/old_gh"
expect 1 "(e) a gh whose attestation verify has no --source-digest" "update gh" verify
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
signed="$(git -C "$R" rev-parse "refs/tags/$T")"
git -C "$R" update-ref refs/tags/app-2026-11-20-0000000 "$signed"
git -C "$R" tag -d "$T" >/dev/null
git -C "$R" push -q origin ":refs/tags/$T" refs/tags/app-2026-11-20-0000000
expect 1 "a signed release tag copied under another name" "app-2026-11-20-0000000 is not signed, under this name, by a key" verify
check "... nothing was fetched or downloaded" bash -c '! grep -q -E "^(curl|gh run download|gh release download) " "$1" 2>/dev/null' _ "$FAKE/calls"

# The keys are origin/main's, not the checkout's file.
fresh
printf 'other namespaces="git" %s\n' "$(cut -d ' ' -f 1,2 "$tmp/otherkey.pub")" >"$R/.github/allowed_signers"
expect 0 "the checkout's .github/allowed_signers lists another key: origin/main's file decides" "signed tag $T" verify
git -C "$R" checkout -q -- .github/allowed_signers

fresh
git -C "$R" config user.signingkey "$tmp/otherkey"
retag -s "$(release_message "$(list_sha)")"
expect 1 "a release tag signed by a key not in .github/allowed_signers" "not signed, under this name, by a key in .github/allowed_signers" verify
check "... nothing was fetched or downloaded" bash -c '! grep -q -E "^(curl|gh run download|gh release download) " "$1" 2>/dev/null' _ "$FAKE/calls"
fresh
retag -a "$(release_message "$(list_sha)")"
expect 1 "an unsigned release tag" "not signed, under this name, by a key" verify
check "... nothing was fetched or downloaded" bash -c '! grep -q -E "^(curl|gh run download|gh release download) " "$1" 2>/dev/null' _ "$FAKE/calls"

fresh
git -C "$R" tag -d "$T" >/dev/null
git -C "$R" push -q origin ":refs/tags/$T"
expect 1 "no release tag and no --commit" "no app-\* release tag" verify
# Review item 10: before the first release the weekly run has nothing to check; that is not a
# failure of the site. Only with --no-release-ok (the schedule), and only when there is no
# app-* tag at all: one that is not signed is still a failure.
expect 0 "(10) no release tag, --no-release-ok: no release yet, and nothing checked" "^no release yet: origin/main has no app-\* tag" verify --no-release-ok
check "(10) ... nothing was downloaded or fetched" test ! -e "$FAKE/calls"
expect 0 "(10) ... in GitHub Actions: a notice, and a line in the job summary" "^::notice title=verify-live::No release yet" env GITHUB_ACTIONS=true GITHUB_STEP_SUMMARY="$tmp/summary" bash "$R/scripts/verify-live.sh" --no-release-ok
check "(10) ... the job summary says it" grep -q "No release yet" "$tmp/summary"
fresh
expect 0 "(10) --no-release-ok with a release: checked as always" "^ok: https://app.celariwallet.com serves" verify --no-release-ok
fresh
retag -a "$(release_message "$(list_sha)")"
expect 1 "(10) --no-release-ok with an unsigned release tag: still a failure" "not signed, under this name, by a key" verify --no-release-ok

# Review item 19: the scripts that run are the checkout's.
fresh
printf '\n# a local change\n' >>"$R/deploy/lib.sh"
expect 0 "(19) deploy/lib.sh of the checkout is not origin/main's: a warning" "^WARN +scripts/verify-live.sh, deploy/lib.sh or deploy/cloudflare/config.mjs of this checkout is not origin/main's" verify
git -C "$R" checkout -q -- deploy/lib.sh
check "(19) ... none when they are" bash -c 'bash "$1" 2>&1 | grep -q "^ok: " && ! bash "$1" 2>&1 | grep -q "is not origin/main"' _ "$R/scripts/verify-live.sh"

fresh
expect 1 "an origin that is not https://<host>" "must be https" verify --commit "$C" --origin http://app.celariwallet.com

echo "$passed passed, $failed failed"
[ "$failed" = 0 ]
