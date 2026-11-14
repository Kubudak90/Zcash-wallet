#!/usr/bin/env bash
# Checks scripts/check-pins.sh and scripts/fetch-vendor-list.sh (audit 2026-11-14, L15) with a
# stand-in gh, in throwaway checkouts: nothing goes to the network and this checkout's
# scripts/ is not touched. Needs bash >= 4, git and sha256sum or shasum. Where a bash 3.x is
# installed too (macOS: /bin/bash), check-pins.sh is also run with it.
#
# Usage: scripts/test-check-pins.sh     (exit status 0 only if every case passes)
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"
passed=0
failed=0

# The stand-in: answers from files in $FAKE_GH, logs every call to $FAKE_GH/calls, and
# returns page 1 of a listing only, unless --paginate is given.
cat >"$tmp/bin/fake-gh" <<'STANDIN'
#!/usr/bin/env bash
set -u
printf '%s\n' "$*" >>"$FAKE_GH/calls"
paginate=0
args=()
for a in "$@"; do
  if [ "$a" = --paginate ]; then paginate=1; else args+=("$a"); fi
done
set -- "${args[@]}"
pages() { cat "$FAKE_GH/$1.1" 2>/dev/null; [ "$paginate" = 0 ] || cat "$FAKE_GH/$1.2" 2>/dev/null; true; }
nf() { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
case "$1" in
  api)
    p="$2"
    if [[ "$p" =~ ^repos/[^/]+/[^/]+$ ]]; then
      [ -f "$FAKE_GH/default_branch" ] || nf
      cat "$FAKE_GH/default_branch"
    elif [[ "$p" =~ ^repos/[^/]+/[^/]+/branches$ ]]; then
      pages branches
    elif [[ "$p" =~ ^repos/[^/]+/[^/]+/tags$ ]]; then
      pages tags
    elif [[ "$p" =~ ^repos/[^/]+/[^/]+/compare/(.+)\.\.\.([0-9a-f]+)$ ]]; then
      line="$(grep -F -x -- "${BASH_REMATCH[1]} ${BASH_REMATCH[2]} identical" "$FAKE_GH/compare" 2>/dev/null ||
        grep -F -x -- "${BASH_REMATCH[1]} ${BASH_REMATCH[2]} behind" "$FAKE_GH/compare" 2>/dev/null ||
        grep -F -x -- "${BASH_REMATCH[1]} ${BASH_REMATCH[2]} diverged" "$FAKE_GH/compare" 2>/dev/null ||
        grep -F -x -- "${BASH_REMATCH[1]} ${BASH_REMATCH[2]} ahead" "$FAKE_GH/compare" 2>/dev/null)" || nf
      echo "${line##* }"
    elif [[ "$p" =~ ^repos/[^/]+/[^/]+/actions/runs/[0-9]+$ ]]; then
      cat "$FAKE_GH/run"
    else
      nf
    fi
    ;;
  run)
    [ "$2" = download ] || nf
    dir=""
    while [ "$#" -gt 0 ]; do
      if [ "$1" = -D ]; then dir="$2"; shift; fi
      shift
    done
    mkdir -p "$dir"
    bash "$FAKE_GH/download" "$dir"
    ;;
  *) nf ;;
esac
STANDIN
# On PATH under the real name, so nothing real runs if the stand-in is not used; and the name
# the stand-in had before (GH), which must not be read any more (review of the release
# pipeline, item 9).
printf '#!/bin/sh\necho "the real gh was called: $*" >&2\nexit 97\n' >"$tmp/bin/gh"
printf '#!/bin/sh\necho "$*" >>"%s/old-name-used"\nexit 96\n' "$tmp" >"$tmp/bin/old-name"
chmod +x "$tmp/bin/"*
if ! command -v sha256sum >/dev/null; then
  printf '#!/bin/sh\nexec shasum -a 256 "$@"\n' >"$tmp/bin/sha256sum"
  chmod +x "$tmp/bin/sha256sum"
fi
export PATH="$tmp/bin:$PATH" CELARI_TEST_STANDINS=1 CELARI_TEST_GH="$tmp/bin/fake-gh" GH="$tmp/bin/old-name"

