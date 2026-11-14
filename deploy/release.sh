#!/usr/bin/env bash
# Deploys a commit of main to https://app.celariwallet.com (the celari-app Cloudflare Worker),
# from CI's signed build of that commit and nothing else (audit 2026-11-14, H1.3, H1.6).
#
#   deploy/release.sh <commit> [--dry-run] [--accept-config-change]
#   deploy/release.sh --show-live            the live Worker's settings (read-only), for wrangler.toml
#
# In order, stopping at the first refusal:
#  1. <commit> is on origin/main; git can make an SSH-signed tag with a key that
#     .github/allowed_signers (at <commit>) trusts (checked before anything remote is changed).
#  2. CI's push run of <commit> on main whose release jobs passed (tests, build and smoke test,
#     attestation; not the advisory audit, deploy/lib.sh); its celari-release artifact, downloaded into
#     a temporary directory; the build provenance attestation of release/celari-dist.sha256
#     (this repository's ci.yml, refs/heads/main, <commit>, GitHub's runners).
#  3. The whole tree: dist/ and the list only, regular files only, dist/ equal to the list, its
#     wasm in scripts/webzjs-vendor.sha256, its CSP and _headers those of <commit>.
#  4. deploy/cloudflare/ of <commit>: no UNCONFIRMED setting left, engines.json only grew since
#     the last release tag and lists exactly assets.run_worker_first, and every file over 25 MiB
#     in dist/ (the engine) is listed with its size and SHA-256.
#  5. The live Worker (read-only): its settings compared field by field with wrangler.toml, no
#     Workers Builds (Git) connection, one version deployed (the rollback point).
#  6. R2 (add-only): every listed engine is present with its size and SHA-256 checksum and its
#     bytes hash right; the engine of this build is uploaded first if absent (one PUT with
#     x-amz-checksum-sha256, then checked again). A key is never overwritten or deleted.
#  7. The pinned wrangler (deploy/cloudflare/package.json, npm ci --ignore-scripts) bundles the
#     Worker of <commit> with site/ (dist/ without the files over 25 MiB) and deploys it; it
#     prints the new version, the previous one and the rollback command; then the signed tag
#     app-<date>-<short sha> (pushing it is yours).
# --dry-run does all the checks and the bundle, uploads and deploys nothing, and lists every
# refusal a real run would make. Needs bash 4.4+, git, gh, jq, node, npm, curl, xxd, and the
# Cloudflare credentials of deploy/README.md. GH, CURL, CF_API, R2, NPM and WRANGLER replace the
# outside programs (tests/scripts/test-release.sh).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=deploy/lib.sh
. "$ROOT/deploy/lib.sh"
need_bash44
need_tools git jq node xxd
export WRANGLER_SEND_METRICS=false

usage() {
  sed -n '4,6p' "$0" >&2
  exit 2
}

commit_arg="" dry=0 accept=0 show=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) dry=1 ;;
    --accept-config-change) accept=1 ;;
    --show-live) show=1 ;;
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

[ -n "$commit_arg" ] || usage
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

## 1. The commit and the signing key (local only).
commit="$(git -C "$ROOT" rev-parse --verify --quiet "$commit_arg^{commit}")" || die "$commit_arg is not a commit"
git -C "$ROOT" fetch --quiet origin main || die "git fetch origin main failed"
git -C "$ROOT" merge-base --is-ancestor "$commit" origin/main || die "$commit is not on origin/main; only main is released"
short="${commit:0:12}"
say "release $commit"

