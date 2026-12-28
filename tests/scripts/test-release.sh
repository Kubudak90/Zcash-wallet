#!/usr/bin/env bash
# Checks deploy/release.sh (audit 2026-11-14, H1.3, H1.6; reviewer R1, R2, R8, R14, R15) in a
# throwaway repository, with stand-ins for gh, wrangler, npm, the Cloudflare API, R2 and the live
# site: nothing goes to the network, nothing is deployed. Each case changes one thing of a
# release that passes, and checks what the script refused and which outside calls it made.
# Needs bash >= 4.4, git, jq, node, ssh-keygen.
#
# Usage: tests/scripts/test-release.sh     (exit status 0 only if every case passes)
set -uo pipefail
# No case reads the terminal: a stand-in that waited for input would hang the run.
exec </dev/null

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
passed=0
failed=0
export WRANGLER_SEND_METRICS=false GIT_CONFIG_NOSYSTEM=1 HOME="$tmp/home"
mkdir -p "$HOME" "$tmp/bin"
git config --global init.defaultBranch main
git config --global user.name t
git config --global user.email t@example.invalid
git config --global advice.detachedHead false

if ! command -v sha256sum >/dev/null; then
  printf '#!/bin/sh\nexec shasum -a 256 "$@"\n' >"$tmp/bin/sha256sum"
  chmod +x "$tmp/bin/sha256sum"
fi
export PATH="$tmp/bin:$PATH"
san() { printf '%s' "$1" | tr -c 'A-Za-z0-9' '_'; }
export -f san

## Stand-ins. Every call is logged to $FAKE/calls as "<program> <args>".

# gh: tests/scripts/fake-gh.sh, shared with test-verify-live.sh.
cp "$ROOT/tests/scripts/fake-gh.sh" "$tmp/bin/fake-gh"

cat >"$tmp/bin/fake-cf-api" <<'EOF'
#!/usr/bin/env bash
printf 'cf-api %s\n' "$1" >>"$FAKE/calls"
f="$FAKE/cf/$(san "$1")"
[ -f "$f" ] || { echo '{"success": false, "errors": [{"message": "not found"}]}'; exit 0; }
cat "$f"
EOF

# The R2 bucket: <key>.bytes and <key>.sum (the stored SHA-256, base64; empty = none stored).
cat >"$tmp/bin/fake-r2" <<'EOF'
#!/usr/bin/env bash
printf 'r2 %s\n' "$*" >>"$FAKE/calls"
k="$FAKE/r2/$(san "$2")"
case "$1" in
  head) if [ -f "$k.bytes" ]; then echo "200 $(wc -c <"$k.bytes" | tr -d ' ') $(cat "$k.sum")"; else echo "404 0"; fi ;;
  get) cp "$k.bytes" "$3" ;;
  put)
    [ ! -f "$k.bytes" ] || { echo "precondition failed" >&2; exit 1; }
    cp "$3" "$k.bytes"
    node -e 'process.stdout.write(Buffer.from(process.argv[1], "hex").toString("base64"))' -- "$4" >"$k.sum"
    ;;
esac
EOF

# The live site: answers the two preflight probes from $FAKE/site/{nf,ix}.{code,headers}.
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
case "$url" in
  */.well-known/celari-preflight-*) p=nf ;; */index.html) p=ix ;; *) p=other ;;
esac
cp "$FAKE/site/$p.headers" "$hdrs" 2>/dev/null || printf 'content-type: text/plain\n' >"$hdrs"
: >"$body"
cat "$FAKE/site/$p.code" 2>/dev/null || printf 404
EOF

# npm: keeps the lockfile it was asked to install.
cat >"$tmp/bin/fake-npm" <<'EOF'
#!/usr/bin/env bash
printf 'npm %s\n' "$*" >>"$FAKE/calls"
cp package-lock.json "$FAKE/npm-lock"
EOF

# wrangler. deploy --dry-run records what it would upload (files over 25 MiB in site/, the
# engines it bundles). deploy puts version 2222... live in the stand-in Cloudflare API, the way
# wrangler does: the upload first, then the routes and triggers, then the version id. With
# $FAKE/wrangler-mode it fails or misbehaves at one of those points. rollback <id> takes only
# `--name celari-app --message <text>` and puts <id> live.
cat >"$tmp/bin/fake-wrangler" <<'EOF'
#!/usr/bin/env bash
printf 'wrangler %s\n' "$*" >>"$FAKE/calls"
NEW=22222222-2222-4222-8222-222222222222
deployments="$FAKE/cf/$(san accounts/acct/workers/scripts/celari-app/deployments)"
live() { printf '{"success": true, "result": {"deployments": [{"versions": [{"version_id": "%s", "percentage": 100}]}]}}\n' "$1" >"$deployments"; }
mode="$(cat "$FAKE/wrangler-mode" 2>/dev/null)"
case "$1" in
  rollback)
    [ "$#" = 6 ] && [ "$3 $4 $5" = "--name celari-app --message" ] || { echo "fake wrangler: unexpected arguments: $*" >&2; exit 64; }
    [ "$mode" != rollback-fails ] || { echo "X [ERROR] the rollback failed" >&2; exit 1; }
    live "$2"
    echo "Worker Version $2 has been deployed to 100% of traffic."
    exit 0
    ;;
  deploy) ;;
  *) echo "fake wrangler: unexpected arguments: $*" >&2; exit 64 ;;
esac
find site -type f -size +26214400c >"$FAKE/wrangler-big"
cp engines.json "$FAKE/wrangler-engines.json"
if [ "$2" = --dry-run ]; then mkdir -p "$4"; exit 0; fi
case "$mode" in
  fail-before) echo "X [ERROR] the upload failed" >&2; exit 1 ;;
  fail-after-upload) echo "Uploaded celari-app (3.21 sec)"; live "$NEW"; echo "X [ERROR] the custom domain could not be applied" >&2; exit 1 ;;
  fail-unreadable) echo "Uploaded celari-app (3.21 sec)"; rm "$deployments"; echo "X [ERROR] the custom domain could not be applied" >&2; exit 1 ;;
  no-version-id) echo "Uploaded celari-app (3.21 sec)"; live "$NEW"; echo "Deployed celari-app triggers (1.02 sec)" ;;
  other-version) echo "Uploaded celari-app (3.21 sec)"; live 33333333-3333-4333-8333-333333333333; echo "Current Version ID: $NEW" ;;
  *) echo "Uploaded celari-app (3.21 sec)"; live "$NEW"; echo "Deployed celari-app triggers (1.02 sec)"; echo "Current Version ID: $NEW" ;;
esac
EOF

# On PATH under the real names, so that nothing real runs even if a stand-in is not used: gh
# and npm stop the case; curl (which deploy/lib.sh calls by name for the Cloudflare API and R2
# when CELARI_TEST_CF_API and CELARI_TEST_R2 are not set) records its arguments and its standard
# input, and answers from $FAKE/curl-{answer,headers}.
for real in gh npm; do
  printf '#!/bin/sh\necho "the real %s was called: $*" >&2\nprintf "real-%s %%s\\n" "$*" >>"$FAKE/calls"\nexit 97\n' "$real" "$real" >"$tmp/bin/$real"
done
cat >"$tmp/bin/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE/curl-argv"
case " $* " in *" --config - "*) cat >>"$FAKE/curl-stdin" ;; esac
while [ "$#" -gt 0 ]; do
  case "$1" in
    -D) cp "$FAKE/curl-headers" "$2"; shift ;;
    -o) [ "$2" = /dev/null ] || printf 'object bytes' >"$2"; shift ;;
  esac
  shift
done
cat "$FAKE/curl-answer"
EOF
# The names the stand-ins had before (review item 9): set to this, they must not be used.
printf '#!/bin/sh\necho "$0 $*" >>"$FAKE/old-name-used"\nexit 96\n' >"$tmp/bin/old-name"
chmod +x "$tmp/bin/"*
export CELARI_TEST_STANDINS=1 CELARI_TEST_GH="$tmp/bin/fake-gh" CELARI_TEST_CF_API="$tmp/bin/fake-cf-api" \
  CELARI_TEST_R2="$tmp/bin/fake-r2" CELARI_TEST_CURL="$tmp/bin/fake-curl" CELARI_TEST_NPM="$tmp/bin/fake-npm" \
  CELARI_TEST_WRANGLER="$tmp/bin/fake-wrangler" CLOUDFLARE_ACCOUNT_ID=acct FAKE="$tmp/fake" FAKE_ORIGIN="$tmp/origin.git"
export GH="$tmp/bin/old-name" CURL="$tmp/bin/old-name" CF_API="$tmp/bin/old-name" R2="$tmp/bin/old-name" \
  NPM="$tmp/bin/old-name" WRANGLER="$tmp/bin/old-name"

## The repository: main with two commits (the last release, tagged, and the one to release).

