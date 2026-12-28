#!/usr/bin/env bash
# The stand-in for gh that tests/scripts/test-release.sh and test-verify-live.sh give to
# deploy/release.sh and scripts/verify-live.sh (CELARI_TEST_GH). It answers from files under
# $FAKE/gh and logs every call to $FAKE/calls as "gh <arguments>".
#
# Where an argument is what makes a check mean something, the stand-in behaves as GitHub would
# without it, or refuses the call, so a case fails when deploy/lib.sh drops it (review of the
# release pipeline, items 2 and 15):
#   attestation verify  only with exactly the arguments below; a --source-digest other than the
#                       commit the attestation was made for ($FAKE/gh/attest_commit) does not verify;
#                       its --help fails if the reader stops before the end
#   run download        only `<run> -R <repository> -n celari-release -D <dir>`
#   api .../jobs        without filter=latest, the jobs of every attempt ($FAKE/gh/jobs.all)
#   release create      as GitHub does it: without --verify-tag a tag that origin ($FAKE_ORIGIN,
#                       a bare repository) lacks is made there, unsigned, and noted in
#                       $FAKE/gh/tags-made-by-github; with it, the call fails
#   release download    only `<tag> -R <repository> -p <name> -p <name> -D <dir>`
#
# $FAKE/gh holds: runs (the run list, as the --jq of find_push_run prints it), jobs and
# jobs.<run id> (name, conclusion), jobs.all, artifact/ (the celari-release artifact; absent
# once it expired), signed_list (the bytes CI attested), attest_commit, attest_fail,
# old_gh (its help does not name --source-digest),
# releases/<tag>/ (the assets of a GitHub Release; <tag>.notes its text), release_fail,
# pvr (true or false: whether private vulnerability reporting is enabled; absent = no answer).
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
      [ -f "$G/old_gh" ] || echo "      --source-digest string"
      # More than a pipe holds, after the option: a reader that leaves at the first match
      # (grep -q) breaks this write every time, as it broke the real gh's now and then.
      printf '%300000s\n' "" || exit 1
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
  "api repos/$REPO/private-vulnerability-reporting")
    [ "$#" = 4 ] && [ "$3 $4" = "--jq .enabled" ] || unexpected "$@"
    cat "$G/pvr" 2>/dev/null || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
    ;;
  "release create")
    tag="${3:-}"
    [ "${4:-} ${5:-}" = "-R $REPO" ] || unexpected "$@"
    all=("$@")
    verify=0 notes="" assets=()
    i=5
    while [ "$i" -lt "$#" ]; do
      case "${all[i]}" in
        --verify-tag) verify=1 ;;
        --title) i=$((i + 1)) ;;
        --notes-file) i=$((i + 1)); notes="${all[i]}" ;;
        -*) unexpected "$@" ;;
        *) assets+=("${all[i]}") ;;
      esac
      i=$((i + 1))
    done
    [ ! -e "$G/releases/$tag" ] || { echo "a release with the same tag name already exists: $tag" >&2; exit 1; }
    if ! git -C "$FAKE_ORIGIN" rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
      [ "$verify" = 0 ] || { echo "tag $tag doesn't exist in the repo $REPO, aborting due to --verify-tag flag" >&2; exit 1; }
      git -C "$FAKE_ORIGIN" tag "$tag" main
      echo "$tag" >>"$G/tags-made-by-github"
    fi
    [ ! -f "$G/release_fail" ] || { echo "HTTP 403: Resource not accessible by personal access token" >&2; exit 1; }
    mkdir -p "$G/releases/$tag"
    for f in ${assets[@]+"${assets[@]}"}; do cp "$f" "$G/releases/$tag/" || exit 1; done
    [ -z "$notes" ] || cp "$notes" "$G/releases/$tag.notes"
    echo "https://github.com/$REPO/releases/tag/$tag"
    ;;
  "release download")
    [ "$#" = 11 ] && [ "$4 $5 $6 $8 ${10}" = "-R $REPO -p -p -D" ] || unexpected "$@"
    [ -d "$G/releases/$3" ] || { echo "release not found" >&2; exit 1; }
    mkdir -p "${11}"
    for n in "$7" "$9"; do
      cp "$G/releases/$3/$n" "${11}/" 2>/dev/null || { echo "no assets match the file pattern $n" >&2; exit 1; }
    done
    ;;
  *) unexpected "$@" ;;
esac
