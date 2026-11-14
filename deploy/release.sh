#!/usr/bin/env bash
# Deploys a commit of main to https://app.celariwallet.com (the celari-app Cloudflare Worker),
# from CI's signed build of that commit and nothing else (audit 2026-11-14, H1.3, H1.6).
#
#   deploy/release.sh <commit> [--dry-run] [--accept-config-change]
#   deploy/release.sh --rollback <version id> [--dry-run]    back to an earlier version of the Worker
#   deploy/release.sh --publish <tag> [--dry-run]            the last step again (push the tag, its GitHub Release)
#   deploy/release.sh --show-live            the live Worker's settings (read-only), for wrangler.toml
#
# In order, stopping at the first refusal:
#  1. <commit> is on origin/main; deploy/release.sh and deploy/lib.sh of this checkout are those
#     of origin/main (or of <commit>); the release tag's name is free; git can sign with an SSH
#     key that .github/allowed_signers (at <commit>) trusts. All before anything remote is
#     changed, and without writing anything to the repository.
#  2. CI's push run of <commit> on main whose release jobs passed (tests, build and smoke test,
#     attestation; not the advisory audit, deploy/lib.sh); its celari-release artifact, downloaded into
#     a temporary directory; the build provenance attestation of release/celari-dist.sha256
#     (this repository's ci.yml, refs/heads/main, <commit>, GitHub's runners).
#  3. The whole tree: dist/ and the list only, regular files only, dist/ equal to the list, its
#     wasm in scripts/webzjs-vendor.sha256, its CSP and _headers those of <commit>.
#  4. deploy/cloudflare/ of <commit>: no UNCONFIRMED setting left, engines.json only grew since
#     the last signed release tag (it says so when there is none) and lists exactly
#     assets.run_worker_first, and every file over 25 MiB in dist/ (the engine) is listed with
#     its size and SHA-256.
#  5. The live Worker (read-only): its settings compared field by field with wrangler.toml, no
#     Workers Builds (Git) connection, one version deployed (the rollback point).
#  6. R2 (add-only): every listed engine is present with its size and SHA-256 checksum and its
#     bytes hash right; the engine of this build is uploaded first if absent (one PUT with
#     x-amz-checksum-sha256, then checked again). A key is never overwritten or deleted.
#  7. The pinned wrangler (deploy/cloudflare/package.json, npm ci --ignore-scripts) bundles the
#     Worker of <commit> with site/ (dist/ without the files over 25 MiB) and deploys it; it
#     prints the new version, the previous one and the rollback command; then the signed tag
#     app-<date>-<short sha> (with -2, -3, ... for another release of the commit on the same
#     day), whose message records the SHA-256 of release/celari-dist.sha256.
#  8. The copy that lasts: the tag is pushed, and a GitHub Release of it gets the hash list and
#     dist/ (celari-dist.sha256, celari-dist.tar.gz). CI's artifact expires after 90 days;
#     scripts/verify-live.sh then checks the site against these, and trusts them only as far
#     as the signed tag's hash, the attestation and the list go (deploy/lib.sh).
#     If wrangler fails, it asks Cloudflare which version is live and says so: a deploy that
#     fails after its upload has changed the live version, and such a release gets no tag.
# --rollback runs `wrangler rollback <version id>` with the same pinned wrangler (the lockfile of
# origin/main), after checking that the Worker has that version, and confirms what is live
# afterwards. It makes no tag.
# --dry-run does all the checks and the bundle, uploads and deploys nothing, and lists every
# refusal a real run would make. Needs bash 4.4+, git, gh, jq, node, npm, curl, tar, and the
# Cloudflare credentials of deploy/README.md. tests/scripts/test-release.sh runs it with stand-ins
# for the outside programs (CELARI_TEST_*, deploy/lib.sh).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=deploy/lib.sh
. "$ROOT/deploy/lib.sh"
need_bash44
need_tools git jq node
export WRANGLER_SEND_METRICS=false

