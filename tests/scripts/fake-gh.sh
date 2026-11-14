#!/usr/bin/env bash
# The stand-in for gh that tests/scripts/test-release.sh and test-verify-live.sh give to
# deploy/release.sh and scripts/verify-live.sh (CELARI_TEST_GH). It answers from files under
# $FAKE/gh and logs every call to $FAKE/calls as "gh <arguments>".
#
# Where an argument is what makes a check mean something, the stand-in behaves as GitHub would
# without it, or refuses the call, so a case fails when deploy/lib.sh drops it (review of the
# release pipeline, items 2 and 15):
#   attestation verify  only with exactly the arguments below; a --source-digest other than the
#                       commit the attestation was made for ($FAKE/gh/attest_commit) does not verify
#   run download        only `<run> -R <repository> -n celari-release -D <dir>`
#   api .../jobs        without filter=latest, the jobs of every attempt ($FAKE/gh/jobs.all)
#
# $FAKE/gh holds: runs (the run list, as the --jq of find_push_run prints it), jobs and
# jobs.<run id> (name, conclusion), jobs.all, artifact/ (the celari-release artifact; absent
# once it expired), signed_list (the bytes CI attested), attest_commit, attest_fail.
set -u
REPO=Kubudak90/Zcash-wallet
G="$FAKE/gh"
printf 'gh %s\n' "$*" >>"$FAKE/calls"

unexpected() {
  echo "fake gh: unexpected arguments: $*" >&2
  exit 64
}

case "${1:-} ${2:-}" in
  "api -X")
    [ "${3:-}" = GET ] || unexpected "$@"
    path="${4:-}"
    case "$path" in
      "repos/$REPO/actions/workflows/ci.yml/runs") cat "$G/runs" ;;
      "repos/$REPO/actions/runs/"*/jobs)
        id="${path%/jobs}"
        id="${id##*/}"
        latest=0
        for a in "$@"; do [ "$a" = filter=latest ] && latest=1; done
        if [ "$latest" = 1 ]; then
          cat "$G/jobs.$id" 2>/dev/null || cat "$G/jobs"
        else
          cat "$G/jobs.all" 2>/dev/null || cat "$G/jobs.$id" 2>/dev/null || cat "$G/jobs"
        fi
        ;;
      *) unexpected "$@" ;;
    esac
    ;;
  "run download")
    [ "$#" = 9 ] && [ "$4 $5 $6 $7 $8" = "-R $REPO -n celari-release -D" ] || unexpected "$@"
    [ -d "$G/artifact" ] || { echo "no valid artifacts found to download" >&2; exit 1; }
    mkdir -p "$9" && cp -R "$G/artifact/." "$9/"
    ;;
  "attestation verify")
    if [ "$#" = 3 ] && [ "$3" = --help ]; then
      echo "      --source-digest string"
      exit 0
    fi
    [ "$#" = 12 ] && [ "$4 $5 $6 $7 $8 $9 ${10} ${12}" = "-R $REPO --signer-workflow $REPO/.github/workflows/ci.yml --source-ref refs/heads/main --source-digest --deny-self-hosted-runners" ] ||
      unexpected "$@"
    # A signature over the list CI made for one commit: other bytes, another commit, or a
    # failing verification, fail.
    [ ! -f "$G/attest_fail" ] && [ "${11}" = "$(cat "$G/attest_commit")" ] && cmp -s "$3" "$G/signed_list" || {
      echo "verification failed" >&2
      exit 1
    }
    ;;
  *) unexpected "$@" ;;
esac
