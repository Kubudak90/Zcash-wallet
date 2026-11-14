#!/usr/bin/env bash
# Writes scripts/webzjs-vendor.sha256 from the webzjs-vendor-sha256 artifact of a CI run
# (audit 2026-11-14, L15), instead of `gh run download ... -D scripts`, which unpacked
# whatever the artifact held straight into scripts/ and did not say which run or commit
# produced it.
#
# Usage: scripts/fetch-vendor-list.sh <run-id> [--commit <sha>] [--allow-pr]
#
# 1. Reads the run (gh api .../actions/runs/<run-id>) and prints its event, branch, commit and
#    attempt. It must be a run of .github/workflows/ci.yml in this repository, and its commit
#    must be --commit (default: `git rev-parse HEAD`, the checkout you are about to commit the
#    list in). Pull request runs are refused unless --allow-pr: every run uploads the
#    artifact, and a pull request's build is the pull request author's.
# 2. Downloads the artifact into a temporary directory, which must then hold exactly one
#    regular file, webzjs-vendor.sha256, and nothing else (no extra file, no symlink), whose
#    every line is `<sha256>  ./<path>` with a plain path.
# 3. Only then copies it to scripts/webzjs-vendor.sha256. Review the diff and compare it with
#    a second from-source run before you commit it (see .github/workflows/ci.yml).
#
# Exit status 0 only if the list was written.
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
# The repository is not taken from the environment: the list is trusted because this
# repository's CI built it.
REPO=Kubudak90/Zcash-wallet
NAME=webzjs-vendor-sha256
FILE=webzjs-vendor.sha256

usage() {
  echo "usage: scripts/fetch-vendor-list.sh <run-id> [--commit <sha>] [--allow-pr]" >&2
  exit 2
}

run_id=""
commit=""
allow_pr=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --commit) [ "$#" -ge 2 ] || usage; commit="$2"; shift 2 ;;
    --allow-pr) allow_pr=1; shift ;;
    -*) usage ;;
    *) [ -z "$run_id" ] || usage; run_id="$1"; shift ;;
  esac
done
[[ "$run_id" =~ ^[0-9]+$ ]] || usage
if [ -z "$commit" ]; then
  commit="$(git -C "$ROOT" rev-parse --verify HEAD)"
elif [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  commit="$(git -C "$ROOT" rev-parse --verify --quiet "$commit^{commit}")" || {
    echo "error: --commit must be a full commit id or a commit of this checkout" >&2
    exit 2
  }
fi

info="$("$GH" api "repos/$REPO/actions/runs/$run_id" \
  --jq '[.event, .head_branch, .head_sha, (.run_attempt | tostring), .path, .repository.full_name] | @tsv')" || {
  echo "error: run $run_id of $REPO could not be read" >&2
  exit 1
}
IFS=$'\t' read -r event branch sha attempt path repo <<<"$info"
printf 'Run %s (attempt %s) of %s: event %s, branch %s, commit %s, workflow %s\n' \
  "$run_id" "$attempt" "$repo" "$event" "$branch" "$sha" "$path" | cat -v
if [ "$repo" != "$REPO" ] || [ "$path" != .github/workflows/ci.yml ]; then
  echo "error: not a run of .github/workflows/ci.yml in $REPO" >&2
  exit 1
fi
if [ "$event" = pull_request ] || [ "$event" = pull_request_target ]; then
  if [ "$allow_pr" != 1 ]; then
    echo "error: run $run_id is a pull request run; its build is the pull request's (--allow-pr to take it anyway)" >&2
    exit 1
  fi
  echo "warning: taking the list of a pull request run (--allow-pr)" >&2
fi
if [ "$sha" != "$commit" ]; then
  echo "error: run $run_id built $sha, not $commit (check out that commit, or pass --commit)" >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
"$GH" run download "$run_id" -R "$REPO" -n "$NAME" -D "$work/a" || {
  echo "error: artifact $NAME of run $run_id could not be downloaded (expired? re-run the run)" >&2
  exit 1
}

# Exactly one entry, a regular file (not a symlink) with the expected name.
entries="$(cd "$work/a" && find . -mindepth 1 -print | LC_ALL=C sort)"
if [ "$entries" != "./$FILE" ] || [ -L "$work/a/$FILE" ] || [ ! -f "$work/a/$FILE" ]; then
  printf 'error: the artifact must hold only %s; it holds:\n%s\n' "$FILE" "$entries" | cat -v >&2
  exit 1
fi
list="$work/a/$FILE"
[ -s "$list" ] || { echo "error: $FILE is empty" >&2; exit 1; }
bad="$(LC_ALL=C grep -n -v -E '^[0-9a-f]{64}  \./[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$' "$list" || true)"
bad_paths="$(LC_ALL=C grep -n -E '(^|/)\.\.?(/|$)' <(cut -c 69- "$list") || true)"
if [ -n "$bad" ] || [ -n "$bad_paths" ] || [ -n "$(tail -c 1 "$list")" ]; then
  printf 'error: %s has lines that are not "<sha256>  ./<path>":\n%s%s\n' "$FILE" "$bad" "$bad_paths" | cat -v >&2
  exit 1
fi

cp "$list" "$ROOT/scripts/$FILE.tmp"
mv -f "$ROOT/scripts/$FILE.tmp" "$ROOT/scripts/$FILE"
echo "Wrote scripts/$FILE ($(wc -l <"$ROOT/scripts/$FILE") files) from run $run_id ($event, $sha)."
git -C "$ROOT" --no-pager diff --stat -- "scripts/$FILE" || true