ssh-keygen -q -t ed25519 -N '' -C release -f "$tmp/key"
ssh-keygen -q -t ed25519 -N '' -C other -f "$tmp/otherkey"
R="$tmp/repo"
mkdir -p "$R/deploy/cloudflare" "$R/public" "$R/scripts" "$R/.github"
cp "$ROOT/deploy/release.sh" "$ROOT/deploy/lib.sh" "$R/deploy/"
for f in handler.js worker.js config.mjs package.json package-lock.json; do cp "$ROOT/deploy/cloudflare/$f" "$R/deploy/cloudflare/"; done
cp "$ROOT/public/_headers" "$R/public/_headers"
printf '# test signers\nrelease@example.invalid namespaces="git" %s\n' "$(cut -d ' ' -f 1,2 "$tmp/key.pub")" >"$R/.github/allowed_signers"

# The build: an engine over 25 MiB, a small wasm, a script, the page with its CSP.
NEW_PATH=/assets/webzjs_wallet_bg-N3wN3wN3.wasm
OLD_PATH=/assets/webzjs_wallet_bg-0ld0ld00.wasm
D="$tmp/dist"
mkdir -p "$D/assets" "$D/.well-known"
{ head -c 26214400 /dev/zero; printf 'engine'; } >"$D$NEW_PATH"
printf 'small wasm' >"$D/assets/webzjs_keys_bg-K3ysK3ys.wasm"
printf 'console.log("app")\n' >"$D/assets/index-AAAAAAAA.js"
printf 'Contact: x\n' >"$D/.well-known/security.txt"
cp "$ROOT/public/_headers" "$D/_headers"
CSP="$(sed -n 's/^  Content-Security-Policy: //p' "$ROOT/public/_headers")"
CSP="${CSP%; frame-ancestors \'none\'}"
printf '<!doctype html>\n<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="%s" />\n<script type="module" src="/assets/index-AAAAAAAA.js"></script>\n' "$CSP" >"$D/index.html"
sha() { sha256sum "$1" | cut -c 1-64; }
size() { wc -c <"$1" | tr -d ' '; }
NEW_SHA="$(sha "$D$NEW_PATH")" NEW_SIZE="$(size "$D$NEW_PATH")"
printf 'old engine' >"$tmp/old.wasm"
OLD_SHA="$(sha "$tmp/old.wasm")" OLD_SIZE="$(size "$tmp/old.wasm")"
printf '%s  ./webzjs-keys/webzjs_keys_bg.wasm\n%s  ./webzjs-wallet/webzjs_wallet_bg.wasm\n' \
  "$(sha "$D/assets/webzjs_keys_bg-K3ysK3ys.wasm")" "$NEW_SHA" >"$R/scripts/webzjs-vendor.sha256"

engine() { printf '{"path": "%s", "size": %s, "sha256": "%s"}' "$1" "$2" "$3"; }
OLD_ENGINE="$(engine "$OLD_PATH" "$OLD_SIZE" "$OLD_SHA")"
NEW_ENGINE="$(engine "$NEW_PATH" "$NEW_SIZE" "$NEW_SHA")"
# wrangler.toml as committed, with the marks removed and the test engines routed.
toml() {
  sed -e 's/ *# UNCONFIRMED.*$//' \
    -e "s|^run_worker_first = .*|run_worker_first = [$(printf '"%s", ' "$@" | sed 's/, $//')]|" \
    "$ROOT/deploy/cloudflare/wrangler.toml" >"$R/deploy/cloudflare/wrangler.toml"
}

toml "$OLD_PATH"
printf '[%s]\n' "$OLD_ENGINE" >"$R/deploy/cloudflare/engines.json"
git -C "$R" init -q
git -C "$R" add -A
git -C "$R" commit -q -m "last release"
git -C "$R" config gpg.format ssh
git -C "$R" config user.signingkey "$tmp/key"
# The last release's tag, signed like the ones release.sh makes. tag_at gives a tag its date,
# so "newest" does not depend on the second a case runs in.
BASE=app-2026-11-01-0000000
tag_at() { local date="$1"; shift; GIT_COMMITTER_DATE="${date}T12:00:00Z" git -C "$R" tag "$@"; }
tag_at 2026-11-01 -s -m "last release" "$BASE"
BASE_OID="$(git -C "$R" rev-parse "refs/tags/$BASE")"
# Every ref the repository changes goes to $FAKE/ref-updates, for the cases that check that a
# run made no ref, not even one it deleted again.
mkdir -p "$R/.git/hooks"
cat >"$R/.git/hooks/reference-transaction" <<'EOF'
#!/bin/sh
[ "$1" = committed ] && [ -d "$FAKE" ] || exit 0
while read -r _old _new ref; do printf '%s\n' "$ref" >>"$FAKE/ref-updates"; done
EOF
chmod +x "$R/.git/hooks/reference-transaction"
toml "$OLD_PATH" "$NEW_PATH"
printf '[%s, %s]\n' "$OLD_ENGINE" "$NEW_ENGINE" >"$R/deploy/cloudflare/engines.json"
git -C "$R" add -A
git -C "$R" commit -q -m "new engine"
C="$(git -C "$R" rev-parse HEAD)"
PREV="$(git -C "$R" rev-parse HEAD^)"
git clone -q --bare "$R" "$tmp/origin.git"
git -C "$R" remote add origin "$tmp/origin.git"
# origin refuses pushes while $FAKE/push_fail exists (a protected tag, no permission).
cat >"$tmp/origin.git/hooks/pre-receive" <<'EOF'
#!/bin/sh
[ ! -e "$FAKE/push_fail" ] || { echo "push declined: protected tag" >&2; exit 1; }
EOF
chmod +x "$tmp/origin.git/hooks/pre-receive"
git -C "$R" fetch -q origin
git -C "$R" config gpg.format ssh
git -C "$R" config user.signingkey "$tmp/key"
# A commit that is not on main.
git -C "$R" checkout -q -b side
git -C "$R" commit -q --allow-empty -m side
SIDE="$(git -C "$R" rev-parse HEAD)"
git -C "$R" checkout -q main

## The fakes for a release that passes.