# expect <exit status> <name> <command...>
expect() {
  local want="$1" name="$2" out got
  shift 2
  out="$("$@" 2>&1)"
  got=$?
  if [ "$got" = "$want" ]; then
    echo "ok      $name"
    passed=$((passed + 1))
  else
    echo "FAILED  $name: exit $got, expected $want"
    printf '%s\n' "$out" | sed 's/^/        /'
    failed=$((failed + 1))
  fi
}
# check <name> <condition...>
check() {
  local name="$1"
  shift
  if "$@"; then
    echo "ok      $name"
    passed=$((passed + 1))
  else
    echo "FAILED  $name"
    failed=$((failed + 1))
  fi
}

W=a50df944c32243cb8da9f86e7d52cb65ac926439 # the WebZjs pin
T=9e432077948d927d49373d1d039c23447d3648df # the wasm_thread pin
X=1111111111111111111111111111111111111111

## scripts/check-pins.sh

# A checkout with build-webzjs.sh's two pins and the two lockfiles; $1 is the wasm_thread
# source line of engine/webzjs.Cargo.lock, $2 extra lines for the other lockfile.
pins_checkout() {
  local r="$tmp/pins"
  rm -rf "$r" "$tmp/gh"
  mkdir -p "$r/scripts" "$r/engine/zcash_client_memory" "$tmp/gh"
  cp "$ROOT/scripts/check-pins.sh" "$r/scripts/"
  printf 'set -e\nWEBZJS_REPO="https://github.com/ChainSafe/WebZjs"\nWEBZJS_COMMIT="%s"\n' "$W" >"$r/scripts/build-webzjs.sh"
  printf '[[package]]\nname = "a"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n\n[[package]]\nname = "wasm_thread"\n%s\n' "$1" \
    >"$r/engine/webzjs.Cargo.lock"
  printf '[[package]]\nname = "b"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n%s' "${2:-}" \
    >"$r/engine/zcash_client_memory/Cargo.lock"
  echo main >"$tmp/gh/default_branch"
  printf 'main\nb1\n' >"$tmp/gh/branches.1"
  printf 'ec2/bundler\nb3\n' >"$tmp/gh/branches.2"
  printf 'v1\n' >"$tmp/gh/tags.1"
  : >"$tmp/gh/tags.2"
  printf 'main %s identical\n' "$W" >"$tmp/gh/compare"
  export FAKE_GH="$tmp/gh"
}
pins() { bash "$tmp/pins/scripts/check-pins.sh"; }
rev="source = \"git+https://github.com/ec2/wasm_thread?rev=$T#$T\""

pins_checkout "$rev"
printf 'main %s diverged\nb1 %s diverged\nec2/bundler %s behind\n' "$T" "$T" "$T" >>"$tmp/gh/compare"
expect 0 "check-pins: behind a non-default branch on page 2 of the listing (--paginate)" pins
check "check-pins: the default branch is asked first" test "$(grep -m 1 "compare/.*\.\.\.$T" "$tmp/gh/calls")" = "api repos/ec2/wasm_thread/compare/main...$T --jq .status"

pins_checkout "$rev"
printf 'main %s diverged\nb1 %s diverged\nec2/bundler %s diverged\nb3 %s ahead\nv1 %s diverged\n' "$T" "$T" "$T" "$T" "$T" >>"$tmp/gh/compare"
expect 1 "check-pins: diverged from (or ahead of) every branch and tag" pins
check "check-pins: ... after asking every branch and tag" grep -q "compare/v1\.\.\.$T" "$tmp/gh/calls"

pins_checkout "$rev"
expect 1 "check-pins: every compare answers 404" pins

pins_checkout "$rev"
printf 'v1 %s behind\n' "$T" >>"$tmp/gh/compare"
expect 0 "check-pins: on a tag only" pins

pins_checkout "source = \"git+https://gitlab.com/ec2/wasm_thread?rev=$T#$T\""
printf 'main %s identical\n' "$T" >>"$tmp/gh/compare"
expect 1 "check-pins: a host other than github.com" pins