# signing_ready: git signs with an SSH key that the commit's .github/allowed_signers trusts.
signing_ready() {
  local fmt key signers test="celari-release-signing-test-$$"
  fmt="$(git -C "$ROOT" config gpg.format || true)"
  key="$(git -C "$ROOT" config user.signingkey || true)"
  [ "$fmt" = ssh ] || { say "git config gpg.format is '${fmt:-openpgp}', not ssh"; return 1; }
  [ -n "$key" ] || { say "git config user.signingkey is not set"; return 1; }
  signers="$work/allowed_signers"
  git -C "$ROOT" show "$commit:.github/allowed_signers" >"$signers" 2>/dev/null || { say "no .github/allowed_signers at $commit"; return 1; }
  grep -q -v -E '^[[:space:]]*(#|$)' "$signers" || { say ".github/allowed_signers at $commit lists no key yet (see the file)"; return 1; }
  git -C "$ROOT" tag -s -m "signing test" "$test" "$commit" >/dev/null 2>&1 || { say "git tag -s failed with the configured key"; return 1; }
  if ! git -C "$ROOT" -c gpg.ssh.allowedSignersFile="$signers" tag -v "$test" >/dev/null 2>&1; then
    git -C "$ROOT" tag -d "$test" >/dev/null
    say "the signing key is not one .github/allowed_signers trusts"
    return 1
  fi
  git -C "$ROOT" tag -d "$test" >/dev/null
}
signing_ready || refuse "release tags must be signed (audit H1.6): set up an SSH signing key listed in .github/allowed_signers (deploy/README.md)"

## 2. CI's run, its artifact and the attestation.
need_gh_attestation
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

prev_engines=/dev/null
last_tag="$(newest_release_tag)"
if [ -n "$last_tag" ] && git -C "$ROOT" show "$last_tag:deploy/cloudflare/engines.json" >"$work/prev-engines.json" 2>/dev/null; then
  prev_engines="$work/prev-engines.json"
  say "engines of the last release ($last_tag) must all still be listed"
fi
if [ "$prev_engines" = /dev/null ]; then
  engines_tsv="$(node "$d/config.mjs" engines "$d/wrangler.toml" "$d/engines.json")" || die "deploy/cloudflare/engines.json at $commit is not usable"
else
  engines_tsv="$(node "$d/config.mjs" engines "$d/wrangler.toml" "$d/engines.json" "$prev_engines")" || die "deploy/cloudflare/engines.json at $commit is not usable"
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
NPM="${NPM:-npm}"
(cd "$d" && "$NPM" ci --ignore-scripts --no-audit --no-fund >&2) || die "npm ci of the pinned wrangler failed"
WRANGLER="${WRANGLER:-$d/node_modules/.bin/wrangler}"
(cd "$d" && "$WRANGLER" deploy --dry-run --outdir "$work/bundle" >&2) || die "wrangler could not bundle the Worker"

if [ "$dry" = 1 ]; then
  if [ "${#problems[@]}" -gt 0 ]; then
    say "dry run: a real run would refuse (${#problems[@]}):"
    printf '  - %s\n' "${problems[@]}" >&2
    exit 1
  fi
  say "dry run: everything checks out; nothing was uploaded or deployed"
  exit 0
fi

out="$(cd "$d" && "$WRANGLER" deploy --message "release $commit run $run" 2>&1)" || { printf '%s\n' "$out" >&2; die "wrangler deploy failed (the live version is still $previous)"; }
printf '%s\n' "$out" >&2
version="$(sed -n 's/.*Current Version ID: *\([0-9a-f-]\{36\}\).*/\1/p' <<<"$out" | tail -n 1)"
[ -n "$version" ] || die "wrangler deployed but printed no version id; check with wrangler deployments list (previous: $previous)"

tag="app-$(date -u +%Y-%m-%d)-${commit:0:7}"
git -C "$ROOT" tag -s "$tag" "$commit" -F - <<MSG || die "deployed $version, but the tag could not be made (make it by hand)"
Release $short to app.celariwallet.com

Commit: $commit
CI run: https://github.com/$REPO/actions/runs/$run
release/celari-dist.sha256: $list_sha
Worker version: $version
Previous version: $previous
MSG

cat <<DONE
Deployed $commit (CI run $run) to $origin.
  Worker version:   $version
  Previous version: $previous
  Roll back:        (cd deploy/cloudflare && npx wrangler rollback $previous)
                    This restores the code, static assets and versioned settings, not routes,
                    custom domains, workers_dev, preview_urls, logpush or observability (unchanged
                    here unless --accept-config-change was given). R2 objects stay, so the
                    previous version still finds its engine.
  Signed tag:       $tag; publish it with: git push origin $tag
  Then check:       the verify-live workflow (Run workflow), or scripts/verify-live.sh --commit $commit
DONE