LIVE_SETTINGS='{"success": true, "result": {"compatibility_date": "2026-11-09", "compatibility_flags": [], "bindings": [{"type": "r2_bucket", "name": "WASM", "bucket_name": "celari-app-wasm"}], "logpush": false, "observability": {"enabled": true}}}'
cfput() { printf '%s\n' "$2" >"$FAKE/cf/$(san "$1")"; }
fresh() {
  rm -rf "$FAKE"
  mkdir -p "$FAKE/gh/artifact/release" "$FAKE/cf" "$FAKE/r2" "$FAKE/site"
  cp -R "$D" "$FAKE/gh/artifact/dist"
  (cd "$FAKE/gh/artifact/dist" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) >"$FAKE/gh/artifact/release/celari-dist.sha256"
  cp "$FAKE/gh/artifact/release/celari-dist.sha256" "$FAKE/gh/signed_list"
  runs "$C"
  echo true >"$FAKE/gh/pvr"
  printf 'Typecheck, unit and UI tests\tsuccess\nEngine dependencies (advisories, sources, licences)\tsuccess\nBuild WebZjs from source, production build, mainnet smoke test\tsuccess\nAttest the release hash list\tsuccess\n' >"$FAKE/gh/jobs"
  cfput accounts/acct/workers/scripts/celari-app/settings "$LIVE_SETTINGS"
  cfput accounts/acct/workers/scripts/celari-app/subdomain '{"success": true, "result": {"enabled": false, "previews_enabled": false}}'
  cfput 'accounts/acct/workers/domains?service=celari-app' '{"success": true, "result": [{"hostname": "app.celariwallet.com", "service": "celari-app"}, {"hostname": "celariwallet.com", "service": "celari-site"}]}'
  cfput 'zones?account.id=acct&per_page=50' '{"success": true, "result": [{"id": "z1"}]}'
  cfput zones/z1/workers/routes '{"success": true, "result": [{"pattern": "other.example/*", "script": "something-else"}]}'
  cfput accounts/acct/workers/scripts/celari-app/deployments '{"success": true, "result": {"deployments": [{"versions": [{"version_id": "11111111-1111-4111-8111-111111111111", "percentage": 100}]}]}}'
  cfput accounts/acct/workers/scripts '{"success": true, "result": [{"id": "celari-app", "tag": "tag1"}]}'
  cfput accounts/acct/builds/workers/tag1/triggers '{"success": true, "result": []}'
  printf 404 >"$FAKE/site/nf.code"
  printf 'content-type: text/html\n' >"$FAKE/site/nf.headers"
  printf 307 >"$FAKE/site/ix.code"
  printf 'location: /\n' >"$FAKE/site/ix.headers"
  r2store "$OLD_PATH" "$tmp/old.wasm" "$OLD_SHA"
  git -C "$R" config user.signingkey "$tmp/key"
  git -C "$R" config gpg.format ssh
  # The tags, here and on origin: only the last release's.
  local repo t
  for repo in "$R" "$tmp/origin.git"; do
    for t in $(git -C "$repo" tag --list 'app-*'); do git -C "$repo" tag -d "$t" >/dev/null; done
    git -C "$repo" update-ref "refs/tags/$BASE" "$BASE_OID"
  done
  rm -f "$FAKE/ref-updates"
}
# runs <commit>: CI's push run 901 of <commit>, and the attestation made for it.
runs() {
  printf '901\tpush\tmain\t%s\tsuccess\t.github/workflows/ci.yml\tKubudak90/Zcash-wallet\t2026-11-14T10:00:00Z\n' "$1" >"$FAKE/gh/runs"
  printf '%s\n' "$1" >"$FAKE/gh/attest_commit"
}
# one_run <field number> <value>: the run list holds run 901 as above, with one field changed
# (1 id, 2 event, 3 branch, 4 commit, 6 workflow path, 7 repository).
one_run() {
  local f=(901 push main "$C" success .github/workflows/ci.yml Kubudak90/Zcash-wallet 2026-11-14T10:00:00Z)
  f[$(($1 - 1))]="$2"
  (IFS=$'\t'; printf '%s\n' "${f[*]}") >"$FAKE/gh/runs"
}
# r2store <path> <file> <sha hex or "none">
r2store() {
  local k="$FAKE/r2/$(san "${1#/}")"
  cp "$2" "$k.bytes"
  if [ "$3" = none ]; then : >"$k.sum"; else node -e 'process.stdout.write(Buffer.from(process.argv[1], "hex").toString("base64"))' -- "$3" >"$k.sum"; fi
}
relist() { (cd "$FAKE/gh/artifact/dist" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) >"$FAKE/gh/artifact/release/celari-dist.sha256"; cp "$FAKE/gh/artifact/release/celari-dist.sha256" "$FAKE/gh/signed_list"; }

release() { bash "$R/deploy/release.sh" "$@"; }
calls() { if [ -f "$FAKE/calls" ]; then grep -c "^$1 " "$FAKE/calls"; else echo 0; fi; }
called() { [ "$(calls "$1")" -gt 0 ]; }
not_called() { [ "$(calls "$1")" = 0 ]; }
no_put() { ! grep -q '^r2 put' "$FAKE/calls" 2>/dev/null; }
no_deploy() { ! grep -q '^wrangler deploy --message' "$FAKE/calls" 2>/dev/null; }

# expect <exit status> <name> <pattern the output must match, or ""> <command...>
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
    printf '%s\n' "$out" | tail -n 25 | sed 's/^/        /'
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

TAG="app-$(date -u +%Y-%m-%d)-${C:0:7}"

## (j, k) A release that passes, then the cases that must be refused.

fresh
expect 0 "(j) a good release deploys" "Worker version: +22222222" release "$C"
check "(j) ... after one bundle (--dry-run) and one deploy" test "$(grep -c '^wrangler deploy' "$FAKE/calls")" = 2
check "(j) ... the bundle came first" test "$(grep '^wrangler' "$FAKE/calls" | head -n 1 | cut -d ' ' -f 3)" = --dry-run
check "(j) ... npm ci --ignore-scripts installed the pinned wrangler" grep -q '^npm ci --ignore-scripts' "$FAKE/calls"
check "(j) ... from the commit's lockfile" cmp -s "$FAKE/npm-lock" <(git -C "$R" show "$C:deploy/cloudflare/package-lock.json")
check "(j) ... the summary gives the rollback command, with the pinned wrangler" grep -q -x -E " +Roll back: +deploy/release\.sh --rollback 11111111-1111-4111-8111-111111111111" "$tmp/last-output"
check "(12) ... and no unpinned wrangler (npx)" bash -c '! grep -q npx "$1"' _ "$tmp/last-output"
check "(j) ... site/ held no file over 25 MiB" test ! -s "$FAKE/wrangler-big"
check "(j) ... with the commit's engines.json, both engines" cmp -s "$FAKE/wrangler-engines.json" <(git -C "$R" show "$C:deploy/cloudflare/engines.json")
check "(i3) ... the absent engine was uploaded once, with its SHA-256" test "$(grep -c "^r2 put assets/webzjs_wallet_bg-N3wN3wN3.wasm .* $NEW_SHA\$" "$FAKE/calls")" = 1
check "(i3) ... and checked again after the upload" test "$(grep -c '^r2 head assets/webzjs_wallet_bg-N3wN3wN3.wasm' "$FAKE/calls")" = 2
check "(i3) ... the R2 object now carries the checksum" test "$(cat "$FAKE/r2/$(san assets/webzjs_wallet_bg-N3wN3wN3.wasm).sum")" = "$(node -e 'process.stdout.write(Buffer.from(process.argv[1], "hex").toString("base64"))' -- "$NEW_SHA")"
check "(i) ... the engine of the last release was checked, not uploaded" bash -c '! grep -q "^r2 put assets/webzjs_wallet_bg-0ld0ld00" "$1"' _ "$FAKE/calls"
printf '# test signers\nrelease@example.invalid namespaces="git" %s\n' "$(cut -d ' ' -f 1,2 "$tmp/key.pub")" >"$tmp/signers"
# Review item 2: what makes the attestation mean "CI built this commit of main": the
# repository, the signing workflow, the ref, the commit and GitHub's own runners.
check "(c) ... gh attestation verify was asked for this repository, ci.yml, refs/heads/main, the commit, GitHub's runners" \
  grep -q -x -E -- "gh attestation verify [^ ]+/release/celari-dist\.sha256 -R Kubudak90/Zcash-wallet --signer-workflow Kubudak90/Zcash-wallet/\.github/workflows/ci\.yml --source-ref refs/heads/main --source-digest $C --deny-self-hosted-runners" "$FAKE/calls"
check "(c) ... and the artifact by its name, from this repository" grep -q -x -E -- "gh run download 901 -R Kubudak90/Zcash-wallet -n celari-release -D [^ ]+" "$FAKE/calls"
check "(k) the signed tag verifies with .github/allowed_signers" git -C "$R" -c gpg.ssh.allowedSignersFile="$tmp/signers" tag -v "$TAG"
check "(k) ... and names the run, the list's hash and the versions" bash -c '
  m="$(git -C "$1" tag -l --format="%(contents)" "$2")"
  grep -q "actions/runs/901" <<<"$m" && grep -q "celari-dist.sha256: $(sha256sum "$3" | cut -c 1-64)" <<<"$m" &&
    grep -q "Worker version: 22222222" <<<"$m" && grep -q "Previous version: 11111111" <<<"$m"' _ "$R" "$TAG" "$FAKE/gh/signed_list"
check "(k) ... it points at the released commit" test "$(git -C "$R" rev-parse "$TAG^{commit}")" = "$C"
check "(k) ... no test tag left behind" test -z "$(git -C "$R" tag --list 'celari-release-signing-test-*')"
# Review item 5: the copy of the release that outlasts CI's artifact.
released="$FAKE/gh/releases/$TAG"
check "(5) the signed tag was pushed to origin" test "$(git -C "$tmp/origin.git" rev-parse "refs/tags/$TAG")" = "$(git -C "$R" rev-parse "refs/tags/$TAG")"
check "(5) a GitHub Release of the tag, only if the tag is on origin (--verify-tag), with the list and the archive" \
  grep -q -x -E -- "gh release create $TAG -R Kubudak90/Zcash-wallet --verify-tag --title $TAG --notes-file [^ ]+ [^ ]+/celari-dist\.sha256 [^ ]+/celari-dist\.tar\.gz" "$FAKE/calls"
check "(5) ... GitHub made no tag of its own" test ! -e "$FAKE/gh/tags-made-by-github"
check "(5) ... after the deploy" bash -c '[ "$(grep -n -E "^(wrangler deploy --message|gh release create) " "$1" | cut -d : -f 2 | cut -d " " -f 1 | tr "\n" " ")" = "wrangler gh " ]' _ "$FAKE/calls"
check "(5) ... its celari-dist.sha256 is the signed list, whose SHA-256 the tag records" bash -c '
  cmp -s "$1/celari-dist.sha256" "$2" && git -C "$3" tag -l --format="%(contents)" "$4" | grep -q -x "release/celari-dist.sha256: $(sha256sum "$1/celari-dist.sha256" | cut -c 1-64)"' _ "$released" "$FAKE/gh/signed_list" "$R" "$TAG"
check "(5) ... its celari-dist.tar.gz unpacks to dist/ exactly as the list says" bash -c '
  mkdir "$2" && tar -xzf "$1/celari-dist.tar.gz" -C "$2" && [ "$(ls -A "$2")" = dist ] &&
    (cd "$2/dist" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) | cmp -s - "$1/celari-dist.sha256"' _ "$released" "$tmp/unpacked-j"
check "(5) ... the notes name the commit, the run and the list's SHA-256" bash -c 'grep -q "Commit: $2" "$1" && grep -q "actions/runs/901" "$1" && grep -q "$(sha256sum "$3" | cut -c 1-64)" "$1"' _ "$released.notes" "$C" "$FAKE/gh/signed_list"
check "(5) ... the summary gives the release, not a push left to do" bash -c 'grep -q -E "Signed tag: +$2; pushed; GitHub Release https://github.com/Kubudak90/Zcash-wallet/releases/tag/$2" "$1" && ! grep -q "git push" "$1"' _ "$tmp/last-output" "$TAG"
check "(7) ... the release tag is the only tag ref the run ever made" test "$(grep '^refs/tags/' "$FAKE/ref-updates" | LC_ALL=C sort -u)" = "refs/tags/$TAG"

check "(j) ... GH, CURL, CF_API, R2, NPM and WRANGLER in the environment were not used" test ! -e "$FAKE/old-name-used"

# Review item 9: a stand-in never replaces a real tool quietly.
fresh
expect 0 "stand-ins: the run says in capitals that it is a test" "WARNING: THIS IS A TEST RUN.*CELARI_TEST_GH.*CELARI_TEST_WRANGLER" \
  bash -c 'bash "$1" "$2" --dry-run 2>&1 | tr "\n" " "' _ "$R/deploy/release.sh" "$C"
fresh
expect 1 "stand-ins without CELARI_TEST_STANDINS=1: refused" "CELARI_TEST_GH .*is set: a stand-in would replace a real tool" \
  env -u CELARI_TEST_STANDINS bash "$R/deploy/release.sh" "$C"
check "... before anything was called" test ! -e "$FAKE/calls"
fresh
expect 1 "one stand-in alone (wrangler) without CELARI_TEST_STANDINS=1: refused" "^error: CELARI_TEST_WRANGLER is set" \
  env -u CELARI_TEST_STANDINS -u CELARI_TEST_GH -u CELARI_TEST_CF_API -u CELARI_TEST_R2 -u CELARI_TEST_CURL -u CELARI_TEST_NPM bash "$R/deploy/release.sh" "$C"
check "... before anything was called" test ! -e "$FAKE/calls"

# Without its stand-in a tool is the real one (here the guard of that name on PATH, or the
# wrangler that npm ci did not install), never the program an old variable names.
for tool in GH NPM WRANGLER CURL CF_API R2; do
  fresh
  : >"$FAKE/curl-answer"
  : >"$FAKE/curl-headers"
  expect 1 "without CELARI_TEST_$tool the run fails at the real tool" "" env -u "CELARI_TEST_$tool" bash "$R/deploy/release.sh" "$C" --dry-run
  check "... and $tool in the environment was not used instead" test ! -e "$FAKE/old-name-used"
done

# Review items 8, 10 and 11: the real Cloudflare API and R2 requests of deploy/lib.sh (no
# CELARI_TEST_CF_API or CELARI_TEST_R2), with the recording curl of $tmp/bin. The token and the R2
# key pair reach curl on its standard input, never as arguments (ps shows those); every request
# has a time limit; and the functions leave no variable behind in the caller.
libcall() {
  env -u CELARI_TEST_CF_API -u CELARI_TEST_R2 CLOUDFLARE_API_TOKEN='tok"en\S3CRET' R2_ACCESS_KEY_ID=K3YID R2_SECRET_ACCESS_KEY=R2S3CRET \
    bash -c 'set -euo pipefail; ROOT="$1"; . "$1/deploy/lib.sh" 2>/dev/null; shift; v=keep; "$@"; [ "$v" = keep ] || { echo "the caller has v=$v now"; exit 9; }' _ "$R" "$@"
}
no_secret_args() { ! grep -q -E 'S3CRET|K3YID|Bearer|Authorization' "$FAKE/curl-argv"; }
timed() { [ "$(grep -c -E -- '--connect-timeout [0-9]+ --max-time [0-9]+ ' "$FAKE/curl-argv")" = "$(wc -l <"$FAKE/curl-argv" | tr -d ' ')" ]; }

fresh
printf '{"success": true, "result": []}\n' >"$FAKE/curl-answer"
expect 0 "Cloudflare API: the answer is passed on" '"success": true' libcall cf_api accounts/acct/workers/scripts
check "... the token is not among curl's arguments" no_secret_args
printf 'header = "Authorization: Bearer tok\\"en\\\\S3CRET"\n' >"$tmp/want-stdin"
check "... it is read from standard input (--config -), quoted" bash -c 'grep -q -- "^--config - " "$1/curl-argv" && cmp -s "$1/curl-stdin" "$2"' _ "$FAKE" "$tmp/want-stdin"
check "... to api.cloudflare.com, https only" grep -q -- '--proto =https .* https://api.cloudflare.com/client/v4/accounts/acct/workers/scripts$' "$FAKE/curl-argv"
check "... --connect-timeout and --max-time" timed

fresh
printf 200 >"$FAKE/curl-answer"
printf 'Content-Length: 12\r\nx-amz-checksum-sha256: c3Vt\r\n' >"$FAKE/curl-headers"
expect 0 "R2 head: status, size and stored checksum" "^200 12 c3Vt$" libcall r2_s3 head assets/e.wasm
check "... the key pair is not among curl's arguments" no_secret_args
printf 'user = "K3YID:R2S3CRET"\n' >"$tmp/want-stdin"
check "... it is read from standard input" cmp -s "$FAKE/curl-stdin" "$tmp/want-stdin"
check "... --connect-timeout and --max-time" timed
check "... and no variable of the caller was changed (v)" libcall r2_s3 head assets/e.wasm
fresh
: >"$FAKE/curl-answer"
expect 0 "R2 get" "" libcall r2_s3 get assets/e.wasm "$tmp/got.wasm"
check "... the key pair is not among curl's arguments" no_secret_args
check "... --connect-timeout and --max-time" timed
fresh
: >"$FAKE/curl-answer"
expect 0 "R2 put" "" libcall r2_s3 put assets/e.wasm "$tmp/old.wasm" "$OLD_SHA"
check "... the key pair is not among curl's arguments" no_secret_args
check "... one PUT with the checksum, only if the key is absent" grep -q -- "-X PUT .*If-None-Match: \*.*x-amz-checksum-sha256: .*--upload-file $tmp/old.wasm " "$FAKE/curl-argv"
check "... --connect-timeout and --max-time" timed

fresh
objects_before="$(git -C "$R" count-objects -v)"
refs_before="$(git -C "$R" for-each-ref)"
expect 0 "(i3) --dry-run: everything checks out" "would upload" release "$C" --dry-run
# Review item 7: the signing check made and deleted a real tag, under --dry-run too.
check "(7) --dry-run: ... no tag ref was made, not even one deleted again" bash -c '! grep -q "^refs/tags/" "$1" 2>/dev/null' _ "$FAKE/ref-updates"
check "(7) --dry-run: ... the refs are as they were" test "$(git -C "$R" for-each-ref)" = "$refs_before"
check "(7) --dry-run: ... and no object was written to the repository" test "$(git -C "$R" count-objects -v)" = "$objects_before"
check "(l) ... the two requests to the live site have a time limit" test "$(grep -c -E -- '^curl .*--connect-timeout [0-9]+ --max-time [0-9]+ ' "$FAKE/calls")" = 2
check "(i3) --dry-run: ... no upload" no_put
check "(i3) --dry-run: ... no deploy, but a bundle" bash -c 'grep -q "^wrangler deploy --dry-run" "$1" && ! grep -q "^wrangler deploy --message" "$1"' _ "$FAKE/calls"
check "(i3) --dry-run: ... no tag" test -z "$(git -C "$R" tag --list "$TAG")"
check "(5) --dry-run: ... nothing pushed, no GitHub Release" bash -c '! grep -q "^gh release" "$1" && [ -z "$(git -C "$2" tag --list "$3")" ] && [ ! -e "$4" ]' _ "$FAKE/calls" "$tmp/origin.git" "$TAG" "$FAKE/gh/releases"

fresh
expect 1 "(a) a commit that is not on main" "not on origin/main" release "$SIDE"
check "(a) ... no gh call" not_called gh

# Review item 3: wrangler deploy uploads the version, which is live from then on, and applies
# routes and custom domains afterwards. When it fails, the script asks which version is live.
V0=00000000-0000-4000-8000-000000000000
V1=11111111-1111-4111-8111-111111111111
V2=22222222-2222-4222-8222-222222222222
no_tag() { [ -z "$(git -C "$R" tag --list "$TAG*")" ] && ! grep -q '^refs/tags/' "$FAKE/ref-updates" 2>/dev/null; }
fresh
echo fail-before >"$FAKE/wrangler-mode"
expect 1 "(3) wrangler deploy fails before its upload: the live version is unchanged, and it says so" "failed before anything changed: the live version is still $V1\." release "$C"
check "(3) ... not tagged, and it says so" bash -c 'grep -q "NOT tagged" "$1"' _ "$tmp/last-output"
check "(3) ... no tag" no_tag
fresh
echo fail-after-upload >"$FAKE/wrangler-mode"
expect 1 "(3) wrangler deploy fails after its upload (the custom domain): the new version is live, and it says so" "FAILED AFTER IT UPLOADED: version $V2 IS LIVE now \(it was $V1\)" release "$C"
check "(3) ... it does not say the live version is still the previous one" bash -c '! grep -q -E "still $2|still the" "$1"' _ "$tmp/last-output" "$V1"
check "(3) ... it gives the rollback command" grep -q -x -E " +roll back: +deploy/release\.sh --rollback $V1" "$tmp/last-output"
check "(3) ... and how to finish instead" grep -q -E "or finish: .*deploy/release\.sh $C again" "$tmp/last-output"
check "(3) ... not tagged, and it says so" bash -c 'grep -q "NOT tagged, and must not be tagged by hand" "$1"' _ "$tmp/last-output"
check "(3) ... no tag" no_tag
check "(5) ... and no GitHub Release" bash -c '! grep -q "^gh release" "$1" && [ ! -e "$2" ]' _ "$FAKE/calls" "$FAKE/gh/releases"
fresh
echo fail-unreadable >"$FAKE/wrangler-mode"
expect 1 "(3) wrangler deploy fails and the live version cannot be read: it says that, not a guess" "what is live now could not be read" release "$C"
check "(3) ... no tag" no_tag
fresh
echo no-version-id >"$FAKE/wrangler-mode"
expect 0 "(3) wrangler deploys but prints no version id: the id is Cloudflare's answer" "Worker version: +$V2" release "$C"
check "(3) ... and the tag names it" bash -c 'git -C "$1" tag -l --format="%(contents)" "$2" | grep -q -x "Worker version: $3"' _ "$R" "$TAG" "$V2"
fresh
echo other-version >"$FAKE/wrangler-mode"
expect 1 "(3) wrangler reports one version and Cloudflare serves another: stopped" "wrangler reported version $V2, but Cloudflare says the live version is '33333333-" release "$C"
check "(3) ... no tag" no_tag

# Review item 4: the security contact is GitHub private vulnerability reporting, a repository
# setting only the owner can turn on. A release says when it is off; it does not stop.
check "(4) private vulnerability reporting is on: no warning about it" bash -c '! grep -q -i "private vulnerability reporting" "$1"' _ "$tmp/last-output"
fresh
echo false >"$FAKE/gh/pvr"
expect 0 "(4) private vulnerability reporting is off: a warning, and the release goes on" "^WARNING: private vulnerability reporting is DISABLED for Kubudak90/Zcash-wallet" release "$C" --dry-run
check "(4) ... repeated at the end of the run, where it is seen" bash -c 'sed -n "/^dry run: everything checks out/,\$p" "$1" | grep -q "private vulnerability reporting is DISABLED"' _ "$tmp/last-output"
fresh
rm "$FAKE/gh/pvr"
expect 0 "(4) the setting cannot be read: said, and the release goes on" "^WARNING: could not read whether private vulnerability reporting is enabled" release "$C" --dry-run
fresh
echo false >"$FAKE/gh/pvr"
expect 0 "(4) ... a real release ends with the warning too" "Worker version: +$V2" release "$C"
check "(4) ... after the summary" bash -c 'sed -n "/^Deployed /,\$p" "$1" | grep -q "private vulnerability reporting is DISABLED"' _ "$tmp/last-output"

# Review item 5: publishing fails after the deploy and the tag. The release stands; the step
# is run again by itself, with every check of the build again.
fresh
touch "$FAKE/gh/release_fail"
expect 1 "(5) the GitHub Release cannot be made: the deploy and the tag stand, and it says how to publish" "NOT PUBLISHED .*deploy/release\.sh --publish $TAG" release "$C"
check "(5) ... the summary was printed: version, rollback" grep -q -E "^ +Roll back: +deploy/release\.sh --rollback $V1" "$tmp/last-output"
check "(5) ... the tag exists and is on origin" bash -c '[ "$(git -C "$1" rev-parse "refs/tags/$3")" = "$(git -C "$2" rev-parse "refs/tags/$3")" ]' _ "$R" "$tmp/origin.git" "$TAG"
rm "$FAKE/gh/release_fail"
expect 0 "(5) --publish <tag>: the release is made" "^Published $TAG: https://github.com/Kubudak90/Zcash-wallet/releases/tag/$TAG" release --publish "$TAG"
check "(5) ... with the signed list and the archive" bash -c 'cmp -s "$1/celari-dist.sha256" "$2" && [ -s "$1/celari-dist.tar.gz" ]' _ "$FAKE/gh/releases/$TAG" "$FAKE/gh/signed_list"
check "(5) ... after the attestation was verified again" test "$(grep -c "^gh attestation verify .*--source-digest $C " "$FAKE/calls")" = 2
check "(5) ... one deploy in all, no second tag" bash -c '[ "$(grep -c "^wrangler deploy --message" "$1")" = 1 ] && [ "$(git -C "$2" tag --list "$3*")" = "$3" ]' _ "$FAKE/calls" "$R" "$TAG"
expect 1 "(5) --publish again: GitHub has the release already, and it says to look at it" "was not published .*gh release view $TAG" release --publish "$TAG"

fresh
touch "$FAKE/push_fail"
expect 1 "(5) the tag cannot be pushed: the deploy and the tag stand, and it says how to publish" "NOT PUBLISHED .*deploy/release\.sh --publish $TAG" release "$C"
check "(5) ... no GitHub Release was asked for (gh would have made the tag itself)" bash -c '! grep -q "^gh release" "$1"' _ "$FAKE/calls"
check "(5) ... the tag is not on origin" test -z "$(git -C "$tmp/origin.git" tag --list "$TAG")"
rm "$FAKE/push_fail"
expect 0 "(5) --publish <tag> --dry-run: checks, pushes nothing" "a real run would push $TAG and make its GitHub Release" release --publish "$TAG" --dry-run
check "(5) ... nothing pushed, no GitHub Release" bash -c '! grep -q "^gh release" "$1" && [ -z "$(git -C "$2" tag --list "$3")" ]' _ "$FAKE/calls" "$tmp/origin.git" "$TAG"
# The build CI holds now is not the one the tag records.
printf 'console.log("another build")\n' >"$FAKE/gh/artifact/dist/assets/index-AAAAAAAA.js"
relist
expect 1 "(5) --publish: CI's list is not the one whose SHA-256 the tag records" "the signed tag $TAG records [0-9a-f]{64}\. This is not the build that was released" release --publish "$TAG"
check "(5) ... nothing pushed, no GitHub Release" bash -c '! grep -q "^gh release" "$1" && [ -z "$(git -C "$2" tag --list "$3")" ]' _ "$FAKE/calls" "$tmp/origin.git" "$TAG"

fresh
expect 1 "(5) --publish of a tag that is not a signed release tag" "not a release tag signed, under this name" release --publish no-such-tag
tag_at 2026-11-12 -a -m "unsigned" app-2026-11-12-unsigned "$C"
expect 1 "(5) --publish of an unsigned app-* tag" "app-2026-11-12-unsigned is not a release tag signed" release --publish app-2026-11-12-unsigned
check "(5) ... nothing pushed, no GitHub Release" bash -c '! grep -q "^gh release" "$1" 2>/dev/null && [ -z "$(git -C "$2" tag --list app-2026-11-12-unsigned)" ]' _ "$FAKE/calls" "$tmp/origin.git"
expect 1 "(5) --publish of the last release's tag, whose message records no list" "does not record the SHA-256 of release/celari-dist.sha256" release --publish "$BASE"
expect 2 "(5) --publish together with a commit: usage" "deploy/release.sh --publish <tag>" release "$C" --publish "$BASE"

# Review item 12: rolling back with the pinned wrangler (the documented way was npx wrangler).
version_known() { cfput "accounts/acct/workers/scripts/celari-app/versions/$1" "{\"success\": true, \"result\": {\"id\": \"$1\"}}"; }
live_now() { jq -r '.result.deployments[0].versions[0].version_id' "$FAKE/cf/$(san accounts/acct/workers/scripts/celari-app/deployments)"; }
fresh
version_known "$V0"
expect 0 "(12) --rollback <version id>" "^Rolled celari-app back to version $V0 \(it was $V1\)" release --rollback "$V0"
check "(12) ... npm ci --ignore-scripts, then wrangler rollback <id> --name celari-app --message" bash -c '
  [ "$(grep -E "^(npm|wrangler) " "$1" | cut -d " " -f 1-3 | tr "\n" ";")" = "npm ci --ignore-scripts;wrangler rollback $2;" ]' _ "$FAKE/calls" "$V0"
check "(12) ... with the lockfile of origin/main" cmp -s "$FAKE/npm-lock" <(git -C "$R" show "origin/main:deploy/cloudflare/package-lock.json")
check "(12) ... the version is live" test "$(live_now)" = "$V0"
check "(12) ... nothing downloaded, uploaded, deployed or tagged" bash -c '! grep -q -E "^(gh|r2|wrangler deploy) " "$1" && ! grep -q "^refs/tags/" "$2" 2>/dev/null' _ "$FAKE/calls" "$FAKE/ref-updates"
fresh
expect 1 "(12) --rollback main: not a version id" "main is not a Worker version id" release --rollback main
check "(12) ... nothing was called" test ! -e "$FAKE/calls"
fresh
expect 2 "(12) --rollback without an id: usage, with the three forms" "deploy/release.sh --rollback <version id>" release --rollback
fresh
version_known "$V0"
expect 2 "(12) --rollback together with a commit: usage" "deploy/release.sh <commit>" release "$C" --rollback "$V0"
check "(12) ... nothing was called" test ! -e "$FAKE/calls"
fresh
expect 1 "(12) --rollback to a version the Worker does not have" "celari-app has no version $V0" release --rollback "$V0"
check "(12) ... npm and wrangler were not called" bash -c '! grep -q -E "^(npm|wrangler) " "$1"' _ "$FAKE/calls"
fresh
version_known "$V1"
expect 0 "(12) --rollback to the version that is live: nothing to do" "already the live one" release --rollback "$V1"
check "(12) ... npm and wrangler were not called" bash -c '! grep -q -E "^(npm|wrangler) " "$1"' _ "$FAKE/calls"
fresh
version_known "$V0"
expect 0 "(12) --rollback --dry-run" "a real run would roll celari-app back from $V1 to $V0" release --rollback "$V0" --dry-run
check "(12) ... npm and wrangler were not called, the live version is as it was" bash -c '! grep -q -E "^(npm|wrangler) " "$1" && [ "$2" = "$3" ]' _ "$FAKE/calls" "$(live_now)" "$V1"
fresh
version_known "$V0"
echo rollback-fails >"$FAKE/wrangler-mode"
expect 1 "(12) wrangler rollback fails: it says which version is live" "did not take: Cloudflare says the live version of celari-app is $V1 \(wanted $V0" release --rollback "$V0"
fresh
version_known "$V0"
printf '\n# a local change\n' >>"$R/deploy/lib.sh"
expect 1 "(19) --rollback from a checkout whose scripts are not origin/main's" "not origin/main's, so the rollback would run code nobody reviewed" release --rollback "$V0"
check "(19) ... npm and wrangler were not called" bash -c '! grep -q -E "^(npm|wrangler) " "$1" 2>/dev/null' _ "$FAKE/calls"
fresh
expect 1 "(19) --publish from a checkout whose scripts are not origin/main's" "not origin/main's: run it from a clean checkout of origin/main" release --publish "$BASE"
check "(19) ... gh was not called, nothing pushed" bash -c '! grep -q "^gh " "$1" 2>/dev/null' _ "$FAKE/calls"
git -C "$R" checkout -q -- deploy/lib.sh
# A release, then a rollback to the version before it, then forward again to the release's.
fresh
version_known "$V1"
version_known "$V2"
expect 0 "(12) a release ..." "" release "$C"
expect 0 "(12) ... rolled back to the version before it: no release tag names that one" "no signed release tag names version $V1" release --rollback "$V1"
expect 0 "(12) ... and forward again: the release is named, with the command that checks it" "version $V2 is release $TAG \(commit $C\)" release --rollback "$V2"
check "(12) ... verify-live for that commit" grep -q -x -E " +Check now: +scripts/verify-live\.sh --commit $C" "$tmp/last-output"

# Review item 19: the scripts that run are the checkout's files.
fresh
printf '\n# a local change\n' >>"$R/deploy/lib.sh"
expect 1 "(19) deploy/lib.sh of the checkout is neither origin/main's nor the commit's" "neither origin/main's nor .*code nobody reviewed" release "$C"
check "(19) ... refused before any gh, R2 or wrangler call" bash -c '! grep -q -E "^(gh|r2|wrangler|cf-api) " "$1" 2>/dev/null' _ "$FAKE/calls"
fresh
expect 1 "(19) --dry-run: reported as a refusal of a real run" "WOULD REFUSE: deploy/release.sh or deploy/lib.sh" release "$C" --dry-run
git -C "$R" checkout -q -- deploy/lib.sh
fresh
printf '\n# a local change\n' >>"$R/deploy/release.sh"
expect 1 "(19) deploy/release.sh of the checkout is neither origin/main's nor the commit's" "neither origin/main's nor" release "$C"
git -C "$R" checkout -q -- deploy/release.sh

# Review item 20: the tag's name is settled before the deploy.
fresh
git -C "$R" tag -s -m "an earlier release today" "$TAG" "$C"
earlier="$(git -C "$R" rev-parse "refs/tags/$TAG")"
git -C "$R" push -q origin "refs/tags/$TAG"
git -C "$R" tag -d "$TAG" >/dev/null
expect 0 "(20) a second release of the commit on the same day (the first tag only on origin): tagged $TAG-2" "Signed tag: +$TAG-2;" release "$C"
check "(20) ... the name was announced before the deploy" bash -c 'grep -n -E "^release tag: $2-2$|Uploaded celari-app" "$1" | head -n 1 | grep -q "release tag"' _ "$tmp/last-output" "$TAG"
check "(20) ... one deploy" test "$(grep -c '^wrangler deploy --message' "$FAKE/calls")" = 1
check "(20) ... the new tag is signed and points at the commit" bash -c 'git -C "$1" -c gpg.ssh.allowedSignersFile="$2" tag -v "$3-2" && [ "$(git -C "$1" rev-parse "$3-2^{commit}")" = "$4" ]' _ "$R" "$tmp/signers" "$TAG" "$C"
check "(20) ... the earlier tag is as it was" test "$(git -C "$R" rev-parse "refs/tags/$TAG")" = "$earlier"
expect 0 "(20) ... and a third one: $TAG-3" "Signed tag: +$TAG-3;" release "$C"

fresh
git -C "$R" config --unset user.signingkey
expect 1 "(n) no signing key" "must be signed" release "$C"
check "(n) ... refused before any gh, R2 or wrangler call" bash -c '! grep -q -E "^(gh|r2|wrangler|cf-api) " "$1" 2>/dev/null' _ "$FAKE/calls"
check "(n) ... and no tag" test -z "$(git -C "$R" tag --list "$TAG")"

fresh
git -C "$R" config user.signingkey "$tmp/otherkey"
expect 1 "(n) a signing key .github/allowed_signers does not trust" "not one .github/allowed_signers trusts" release "$C"
check "(n) ... no R2 or wrangler call" bash -c '! grep -q -E "^(r2|wrangler) " "$1" 2>/dev/null' _ "$FAKE/calls"

fresh
git -C "$R" config gpg.format openpgp
expect 1 "(n) a GPG signing setup (tags are checked against SSH allowed_signers)" "not ssh" release "$C"

fresh
printf '901\tpull_request\tfeature\t%s\tsuccess\t.github/workflows/ci.yml\tKubudak90/Zcash-wallet\t2026-11-14T10:00:00Z\n902\tpush\tother\t%s\tsuccess\t.github/workflows/ci.yml\tKubudak90/Zcash-wallet\t2026-11-14T10:00:00Z\n903\tpush\tmain\t%s\tsuccess\t.github/workflows/ci.yml\tsomeone/fork\t2026-11-14T10:00:00Z\n' "$C" "$C" "$C" >"$FAKE/gh/runs"
expect 1 "(b) only a pull request run, a push of another branch and a fork's run" "no push run of .* whose jobs" release "$C"
check "(b) ... nothing downloaded" bash -c '! grep -q "^gh run download" "$1"' _ "$FAKE/calls"

# Review item 15: each check of a run by itself, on a run that is good in everything else.
fresh
one_run 2 workflow_dispatch
expect 1 "(b) a manual run of main at the commit (event)" "not used: run 901 \(workflow_dispatch of main" release "$C"
check "(b) ... nothing downloaded" bash -c '! grep -q "^gh run download" "$1"' _ "$FAKE/calls"
fresh
one_run 3 release-candidate
expect 1 "(b) a push of another branch at the commit (branch)" "not used: run 901 \(push of release-candidate" release "$C"
check "(b) ... nothing downloaded" bash -c '! grep -q "^gh run download" "$1"' _ "$FAKE/calls"
fresh
one_run 4 "$PREV"
expect 1 "(b) a push run of main at another commit (head_sha)" "not used: run 901 \(push of main at $PREV" release "$C"
check "(b) ... nothing downloaded" bash -c '! grep -q "^gh run download" "$1"' _ "$FAKE/calls"
fresh
one_run 6 .github/workflows/other.yml
expect 1 "(b) a push run of another workflow (path)" "not used: run 901 .*\.github/workflows/other\.yml" release "$C"
check "(b) ... nothing downloaded" bash -c '! grep -q "^gh run download" "$1"' _ "$FAKE/calls"
fresh
one_run 7 someone/Zcash-wallet
expect 1 "(b) a push run in a fork (repository)" "not used: run 901 .*someone/Zcash-wallet" release "$C"
check "(b) ... nothing downloaded" bash -c '! grep -q "^gh run download" "$1"' _ "$FAKE/calls"
fresh
one_run 1 '901 -R someone/fork'
expect 1 "(b) a run id that is not a number" "no push run of .* whose jobs" release "$C"
check "(b) ... nothing downloaded" bash -c '! grep -q "^gh run download" "$1"' _ "$FAKE/calls"

fresh
printf '901\tpush\tmain\t%s\tsuccess\t.github/workflows/ci.yml\tKubudak90/Zcash-wallet\t2026-11-14T10:00:00Z\n905\tpush\tmain\t%s\tsuccess\t.github/workflows/ci.yml\tKubudak90/Zcash-wallet\t2026-11-14T12:00:00Z\n' "$C" "$C" >"$FAKE/gh/runs"
expect 0 "several push runs (re-runs): the newest is used, all are printed" "several push runs of .* passed" release "$C" --dry-run
check "... run 905 was downloaded" grep -q '^gh run download 905 ' "$FAKE/calls"

# Release gating names the jobs that build, test and attest; the advisory job is not one of
# them (DECISIONS, D1-R16): a new RustSec advisory must not block an urgent fix.
fresh
printf '901\tpush\tmain\t%s\tfailure\t.github/workflows/ci.yml\tKubudak90/Zcash-wallet\t2026-11-14T10:00:00Z\n' "$C" >"$FAKE/gh/runs"
sed -i.bak 's/^\(Engine dependencies.*\)	success$/\1	failure/' "$FAKE/gh/jobs"
expect 0 "a push run whose advisory job failed, all release jobs passed" "CI run 901" release "$C" --dry-run
fresh
printf '901\tpush\tmain\t%s\tfailure\t.github/workflows/ci.yml\tKubudak90/Zcash-wallet\t2026-11-14T10:00:00Z\n' "$C" >"$FAKE/gh/runs"
sed -i.bak 's/^\(Build WebZjs.*\)	success$/\1	failure/' "$FAKE/gh/jobs"
expect 1 "a push run whose build and smoke test job failed" "no push run of .* whose jobs" release "$C"
check "... nothing downloaded" bash -c '! grep -q "^gh run download" "$1"' _ "$FAKE/calls"
fresh
grep -v '^Attest' "$FAKE/gh/jobs" >"$FAKE/gh/jobs.new" && mv "$FAKE/gh/jobs.new" "$FAKE/gh/jobs"
expect 1 "a push run without the attest job" "no push run of .* whose jobs" release "$C"
fresh
printf '901\tpush\tmain\t%s\tsuccess\t.github/workflows/ci.yml\tKubudak90/Zcash-wallet\t2026-11-14T10:00:00Z\n905\tpush\tmain\t%s\tfailure\t.github/workflows/ci.yml\tKubudak90/Zcash-wallet\t2026-11-14T12:00:00Z\n' "$C" "$C" >"$FAKE/gh/runs"
printf 'Build WebZjs from source, production build, mainnet smoke test\tcancelled\n' >"$FAKE/gh/jobs.905"
expect 0 "a newer re-run that was cancelled: the older passing run is used" "CI run 901" release "$C" --dry-run

# Without filter=latest GitHub lists the jobs of every attempt: the first attempt's passed
# build must not stand in for the failed build of the re-run.
fresh
cp "$FAKE/gh/jobs" "$FAKE/gh/jobs.all"
sed -i.bak 's/^\(Build WebZjs.*\)	success$/\1	failure/' "$FAKE/gh/jobs"
cat "$FAKE/gh/jobs" >>"$FAKE/gh/jobs.all"
expect 1 "a run whose latest attempt failed the build after an earlier attempt passed (filter=latest)" "no push run of .* whose jobs" release "$C"
check "... nothing downloaded" bash -c '! grep -q "^gh run download" "$1"' _ "$FAKE/calls"

fresh
printf '%s\n' "$PREV" >"$FAKE/gh/attest_commit"
expect 1 "(c) the attestation of this list was made for another commit (--source-digest)" "does not verify for $C" release "$C"
check "(c) ... wrangler never called, R2 never read" bash -c '! grep -q -E "^(wrangler|r2) " "$1"' _ "$FAKE/calls"

# Seen on 2026-12-28: a gh that names the option was now and then taken for one that does not,
# because the check stopped reading before gh had finished writing (fake-gh.sh's long help).
fresh
expect 0 "(c) gh goes on writing its help after --source-digest: it is not taken for an old gh" "everything checks out" release "$C" --dry-run

fresh
touch "$FAKE/gh/old_gh"
expect 1 "(c) a gh whose attestation verify has no --source-digest" "update gh" release "$C"
check "(c) ... nothing downloaded, wrangler never called, R2 never read" bash -c '! grep -q -E "^(gh run download|wrangler|r2) " "$1"' _ "$FAKE/calls"

fresh
touch "$FAKE/gh/attest_fail"
expect 1 "(c) the attestation does not verify" "does not verify" release "$C"
check "(c) ... wrangler never called, R2 never read" bash -c '! grep -q -E "^(wrangler|r2) " "$1"' _ "$FAKE/calls"

fresh
printf 'x\n' >>"$FAKE/gh/artifact/release/celari-dist.sha256"
expect 1 "(c) the list was changed after it was signed" "does not verify" release "$C"

fresh
printf 'extra' >"$FAKE/gh/artifact/dist/assets/extra.js"
expect 1 "(d) a dist/ file that is not in the signed list" "does not match release/celari-dist.sha256" release "$C"
check "(d) ... no deploy" no_deploy

fresh
ln -s index.html "$FAKE/gh/artifact/dist/link.html"
expect 1 "(e) a symlink in dist/" "not regular files" release "$C"

fresh
printf 'console.log("app!")\n' >"$FAKE/gh/artifact/dist/assets/index-AAAAAAAA.js"
expect 1 "(f) one changed byte of a script" "does not match release/celari-dist.sha256" release "$C"

fresh
mkdir "$FAKE/gh/artifact/extra"
expect 1 "(g) an extra top-level directory in the artifact" "exactly dist/ and release" release "$C"

fresh
printf 'other wasm' >"$FAKE/gh/artifact/dist/assets/webzjs_keys_bg-K3ysK3ys.wasm"
relist
expect 1 "(h) a wasm that is not in the commit's scripts/webzjs-vendor.sha256 (list signed)" "not in scripts/webzjs-vendor.sha256" release "$C"
check "(h) ... no R2 or wrangler call" bash -c '! grep -q -E "^(r2|wrangler) " "$1"' _ "$FAKE/calls"

# Reviewer item 11: a refusal always says why (grep | cut under pipefail used to end the script
# before its message), and names in the artifact are printed as they are, never expanded.
fresh
rm "$FAKE/gh/artifact/dist/assets/"*.wasm
relist
expect 1 "a signed list without any wasm: refused with its reason" "lists no \.wasm" release "$C"

fresh
mkdir "$FAKE/gh/artifact/*" "$tmp/cwd"
touch "$tmp/cwd/EXPANDED"
expect 1 "(g) an extra top-level entry named *: printed as it is, not expanded in the working directory" \
  'it holds: \./\* \./dist \./release release/celari-dist\.sha256' bash -c 'cd "$1" && bash "$2" "$3"' _ "$tmp/cwd" "$R/deploy/release.sh" "$C"

fresh
sed -i.bak 's/frame-ancestors/frame-ancestors-x/' "$FAKE/gh/artifact/dist/_headers"
rm "$FAKE/gh/artifact/dist/_headers.bak"
relist
expect 1 "dist/_headers that is not the commit's public/_headers" "_headers is not public/_headers" release "$C"

fresh
sed -i.bak 's/http-equiv="Content-Security-Policy" content="/&script-src * ; /' "$FAKE/gh/artifact/dist/index.html"
rm "$FAKE/gh/artifact/dist/index.html.bak"
relist
expect 1 "a page whose CSP <meta> is not the commit's CSP (list signed)" "CSP <meta> of dist/index.html is not the CSP of" release "$C"
check "... no R2 or wrangler call" bash -c '! grep -q -E "^(r2|wrangler) " "$1"' _ "$FAKE/calls"

fresh
{ head -c 26214400 /dev/zero; printf 'enginf'; } >"$tmp/other.wasm"
r2store "$NEW_PATH" "$tmp/other.wasm" "$(sha "$tmp/other.wasm")"
expect 1 "(i) the R2 key exists with other bytes (and their own checksum)" "another SHA-256 checksum" release "$C"
check "(i) ... nothing uploaded" no_put
check "(i) ... no deploy" no_deploy

fresh
r2store "$NEW_PATH" "$tmp/other.wasm" "$NEW_SHA"
expect 1 "(i) the R2 key has the right size and checksum but other bytes" "do not hash to" release "$C"
check "(i) ... nothing uploaded" no_put

fresh
r2store "$NEW_PATH" "$D$NEW_PATH" none
expect 1 "(i2) the R2 key has the right bytes but no SHA-256 checksum" "without a SHA-256 checksum" release "$C"
check "(i2) ... nothing uploaded, no deploy" bash -c '! grep -q -E "^(r2 put|wrangler deploy --message)" "$1"' _ "$FAKE/calls"

fresh
r2store "$NEW_PATH" "$D$NEW_PATH" "$NEW_SHA"
expect 0 "(i) the R2 key already holds this engine: checked, not uploaded again" "R2 ok +assets/webzjs_wallet_bg-N3wN3wN3" release "$C"
check "(i) ... no put" no_put

fresh
rm "$FAKE/r2/$(san "${OLD_PATH#/}").bytes"
expect 1 "an engine of an earlier release is missing from R2" "from an earlier release\) is missing" release "$C"

fresh
cfput accounts/acct/workers/scripts/celari-app/settings "$(jq -c '.result.compatibility_date = "2025-01-01"' <<<"$LIVE_SETTINGS")"
expect 1 "(l) the live compatibility_date differs" "DIFFERS +compatibility_date" release "$C"
check "(l) ... nothing uploaded, no deploy" bash -c '! grep -q -E "^(r2 put|wrangler)" "$1"' _ "$FAKE/calls"
fresh
cfput accounts/acct/workers/scripts/celari-app/settings "$(jq -c '.result.compatibility_date = "2025-01-01"' <<<"$LIVE_SETTINGS")"
expect 0 "(l) ... deployed with --accept-config-change" "accept-config-change" release "$C" --accept-config-change

fresh
printf 'content-type: text/plain\n' >"$FAKE/site/nf.headers"
expect 1 "(l) the live not_found_handling differs (no 404 page)" "DIFFERS +not_found_handling" release "$C"

fresh
printf 200 >"$FAKE/site/nf.code"
expect 1 "(l) the live not_found_handling differs (SPA fallback)" 'not_found_handling: live "single-page-application"' release "$C"

fresh
cfput accounts/acct/workers/scripts/celari-app/subdomain '{"success": true, "result": {"enabled": true, "previews_enabled": false}}'
expect 1 "(l) workers.dev differs, and it is not undone by a rollback" "workers_dev: live true.*NOT restore" release "$C"

fresh
cfput 'accounts/acct/workers/domains?service=celari-app' '{"success": true, "result": []}'
cfput zones/z1/workers/routes '{"success": true, "result": [{"pattern": "app.celariwallet.com/*", "script": "celari-app"}]}'
expect 1 "(l) a zone route instead of the custom domain" "DIFFERS +routes" release "$C"

fresh
cfput accounts/acct/builds/workers/tag1/triggers '{"success": true, "result": [{"trigger_uuid": "t", "branch_includes": ["main"]}]}'
expect 1 "(m) the Worker is connected to Workers Builds (Git)" "Workers Builds" release "$C"
check "(m) ... nothing uploaded, no deploy" bash -c '! grep -q -E "^(r2 put|wrangler)" "$1"' _ "$FAKE/calls"
fresh
rm "$FAKE/cf/$(san accounts/acct/builds/workers/tag1/triggers)"
expect 1 "(m) the Workers Builds triggers cannot be read" "could not read the Workers Builds triggers" release "$C" --accept-config-change

fresh
cfput accounts/acct/workers/scripts/celari-app/deployments '{"success": true, "result": {"deployments": [{"versions": [{"version_id": "a", "percentage": 50}, {"version_id": "b", "percentage": 50}]}]}}'
expect 1 "a gradual deployment in progress" "gradual deployment" release "$C"

# Commits on main that change deploy/cloudflare/. Each needs its own run and artifact.
commit_on_main() {
  git -C "$R" add -A
  git -C "$R" commit -q -m "$1"
  git -C "$R" push -q origin main
  git -C "$R" rev-parse HEAD
}
reset_main() {
  git -C "$R" reset -q --hard "$C"
  git -C "$R" push -q -f origin main
}

fresh
sed -i.bak 's/^compatibility_date = "\(.*\)"$/compatibility_date = "\1" # UNCONFIRMED/' "$R/deploy/cloudflare/wrangler.toml"
rm "$R/deploy/cloudflare/wrangler.toml.bak"
U="$(commit_on_main "unconfirmed")"
runs "$U"
expect 1 "wrangler.toml still has UNCONFIRMED settings" "UNCONFIRMED" release "$U" --accept-config-change
check "... no R2 or wrangler call" bash -c '! grep -q -E "^(r2|wrangler) " "$1"' _ "$FAKE/calls"
fresh
runs "$U"
expect 1 "--dry-run with UNCONFIRMED settings: reports it, still bundles, exits 1" "WOULD REFUSE: wrangler.toml" release "$U" --dry-run
check "... and it bundled" grep -q '^wrangler deploy --dry-run' "$FAKE/calls"
reset_main

fresh
toml "$NEW_PATH"
printf '[%s]\n' "$NEW_ENGINE" >"$R/deploy/cloudflare/engines.json"
X="$(commit_on_main "drop the old engine")"
runs "$X"
expect 1 "(R15) engines.json dropped an engine of the last release" "only grows" release "$X"
check "(6) ... the last release is the signed tag, by name" grep -q -F "of the last release ($BASE, signed)" "$tmp/last-output"

# Review item 6: what counts as the last release. The commit to release ($X) dropped the old
# engine; a tag that is not a signed release must not make that pass.
fresh
runs "$X"
git -C "$R" tag -d "$BASE" >/dev/null
expect 1 "(6) the last release's tag is only on origin: fetched, and it is the baseline" "only grows" release "$X"

fresh
runs "$X"
tag_at 2026-11-10 -a -m "not a release" app-2026-11-10-fake000 "$X"
git -C "$R" push -q origin refs/tags/app-2026-11-10-fake000
expect 1 "(6) a newer unsigned app-* tag (its engines.json is short) is not the baseline" "only grows" release "$X"
check "(6) ... it is named as ignored" grep -q "^ignoring tag app-2026-11-10-fake000: not signed" "$tmp/last-output"

fresh
runs "$X"
git -C "$R" config user.signingkey "$tmp/otherkey"
tag_at 2026-11-10 -s -m "not a release" app-2026-11-10-fake000 "$X"
git -C "$R" config user.signingkey "$tmp/key"
expect 1 "(6) nor is one signed by a key that .github/allowed_signers does not list" "only grows" release "$X"
check "(6) ... it is named as ignored" grep -q "^ignoring tag app-2026-11-10-fake000: not signed" "$tmp/last-output"

fresh
runs "$X"
for repo in "$R" "$tmp/origin.git"; do git -C "$repo" tag -d "$BASE" >/dev/null; done
tag_at 2026-11-01 -a -m "unsigned" "$BASE" "$PREV"
git -C "$R" push -q origin "refs/tags/$BASE"
expect 0 "(6) the only app-* tag is unsigned: no baseline, said in capitals" "^NO BASELINE: origin/main has no signed app-\* release tag" release "$X" --dry-run
check "(6) ... and the tag is named as ignored" grep -q "^ignoring tag $BASE: not signed" "$tmp/last-output"

fresh
runs "$X"
for repo in "$R" "$tmp/origin.git"; do git -C "$repo" tag -d "$BASE" >/dev/null; done
expect 0 "(6) no app-* tag at all (the first release): no baseline, said in capitals" "^NO BASELINE" release "$X" --dry-run
reset_main

fresh
printf '\n# a later change on main\n' >>"$R/deploy/lib.sh"
Z="$(commit_on_main "a later release script")"
git -C "$R" reset -q --hard "$C"
expect 0 "(19) the checkout's scripts are the released commit's and origin/main has later ones: said, allowed" "are those of ${C:0:12}; origin/main has other ones" release "$C" --dry-run
reset_main

fresh
toml "$OLD_PATH"
printf '[%s]\n' "$OLD_ENGINE" >"$R/deploy/cloudflare/engines.json"
Y="$(commit_on_main "engine not listed")"
runs "$Y"
expect 1 "the engine of this build is not in engines.json: refused, with the entry to add" "add \{\"path\": \"$NEW_PATH\", \"size\": $NEW_SIZE" release "$Y"
reset_main

echo "$passed passed, $failed failed"
[ "$failed" = 0 ]