usage() {
  sed -n 's/^#   \(deploy\/release\.sh .*\)$/  \1/p' "$0" >&2
  exit 2
}

commit_arg="" dry=0 accept=0 show=0 rollback="" publish=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) dry=1 ;;
    --accept-config-change) accept=1 ;;
    --show-live) show=1 ;;
    --rollback)
      [ "$#" -ge 2 ] || usage
      rollback="$2"
      shift
      ;;
    --publish)
      [ "$#" -ge 2 ] || usage
      publish="$2"
      shift
      ;;
    -*) usage ;;
    *) [ -z "$commit_arg" ] || usage; commit_arg="$1" ;;
  esac
  shift
done

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/cf"

if [ "$show" = 1 ]; then
  node "$ROOT/deploy/cloudflare/config.mjs" expected "$ROOT/deploy/cloudflare/wrangler.toml" >"$work/expected.json" ||
    die "deploy/cloudflare/wrangler.toml cannot be read"
  origin="https://$(jq -r '.routes[0] | sub("^[a-z_]+ "; "") | sub("/.*$"; "")' "$work/expected.json")"
  live_config "$work/expected.json" "$origin" "$work/cf" >"$work/live.json"
  jq . "$work/live.json"
  echo "deployed version: $(cat "$work/cf/version"); Workers Builds triggers: $(cat "$work/cf/builds")"
  node "$ROOT/deploy/cloudflare/config.mjs" diff "$work/expected.json" "$work/live.json" || true
  exit 0
fi

problems=()
# refuse <why>: stops a real run; a dry run notes it and goes on.
refuse() {
  if [ "$dry" = 1 ]; then
    say "WOULD REFUSE: $*"
    problems+=("$*")
  else
    die "$*"
  fi
}
warnings=()
# warn <what>: said now, and again at the end of the run, where it is still on the screen.
warn() {
  say "WARNING: $*"
  warnings+=("$*")
}
warnings_again() {
  [ "${#warnings[@]}" = 0 ] || printf 'WARNING: %s\n' "${warnings[@]}" >&2
}
# dry_run_ends <what a real run would have done>: the end of a --dry-run.
dry_run_ends() {
  local status=0
  if [ "${#problems[@]}" -gt 0 ]; then
    say "dry run: a real run would refuse (${#problems[@]}):"
    printf '  - %s\n' "${problems[@]}" >&2
    status=1
  else
    say "dry run: everything checks out; $*"
  fi
  warnings_again
  exit "$status"
}

# pinned_wrangler <directory with package.json and package-lock.json>: installs the wrangler
# the lockfile pins, without running any package's install script, and sets WRANGLER.
pinned_wrangler() {
  (cd "$1" && "$NPM" ci --ignore-scripts --no-audit --no-fund >&2) || die "npm ci of the pinned wrangler failed"
  WRANGLER="${CELARI_TEST_WRANGLER:-$1/node_modules/.bin/wrangler}"
}

# release_of <version id>: the signed release tag whose message names it as its Worker version.
release_of() {
  local t
  main_signers "$work/main_signers"
  while IFS= read -r t; do
    [ -n "$t" ] && tag_signed "$t" "$work/main_signers" || continue
    if [ -n "$(git -C "$ROOT" cat-file tag "refs/tags/$t" | sed -n "s/^Worker version: $1\$/x/p")" ]; then
      printf '%s\n' "$t"
      return 0
    fi
  done < <(release_tags)
}