pins_checkout "$rev" "source = \"git+https://github.com/o/r?branch=main#$X\"
"
printf 'main %s identical\n' "$T" >>"$tmp/gh/compare"
printf 'b1 %s diverged\n' "$X" >>"$tmp/gh/compare"
expect 1 "check-pins: a ?branch= source is checked, not skipped" pins
check "check-pins: ... its commit was compared" grep -q "repos/o/r/compare/main\.\.\.$X" "$tmp/gh/calls"

pins_checkout "$rev" "source = \"git+https://github.com/o/r?tag=v1#$X\"
source = \"git+https://github.com/o/r.git#$X\"
"
printf 'main %s identical\nmain %s behind\n' "$T" "$X" >>"$tmp/gh/compare"
expect 0 "check-pins: ?tag= and query-less sources on the default branch" pins

pins_checkout "$rev" "source = \"git+https://github.com/o/r?rev=abc\"
"
printf 'main %s identical\n' "$T" >>"$tmp/gh/compare"
expect 1 "check-pins: a git source it cannot parse (no #commit)" pins

pins_checkout "source = \"git+https://github.com/ec2/wasm_thread?rev=abc#abc\""
expect 1 "check-pins: a short commit id" pins

pins_checkout "$rev"
printf 'main %s identical\n' "$T" >>"$tmp/gh/compare"
sed -i.bak '/WEBZJS_COMMIT/d' "$tmp/pins/scripts/build-webzjs.sh"
expect 1 "check-pins: build-webzjs.sh without WEBZJS_COMMIT" pins

pins_checkout "$rev"
printf 'main %s identical\n' "$T" >>"$tmp/gh/compare"
expect 0 "check-pins: the real pins on the default branch" pins

# The same commit in both lockfiles (two crates of one repository) is one pin.
pins_checkout "$rev" "$rev
"
printf 'main %s identical\n' "$T" >>"$tmp/gh/compare"
expect 0 "check-pins: a commit that both lockfiles pin" pins
check "check-pins: ... is asked about once, and reported once" bash -c '[ "$(grep -c "compare/main\.\.\.$2" "$1")" = 1 ] && [ "$(bash "$3" 2>/dev/null | grep -c "^ok .* $2 ")" = 1 ]' _ "$tmp/gh/calls" "$T" "$tmp/pins/scripts/check-pins.sh"

# Review of the release pipeline, item 9: the stand-in for gh is named and announced.
check "check-pins: GH in the environment is not read" test ! -e "$tmp/old-name-used"
pins_checkout "$rev"
printf 'main %s identical\n' "$T" >>"$tmp/gh/compare"
expect 0 "check-pins: a run with the stand-in says that it is a test" bash -c 'bash "$1" 2>&1 | grep -q "^WARNING: THIS IS A TEST RUN"' _ "$tmp/pins/scripts/check-pins.sh"
pins_checkout "$rev"
expect 2 "check-pins: CELARI_TEST_GH without CELARI_TEST_STANDINS=1 is refused" env -u CELARI_TEST_STANDINS bash "$tmp/pins/scripts/check-pins.sh"
check "check-pins: ... before gh was asked anything" test ! -e "$tmp/gh/calls"
expect 1 "check-pins: without CELARI_TEST_GH it is the real gh (here: the guard on PATH), not \$GH" env -u CELARI_TEST_GH bash "$tmp/pins/scripts/check-pins.sh"
check "check-pins: ... GH in the environment was not used instead" test ! -e "$tmp/old-name-used"

# Review item 21: check-pins.sh runs with the bash macOS ships (3.2: no mapfile, and an empty
# array is an unbound variable under set -u); audit-engine.sh needs bash 4 and says so at once.
no_bash4_only() { ! grep -v '^[[:space:]]*#' "$1" | grep -q -E '(^|[^[:alnum:]_])(mapfile|readarray|coproc)([^[:alnum:]_]|$)|declare -A|local -A|\|&|&>>|\$\{[A-Za-z_]+(,,|\^\^)'; }
check "check-pins.sh uses nothing that needs bash 4 (mapfile, readarray, ...)" no_bash4_only "$ROOT/scripts/check-pins.sh"
check "audit-engine.sh stops on bash < 4 before it does anything" bash -c '
  guard="$(grep -n -m 1 "BASH_VERSINFO\[0\]}\" -lt 4" "$1" | cut -d : -f 1)"
  first="$(grep -n -m 1 -E "^(WEBZJS_PREPARE_ONLY=|rustup |cargo |mapfile )" "$1" | cut -d : -f 1)"
  [ -n "$guard" ] && [ -n "$first" ] && [ "$guard" -lt "$first" ]' _ "$ROOT/scripts/audit-engine.sh"
bash3=""
for b in /bin/bash /usr/bin/bash; do
  if [ -x "$b" ] && "$b" -c '[ "${BASH_VERSINFO[0]}" -lt 4 ]' 2>/dev/null; then bash3="$b"; break; fi
done
if [ -n "$bash3" ]; then
  pins3() { "$bash3" "$tmp/pins/scripts/check-pins.sh"; }
  pins_checkout "$rev"
  printf 'main %s diverged\nb1 %s diverged\nec2/bundler %s behind\n' "$T" "$T" "$T" >>"$tmp/gh/compare"
  expect 0 "check-pins with $("$bash3" -c 'echo "bash $BASH_VERSION"'): behind a branch on page 2" pins3
  check "check-pins with bash 3: ... both pins reported" test "$(pins3 2>/dev/null | grep -c '^ok ')" = 2
  pins_checkout "$rev"
  expect 1 "check-pins with bash 3: every compare answers 404" pins3
  pins_checkout "$rev" "source = \"git+https://github.com/o/r?rev=abc\"
"
  printf 'main %s identical\n' "$T" >>"$tmp/gh/compare"
  expect 1 "check-pins with bash 3: a git source it cannot parse" pins3
  expect 1 "audit-engine.sh with bash 3: stops at once, saying it needs bash 4" bash -c '
    out="$("$1" "$2" 2>&1)"; status=$?
    printf "%s\n" "$out" | grep -q "needs bash 4 or later" && [ "$(printf "%s\n" "$out" | wc -l)" -le 2 ] && exit "$status"' _ "$bash3" "$ROOT/scripts/audit-engine.sh"
else
  echo "skipped check-pins and audit-engine with bash 3.x: none installed here"
fi

## scripts/fetch-vendor-list.sh

LIST="$(printf '%s  ./webzjs-keys/webzjs_keys.js\n%s  ./webzjs-wallet/webzjs_wallet_bg.wasm\n' \
  "$(printf a%.0s {1..64})" "$(printf b%.0s {1..64})")"
fv_checkout() {
  local r="$tmp/fv"
  rm -rf "$r" "$tmp/gh"
  mkdir -p "$r/scripts" "$tmp/gh"
  cp "$ROOT/scripts/fetch-vendor-list.sh" "$r/scripts/"
  echo "old list" >"$r/scripts/webzjs-vendor.sha256"
  git -C "$r" init -q
  git -C "$r" add -A
  git -C "$r" -c user.name=t -c user.email=t@example.invalid commit -q -m t
  HEAD_SHA="$(git -C "$r" rev-parse HEAD)"
  printf 'push\tmain\t%s\t1\t.github/workflows/ci.yml\tKubudak90/Zcash-wallet\n' "$HEAD_SHA" >"$tmp/gh/run"
  printf 'printf "%%s\\n" "%s" > "$1/webzjs-vendor.sha256"\n' "$LIST" >"$tmp/gh/download"
  export FAKE_GH="$tmp/gh"
}
fv() { bash "$tmp/fv/scripts/fetch-vendor-list.sh" "$@"; }
untouched() { [ "$(cat "$tmp/fv/scripts/webzjs-vendor.sha256")" = "old list" ] && [ "$(ls -A "$tmp/fv/scripts" | wc -l)" -eq 2 ]; }

fv_checkout
expect 0 "fetch-vendor-list: a push run of HEAD" fv 42
check "fetch-vendor-list: ... wrote the list" test "$(cat "$tmp/fv/scripts/webzjs-vendor.sha256")" = "$LIST"

fv_checkout
echo 'echo x > "$1/extra.txt"' >>"$tmp/gh/download"
expect 1 "fetch-vendor-list: the artifact holds an extra file" fv 42
check "fetch-vendor-list: ... scripts/ untouched" untouched