# release_notes <tag> <commit> <run id> <SHA-256 of the list>: the text of the GitHub Release.
release_notes() {
  cat <<NOTES
Release of $2 to https://app.celariwallet.com.

- Commit: $2
- CI run: https://github.com/$REPO/actions/runs/$3
- \`$RELEASE_LIST\`: the SHA-256 of every file of the build (\`release/celari-dist.sha256\` of the run's \`celari-release\` artifact). CI signed it with a build provenance attestation, and the signed tag \`$1\` records its SHA-256: \`$4\`
- \`$RELEASE_ARCHIVE\`: that build (\`dist/\`).

\`scripts/verify-live.sh\` checks the live site against these, after checking them: the tag's signature, the list's hash against the tag, the attestation, and \`dist/\` against the list.
NOTES
}

## --publish <tag>: step 8 by itself, for a release that was deployed and tagged but whose tag
## could not be pushed or whose GitHub Release could not be made. Everything is checked again.
if [ -n "$publish" ]; then
  [ -z "$commit_arg" ] && [ "$accept" = 0 ] && [ -z "$rollback" ] || usage
  need_tools tar
  git -C "$ROOT" fetch --quiet --tags origin main || die "git fetch --tags origin main failed"
  same_as origin/main deploy/release.sh deploy/lib.sh ||
    refuse "deploy/release.sh or deploy/lib.sh of this checkout is not origin/main's: run it from a clean checkout of origin/main (git diff origin/main -- deploy/)"
  main_signers "$work/main_signers"
  tag_signed "$publish" "$work/main_signers" ||
    die "$publish is not a release tag signed, under this name, by a key in .github/allowed_signers of origin/main"
  commit="$(git -C "$ROOT" rev-parse "$publish^{commit}")"
  git -C "$ROOT" merge-base --is-ancestor "$commit" origin/main || die "$publish is at $commit, which is not on origin/main"
  list_sha="$(tag_list_sha "$publish")" || die "the message of $publish does not record the SHA-256 of release/celari-dist.sha256 (one line)"
  need_gh_attestation
  run="$(find_push_run "$commit")"
  download_release "$run" "$work/a"
  list="$work/a/release/celari-dist.sha256"
  [ -f "$list" ] && [ ! -L "$list" ] || die "the artifact has no release/celari-dist.sha256"
  [ "$(sha256_of "$list")" = "$list_sha" ] ||
    die "release/celari-dist.sha256 of CI run $run hashes to $(sha256_of "$list"); the signed tag $publish records $list_sha. This is not the build that was released"
  verify_attestation "$list" "$commit"
  check_release_tree "$work/a" "$commit"
  [ "$dry" = 0 ] || dry_run_ends "a real run would push $publish and make its GitHub Release"
  pack_release "$work/a" "$work/assets"
  release_notes "$publish" "$commit" "$run" "$list_sha" >"$work/notes"
  publish_release "$publish" "$work/assets" "$work/notes" ||
    die "$publish was not published (above). If GitHub already has a release or a draft of that name, look at it (gh release view $publish -R $REPO), delete it if it is incomplete, and run this again"
  echo "Published $publish: https://github.com/$REPO/releases/tag/$publish ($RELEASE_LIST, $RELEASE_ARCHIVE)"
  exit 0
fi

## --rollback: an earlier version of the Worker, with the pinned wrangler (review item 12; the
## documented way was an unpinned `npx wrangler`).
if [ -n "$rollback" ]; then
  [ -z "$commit_arg" ] && [ "$accept" = 0 ] && [ -z "$publish" ] || usage
  [[ "$rollback" =~ $VERSION_ID ]] || die "$rollback is not a Worker version id (a release prints it as 'Previous version', and its tag names it)"
  need_tools npm
  git -C "$ROOT" fetch --quiet --tags origin main || die "git fetch --tags origin main failed"
  same_as origin/main deploy/release.sh deploy/lib.sh ||
    refuse "deploy/release.sh or deploy/lib.sh of this checkout is not origin/main's, so the rollback would run code nobody reviewed: run it from a clean checkout of origin/main (git diff origin/main -- deploy/)"
  # Only what wrangler rollback needs, from origin/main: the Worker's name and the lockfile.
  mkdir -p "$work/main" "$work/wrangler"
  for f in wrangler.toml config.mjs; do
    git -C "$ROOT" show "origin/main:deploy/cloudflare/$f" >"$work/main/$f" || die "no deploy/cloudflare/$f on origin/main"
  done
  for f in package.json package-lock.json; do
    git -C "$ROOT" show "origin/main:deploy/cloudflare/$f" >"$work/wrangler/$f" || die "no deploy/cloudflare/$f on origin/main"
  done
  name="$(node "$work/main/config.mjs" expected "$work/main/wrangler.toml" | jq -r .name)" && [ -n "$name" ] ||
    die "deploy/cloudflare/wrangler.toml on origin/main is not usable"

  now="$(live_version "$name")" || die "could not read the deployments of $name"
  say "live Worker $name: version $now"
  if [ "$now" = "$rollback" ]; then
    say "version $rollback is already the live one; nothing to do"
    exit 0
  fi
  cf_api "accounts/${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID}/workers/scripts/$name/versions/$rollback" >/dev/null ||
    die "$name has no version $rollback (deploy/release.sh --show-live prints the live one; a release tag names its own and the one before it)"
  rel="$(release_of "$rollback")"
  if [ -n "$rel" ]; then
    rel_commit="$(git -C "$ROOT" rev-parse "$rel^{commit}")"
    say "version $rollback is release $rel (commit $rel_commit)"
    check="scripts/verify-live.sh --commit $rel_commit"
  else
    say "no signed release tag names version $rollback (a version from before the tags, or one this script did not deploy)"
    check="scripts/verify-live.sh --commit <the commit that version was built from>"
  fi
  [ "$dry" = 0 ] || dry_run_ends "a real run would roll $name back from $now to $rollback"

  pinned_wrangler "$work/wrangler"
  status=0
  (cd "$work/wrangler" && "$WRANGLER" rollback "$rollback" --name "$name" --message "rollback from $now" >&2) || status=$?
  after="$(live_version "$name")" || after=unknown
  [ "$after" = "$rollback" ] ||
    die "the rollback did not take: Cloudflare says the live version of $name is $after (wanted $rollback; it was $now). Look at deploy/release.sh --show-live"
  [ "$status" = 0 ] || say "wrangler rollback reported an error (above), but Cloudflare says version $rollback is live"
  cat <<DONE
Rolled $name back to version $rollback (it was $now).
  Restored:     the Worker's code, static assets and versioned settings.
  Not restored: routes, custom domains, workers_dev, preview_urls, logpush, observability.
                R2 objects stay, so this version still finds its engine.
  No tag:       the newest release tag still names the release you left, so the weekly
                verify-live run reports a mismatch until that commit is released again.
  Check now:    $check
  Forward again: deploy/release.sh --rollback $now, or a new release of a commit of main.
DONE
  exit 0
fi

[ -n "$commit_arg" ] || usage

## 1. The commit, the scripts, the tag's name and the signing key (local only).
commit="$(git -C "$ROOT" rev-parse --verify --quiet "$commit_arg^{commit}")" || die "$commit_arg is not a commit"
# The tags too: the name of this release's tag and the last release's engines (step 4) are
# decided by what origin has, not by what this checkout happens to hold.
git -C "$ROOT" fetch --quiet --tags origin main ||
  die "git fetch --tags origin main failed (a local tag that differs from origin's stops it too: compare them)"
git -C "$ROOT" merge-base --is-ancestor "$commit" origin/main || die "$commit is not on origin/main; only main is released"
short="${commit:0:12}"
say "release $commit"

# The scripts that run are this checkout's files, not the commit's (review item 19): they must
# be the reviewed ones, origin/main's, or those of the commit being released.
scripts=(deploy/release.sh deploy/lib.sh)
if same_as origin/main "${scripts[@]}"; then
  :
elif same_as "$commit" "${scripts[@]}"; then
  say "deploy/release.sh and deploy/lib.sh of this checkout are those of $short; origin/main has other ones"
else
  refuse "deploy/release.sh or deploy/lib.sh of this checkout is neither origin/main's nor $short's, so the release would run code nobody reviewed: run it from a clean checkout of origin/main (git diff origin/main -- deploy/)"
fi

# The tag's name, decided before anything is deployed (review item 20): a second release of
# the same commit on the same day (after a rollback, say) gets -2, -3, ...
tag="app-$(date -u +%Y-%m-%d)-${commit:0:7}"
if git -C "$ROOT" rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
  n=2
  while git -C "$ROOT" rev-parse -q --verify "refs/tags/$tag-$n" >/dev/null; do n=$((n + 1)); done
  tag="$tag-$n"
fi
say "release tag: $tag"

# signing_ready: git signs with an SSH key that the commit's .github/allowed_signers trusts.
# It signs a scratch commit object (of the commit's tree) in a temporary object directory:
# nothing is written to the repository and no ref is made, so a --dry-run or an interrupted
# run leaves nothing behind (review item 7; this used to make and delete a real tag).
signing_ready() {
  local fmt key signers objects obj
  fmt="$(git -C "$ROOT" config gpg.format || true)"
  key="$(git -C "$ROOT" config user.signingkey || true)"
  [ "$fmt" = ssh ] || { say "git config gpg.format is '${fmt:-openpgp}', not ssh"; return 1; }
  [ -n "$key" ] || { say "git config user.signingkey is not set"; return 1; }
  signers="$work/allowed_signers"
  git -C "$ROOT" show "$commit:.github/allowed_signers" >"$signers" 2>/dev/null || { say "no .github/allowed_signers at $commit"; return 1; }
  grep -q -v -E '^[[:space:]]*(#|$)' "$signers" || { say ".github/allowed_signers at $commit lists no key yet (see the file)"; return 1; }
  objects="$(cd "$ROOT" && cd "$(git rev-parse --git-path objects)" && pwd)" || { say "the repository's object directory was not found"; return 1; }
  mkdir -p "$work/objects"
  obj="$(GIT_OBJECT_DIRECTORY="$work/objects" GIT_ALTERNATE_OBJECT_DIRECTORIES="$objects" \
    git -C "$ROOT" commit-tree -S -m "signing test" "$commit^{tree}" 2>/dev/null)" || { say "git could not sign with the configured key"; return 1; }
  GIT_OBJECT_DIRECTORY="$work/objects" GIT_ALTERNATE_OBJECT_DIRECTORIES="$objects" \
    git -C "$ROOT" -c gpg.ssh.allowedSignersFile="$signers" verify-commit "$obj" >/dev/null 2>&1 ||
    { say "the signing key is not one .github/allowed_signers trusts"; return 1; }
}
signing_ready || refuse "release tags must be signed (audit H1.6): set up an SSH signing key listed in .github/allowed_signers (deploy/README.md)"

## 2. CI's run, its artifact and the attestation.
need_gh_attestation
# Reports of vulnerabilities reach the maintainers only through GitHub private vulnerability
# reporting (SECURITY.md, security.txt), a repository setting that the owner turns on (review
# item 4). A release does not wait for it, but says when the contact it ships does not work.
pvr="$("$GH" api "repos/$REPO/private-vulnerability-reporting" --jq .enabled 2>/dev/null)" || pvr=""
case "$pvr" in
  true) ;;
  false) warn "private vulnerability reporting is DISABLED for $REPO, so the security contact this release publishes (SECURITY.md, /.well-known/security.txt) leads nowhere. The owner enables it: Settings > Security > Private vulnerability reporting (deploy/README.md, owner checklist)" ;;
  *) warn "could not read whether private vulnerability reporting is enabled for $REPO (gh api repos/$REPO/private-vulnerability-reporting); the security contact depends on it (deploy/README.md, owner checklist)" ;;
esac
run="$(find_push_run "$commit")"
say "CI run $run (https://github.com/$REPO/actions/runs/$run)"
download_release "$run" "$work/a"
list="$work/a/release/celari-dist.sha256"
[ -f "$list" ] && [ ! -L "$list" ] || die "the artifact has no release/celari-dist.sha256"
verify_attestation "$list" "$commit"
list_sha="$(sha256_of "$list")"
say "attestation verified; release/celari-dist.sha256 is $list_sha"

## 3. The tree.
check_release_tree "$work/a" "$commit"
say "dist/ matches the signed list ($(wc -l <"$list" | tr -d ' ') files)"

## 4. deploy/cloudflare/ of the commit.
d="$work/deploy"
mkdir -p "$d"
for f in worker.js handler.js engines.json wrangler.toml config.mjs package.json package-lock.json; do
  git -C "$ROOT" show "$commit:deploy/cloudflare/$f" >"$d/$f" || die "no deploy/cloudflare/$f at $commit"
done
unconfirmed="$(node "$d/config.mjs" unconfirmed "$d/wrangler.toml")" || die "deploy/cloudflare/wrangler.toml at $commit cannot be read"
[ -z "$unconfirmed" ] ||
  refuse "wrangler.toml at $commit has settings not read from the live Worker (UNCONFIRMED); compare them with deploy/release.sh --show-live and commit them: $(printf '%s; ' "$unconfirmed")"
node "$d/config.mjs" expected "$d/wrangler.toml" >"$work/expected.json" && [ -s "$work/expected.json" ] ||
  die "deploy/cloudflare/wrangler.toml at $commit is not usable"

# The last release (review item 6): the newest app-* tag of origin/main (fetched in step 1)
# that is signed by a key origin/main lists today, as scripts/verify-live.sh requires of the
# tag it checks. An unsigned tag is no baseline: anyone who can make a tag could make one whose
# engines.json is short.
main_signers "$work/main_signers"
last_tag="$(newest_signed_release_tag "$work/main_signers")"
if [ -n "$last_tag" ]; then
  git -C "$ROOT" show "$last_tag:deploy/cloudflare/engines.json" >"$work/prev-engines.json" 2>/dev/null ||
    die "the last release ($last_tag) has no deploy/cloudflare/engines.json"
  say "engines.json must still list every engine of the last release ($last_tag, signed)"
  engines_tsv="$(node "$d/config.mjs" engines "$d/wrangler.toml" "$d/engines.json" "$work/prev-engines.json")" || die "deploy/cloudflare/engines.json at $commit is not usable"
else
  say "NO BASELINE: origin/main has no signed app-* release tag, so engines.json was NOT compared with an earlier release (\"it only grows\"). Expected for the first release through this script only; otherwise find out where the tags went before you go on."
  engines_tsv="$(node "$d/config.mjs" engines "$d/wrangler.toml" "$d/engines.json")" || die "deploy/cloudflare/engines.json at $commit is not usable"
fi
[ -n "$engines_tsv" ] || die "deploy/cloudflare/config.mjs listed no engine"

# The files too large for static assets must be listed engines; the rest becomes site/.
mkdir -p "$d/site"
(cd "$work/a/dist" && find . -type d -print0 | (cd "$d/site" && xargs -0 mkdir -p))
current_engines=()
while IFS= read -r -d '' f; do
  rel="${f#./}"
  size="$(file_size "$work/a/dist/$rel")"
  if [ "$size" -gt "$STATIC_LIMIT" ]; then
    sum="$(sha256_of "$work/a/dist/$rel")"
    line="/$rel"$'\t'"$size"$'\t'"$sum"
    grep -q -x -F -- "$line" <<<"$engines_tsv" ||
      die "dist/$rel ($size bytes) is over the 25 MiB static asset limit and not in deploy/cloudflare/engines.json at $commit: add {\"path\": \"/$rel\", \"size\": $size, \"sha256\": \"$sum\"} to it and its path to run_worker_first in wrangler.toml, in a reviewed commit"
    current_engines+=("/$rel")
  else
    cp "$work/a/dist/$rel" "$d/site/$rel"
  fi
done < <(cd "$work/a/dist" && find . -type f -print0)
[ "${#current_engines[@]}" -gt 0 ] || die "dist/ holds no engine over 25 MiB; expected the wallet engine wasm"
[ -z "$(find "$d/site" -type f -size +"$STATIC_LIMIT"c)" ] || die "site/ holds a file over 25 MiB"

## 5. The live Worker (read-only).
origin="https://$(jq -r '[.routes[] | select(startswith("custom_domain "))][0] // .routes[0] | sub("^[a-z_]+ "; "") | sub("/.*$"; "")' "$work/expected.json")"
live_config "$work/expected.json" "$origin" "$work/cf" >"$work/live.json"
previous="$(cat "$work/cf/version")"
say "live Worker: version $previous"
if ! node "$d/config.mjs" diff "$work/expected.json" "$work/live.json" >&2; then
  if [ "$accept" = 1 ]; then
    say "deploying with the differences above (--accept-config-change). Those marked 'not versioned' are not undone by wrangler rollback."
  else
    refuse "the live Worker's settings differ from wrangler.toml at $commit (above). Fix wrangler.toml, or give --accept-config-change after reading which ones wrangler rollback does not restore"
  fi
fi
case "$(cat "$work/cf/builds")" in
  0) ;;
  unknown) refuse "could not read the Workers Builds triggers of the Worker (the API token needs Workers Builds Configuration: Read); a Git-connected build would deploy on every push, bypassing this script" ;;
  *) refuse "the Worker is connected to Workers Builds (Git): pushes would deploy without this script's checks; disconnect it in the dashboard first" ;;
esac

## 6. R2.
while IFS=$'\t' read -r path size sum; do
  key="${path#/}"
  state="$(r2_check "$key" "$size" "$sum" "$work/r2.tmp")"
  is_current=0
  for c in "${current_engines[@]}"; do [ "$c" = "$path" ] && is_current=1; done
  if [ "$state" = ok ]; then
    say "R2 ok      $key"
  elif [ "$is_current" = 0 ]; then
    refuse "R2: $key (listed in engines.json, from an earlier release) is missing, and this build cannot supply it"
  elif [ "$dry" = 1 ]; then
    say "R2 absent  $key: would upload it (one PUT with its SHA-256 checksum)"
  else
    say "R2 upload  $key"
    r2 put "$key" "$work/a/dist/$key" "$sum" || die "R2: uploading $key failed"
    [ "$(r2_check "$key" "$size" "$sum" "$work/r2.tmp")" = ok ] || die "R2: $key is not readable as uploaded"
    say "R2 ok      $key"
  fi
done <<<"$engines_tsv"

## 7. Bundle, deploy, tag.
need_tools tar
pinned_wrangler "$d"
(cd "$d" && "$WRANGLER" deploy --dry-run --outdir "$work/bundle" >&2) || die "wrangler could not bundle the Worker"

[ "$dry" = 0 ] || dry_run_ends "nothing was uploaded or deployed"

name="$(jq -r .name "$work/expected.json")"
status=0
out="$(cd "$d" && "$WRANGLER" deploy --message "release $commit run $run" 2>&1)" || status=$?
printf '%s\n' "$out" >&2
version="$(sed -n 's/.*Current Version ID: *\([0-9a-f-]\{36\}\).*/\1/p' <<<"$out" | tail -n 1)"
# wrangler deploy uploads the new version, which is live from then on, and only afterwards
# applies routes, custom domains and triggers. So when it fails, the live version may or may
# not have changed (review item 3; this used to say "still the previous one" either way):
# Cloudflare says which, and the operator is told what to do about it.
now="$(live_version "$name")" || now=unknown
not_tagged="This release is NOT tagged, and must not be tagged by hand: only a release that ran to its end gets a tag."
if [ "$status" != 0 ]; then
  if [ "$now" = "$previous" ]; then
    die "wrangler deploy failed before anything changed: the live version is still $previous. $not_tagged Fix the cause (above) and run the release again."
  elif [[ "$now" =~ $VERSION_ID ]]; then
    die "wrangler deploy FAILED AFTER IT UPLOADED: version $now IS LIVE now (it was $previous), and wrangler did not finish, so routes, custom domains or triggers may not be applied. $not_tagged Decide now:
  roll back:  deploy/release.sh --rollback $previous
  or finish:  fix the cause (above) and run deploy/release.sh $commit again. Its 'Previous version' will then be $now, the same code; the last good version is $previous, keep that id."
  else
    die "wrangler deploy failed, and what is live now could not be read (the answer was '$now'; it was $previous). $not_tagged Look at deploy/release.sh --show-live before anything else; to go back: deploy/release.sh --rollback $previous"
  fi
fi
if [ -z "$version" ]; then
  [[ "$now" =~ $VERSION_ID ]] && [ "$now" != "$previous" ] ||
    die "wrangler printed no version id and Cloudflare says the live version is '$now' (it was $previous): nothing seems to be deployed. $not_tagged"
  say "wrangler printed no version id; Cloudflare says the live version is $now"
  version="$now"
elif [ "$now" = unknown ]; then
  say "WARNING: the Cloudflare API did not confirm that $version is live (wrangler said it deployed it)"
elif [ "$now" != "$version" ]; then
  die "wrangler reported version $version, but Cloudflare says the live version is '$now' (it was $previous). $not_tagged Look at deploy/release.sh --show-live; to go back: deploy/release.sh --rollback $previous"
fi

# The tag's message is what scripts/verify-live.sh later trusts: the SHA-256 of the hash list
# (review item 5), next to the run and the versions.
cat >"$work/tag-message" <<MSG
Release $short to app.celariwallet.com

Commit: $commit
CI run: https://github.com/$REPO/actions/runs/$run
release/celari-dist.sha256: $list_sha
Worker version: $version
Previous version: $previous
MSG
if ! git -C "$ROOT" tag -s "$tag" "$commit" -F "$work/tag-message"; then
  say "Version $version of $commit is deployed, but git could not make the signed tag $tag."
  say "Make it yourself (git tag -s $tag $commit) with exactly this message, then run deploy/release.sh --publish $tag:"
  cat "$work/tag-message" >&2
  exit 1
fi

## 8. The copy that lasts: the tag on origin, and a GitHub Release of it with the list and dist/.
pack_release "$work/a" "$work/assets"
release_notes "$tag" "$commit" "$run" "$list_sha" >"$work/notes"
if publish_release "$tag" "$work/assets" "$work/notes"; then
  published="pushed; GitHub Release https://github.com/$REPO/releases/tag/$tag
                    ($RELEASE_LIST and $RELEASE_ARCHIVE: what verify-live checks the site
                    against once CI's artifact has expired, after 90 days)"
else
  published="NOT PUBLISHED (the error is above); run: deploy/release.sh --publish $tag"
fi

cat <<DONE
Deployed $commit (CI run $run) to $origin.
  Worker version:   $version
  Previous version: $previous
  Roll back:        deploy/release.sh --rollback $previous
                    This restores the code, static assets and versioned settings, not routes,
                    custom domains, workers_dev, preview_urls, logpush or observability (unchanged
                    here unless --accept-config-change was given). R2 objects stay, so the
                    previous version still finds its engine.
  Signed tag:       $tag; $published
  Then check:       the verify-live workflow (Run workflow), or scripts/verify-live.sh
DONE
warnings_again
case "$published" in
  NOT*) die "the release is deployed and tagged, but its tag is not pushed or has no GitHub Release yet: deploy/release.sh --publish $tag" ;;
esac