fv_checkout
echo 'ln -s /etc/hosts "$1/link"' >>"$tmp/gh/download"
expect 1 "fetch-vendor-list: the artifact holds a symlink besides the list" fv 42
check "fetch-vendor-list: ... scripts/ untouched" untouched

fv_checkout
printf 'rm -f "$1/webzjs-vendor.sha256"; ln -s /etc/hosts "$1/webzjs-vendor.sha256"\n' >"$tmp/gh/download"
expect 1 "fetch-vendor-list: the list itself is a symlink" fv 42
check "fetch-vendor-list: ... scripts/ untouched" untouched

fv_checkout
sed -i.bak 's/^push/pull_request/' "$tmp/gh/run"
expect 1 "fetch-vendor-list: a pull request run without --allow-pr" fv 42
check "fetch-vendor-list: ... nothing downloaded" bash -c '! grep -q "^run download" "$1"' _ "$tmp/gh/calls"
check "fetch-vendor-list: ... scripts/ untouched" untouched
expect 0 "fetch-vendor-list: a pull request run with --allow-pr" fv 42 --allow-pr

fv_checkout
expect 1 "fetch-vendor-list: the run built another commit than --commit" fv 42 --commit "$X"
check "fetch-vendor-list: ... scripts/ untouched" untouched

fv_checkout
sed -i.bak "s/$HEAD_SHA/$X/" "$tmp/gh/run"
expect 1 "fetch-vendor-list: the run built another commit than HEAD" fv 42
check "fetch-vendor-list: ... scripts/ untouched" untouched

fv_checkout
sed -i.bak 's|.github/workflows/ci.yml|.github/workflows/other.yml|' "$tmp/gh/run"
expect 1 "fetch-vendor-list: a run of another workflow" fv 42

fv_checkout
printf 'printf "%%s  ./../escape.js\\n" "%s" > "$1/webzjs-vendor.sha256"\n' "$(printf a%.0s {1..64})" >"$tmp/gh/download"
expect 1 "fetch-vendor-list: a line whose path leaves the directory" fv 42
check "fetch-vendor-list: ... scripts/ untouched" untouched

fv_checkout
printf 'printf "not a hash list\\n" > "$1/webzjs-vendor.sha256"\n' >"$tmp/gh/download"
expect 1 "fetch-vendor-list: a line that is not <sha256>  ./<path>" fv 42
check "fetch-vendor-list: ... scripts/ untouched" untouched

fv_checkout
expect 2 "fetch-vendor-list: a run id that is not a number" fv 42x

# Review item 9, as for check-pins.sh; and the repository is not taken from the environment.
fv_checkout
expect 2 "fetch-vendor-list: CELARI_TEST_GH without CELARI_TEST_STANDINS=1 is refused" env -u CELARI_TEST_STANDINS bash "$tmp/fv/scripts/fetch-vendor-list.sh" 42
check "fetch-vendor-list: ... before gh was asked anything, scripts/ untouched" bash -c '[ ! -e "$1" ] && [ "$(cat "$2")" = "old list" ]' _ "$tmp/gh/calls" "$tmp/fv/scripts/webzjs-vendor.sha256"
expect 1 "fetch-vendor-list: without CELARI_TEST_GH it is the real gh (here: the guard on PATH), not \$GH" env -u CELARI_TEST_GH bash "$tmp/fv/scripts/fetch-vendor-list.sh" 42
check "fetch-vendor-list: ... GH in the environment was not used instead" test ! -e "$tmp/old-name-used"
fv_checkout
sed -i.bak 's|Kubudak90/Zcash-wallet|someone/fork|' "$tmp/gh/run"
expect 1 "fetch-vendor-list: a run of another repository, with CELARI_REPO naming it" env CELARI_REPO=someone/fork bash "$tmp/fv/scripts/fetch-vendor-list.sh" 42
check "fetch-vendor-list: ... the run was asked of this repository, scripts/ untouched" bash -c 'grep -q "^api repos/Kubudak90/Zcash-wallet/actions/runs/42 " "$1" && [ "$(cat "$2")" = "old list" ]' _ "$tmp/gh/calls" "$tmp/fv/scripts/webzjs-vendor.sha256"

echo "$passed passed, $failed failed"
[ "$failed" = 0 ]
