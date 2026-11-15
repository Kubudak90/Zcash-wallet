# Deploying the wallet

https://app.celariwallet.com serves the wallet and https://celariwallet.com the landing page
(`landing/`). Both run on **Cloudflare Workers**, on two origins, so nothing of the landing page
runs next to the wallet's keys:

| Worker | Serves | In the repository |
| --- | --- | --- |
| `celari-app` | app.celariwallet.com: the static build, plus the engine wasm from R2 | `deploy/cloudflare/` |
| `celari-site` | celariwallet.com, static only | `landing/wrangler.toml`, `landing/public/`; not deployed from the repository yet (`landing/README.md`) |
| `celari-www` | the redirect from www.celariwallet.com | not yet |

The wallet is never built by Cloudflare. What it serves is CI's build of a commit of `main`:
the `celari-release` artifact of the push run, whose hash list
(`release/celari-dist.sha256`) CI signs with a build provenance attestation. `deploy/release.sh`
deploys that, and nothing else. No Worker may be connected to Workers Builds (Git): a push would
then deploy without these checks, and release.sh refuses while one is.

## What is here

- `cloudflare/handler.js`: the `celari-app` Worker. Every request is a static asset except the
  engine wasm, which is over Cloudflare's 25 MiB static-asset limit: it lives in the R2 bucket
  `celari-app-wasm` under the same path, and the Worker serves it same-origin (the page stays
  cross-origin isolated) only if the stored object has the listed size and the SHA-256 checksum
  R2 recorded at upload. `worker.js` wires it to `engines.json`.
- `cloudflare/engines.json`: every engine the Worker serves. **It only grows**, like R2: a tab
  opened before a release that changed the engine, and a rollback to an earlier version, still
  find the wasm their page asks for. `wrangler.toml`'s `run_worker_first` lists exactly these
  paths (`config.mjs` checks it, and release.sh checks the list against the last signed release
  tag).
- `cloudflare/wrangler.toml`: the Worker's settings, equal to the live ones (release.sh compares
  them before every deploy). `workers_dev` and `preview_urls` are off, as they are live (read on
  2026-11-15): wallets made on a workers.dev address live in that origin's storage, so switching
  such an address on or off is a separate owner decision (audit L17), never a deploy's.
- `cloudflare/package.json` and `package-lock.json`: the pinned wrangler. release.sh installs it
  with `npm ci --ignore-scripts` for every deploy and every rollback; nothing here is run with
  `npx`, which would fetch whatever version is current.
- `release.sh`, `lib.sh`: the release, the rollback and the live settings (below).
  `scripts/verify-live.sh` (weekly in CI, `.github/workflows/verify-live.yml`) checks the live
  site against the signed list.
- Legacy, from the Vercel hosting: `vercel.json` and `make-branch.sh`. Nothing uses them; they
  go once the Vercel projects and the wildcard DNS record are removed (an owner step).

## Owner checklist

Things only the repository's and the Cloudflare account's owner can do. The scripts check what
they can see of them and say so; none of these is done by a script.

- [ ] **Release signing key.** Add the public key to `.github/allowed_signers` (the file says
      how) in a reviewed pull request, and set `gpg.format ssh` and `user.signingkey` in the
      checkout that releases. release.sh refuses to deploy until git signs with a listed key.
- [x] **Live settings.** Every `# UNCONFIRMED` value of `deploy/cloudflare/wrangler.toml` was
      replaced with the live one on 2026-11-15 (read-only, from the Cloudflare API). If a setting
      of the live Worker is changed in the dashboard later, `deploy/release.sh --show-live` prints
      the live values and release.sh refuses the difference until the file follows in a reviewed
      pull request.
- [x] **Private vulnerability reporting** (GitHub: Settings > Security > Private vulnerability
      reporting; turned on 2026-11-15). It is the only contact `SECURITY.md` and both `security.txt` files give, and
      the link leads nowhere while it is off. release.sh asks GitHub and warns when it is
      disabled or cannot be read; it does not stop a release for it.
- [ ] **Protect `main`** (a branch ruleset): pull requests with review, the CI jobs "Typecheck,
      unit and UI tests" and "Build WebZjs from source, production build, mainnet smoke test"
      required, no force pushes, no deletion. Everything here trusts "a commit of `main`" and
      the files of `origin/main` (`.github/allowed_signers`, `deploy/`).
- [ ] **Protect the `app-*` tags** (a tag ruleset): only the release signer may create them,
      nobody may move or delete them. The scripts take the newest signed `app-*` tag as the
      last release: a deleted tag makes an older release the newest, and with no tag at all the
      weekly check reports "no release yet". The signer needs permission to push these tags and
      to create releases (release.sh does both).
- [ ] **No Workers Builds connection** on any of the Workers, and the API tokens below kept out
      of the repository and out of CI.
- [ ] After the first release through release.sh: run the "Verify live" workflow by hand, and
      look at its weekly result from then on.

## Setting up (once)

- **Signing.** Release tags are signed with an SSH key that `.github/allowed_signers` lists;
  the file says how to add one. release.sh checks it before anything else: it signs a scratch
  object in a temporary directory and verifies it against the file, without making a tag or
  writing anything to the repository.
- **Cloudflare credentials**, in the shell that runs release.sh, never in a file of the repository:
  - `CLOUDFLARE_ACCOUNT_ID`.
  - `CLOUDFLARE_API_TOKEN`, a user API token with Workers Scripts: Edit, Workers R2 Storage:
    Read, Zone: Read and Workers Routes: Read on the zone, and Workers Builds Configuration:
    Read (the Builds API takes user tokens only). wrangler uses it too.
  - `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`: an R2 API token with Object Read & Write on
    the bucket `celari-app-wasm` only.

  The scripts hand the token and the key pair to curl on its standard input, not as arguments
  (which `ps` shows), and every request has a time limit.
- Tools: bash 4.4 or later, git, gh (logged in, allowed to push `app-*` tags and create
  releases), jq, node and npm, curl, tar (on macOS: `brew install bash`).
- **Run it from a clean checkout of `origin/main`.** release.sh and lib.sh run from the
  checkout, so they must be byte for byte those of `origin/main` (or of the commit being
  released); otherwise the release is refused. Everything else comes from the commit being
  released (`git show`), never from the working tree.
- `deploy/cloudflare/wrangler.toml` has no `# UNCONFIRMED` setting left (its values were read
  from the live Worker on 2026-11-15); release.sh refuses to deploy while a file has one.
  `deploy/release.sh --show-live` prints the live values (read-only) next to the file's.
- `CELARI_TEST_*` variables replace gh, curl, npm, wrangler, the Cloudflare API and R2 with
  stand-ins for `tests/scripts/`. A run that has one set stops unless `CELARI_TEST_STANDINS=1`
  is set too, and then says in capitals that it is a test. They have no place in a real run.

## Releasing a commit of main

1. Merge to `main` and wait for CI's push run: it builds WebZjs from source, checks it against
   `scripts/webzjs-vendor.sha256`, builds the app, uploads `celari-release`, runs the mainnet
   smoke test and signs the list (job "Attest the release hash list", which takes the artifact
   the build job uploaded by its id and signs the list only if it hashes to what the build job
   wrote).
2. `deploy/release.sh <commit> --dry-run`: every check below, the wrangler bundle, and a list of
   whatever a real run would refuse. It uploads, deploys, tags, pushes and publishes nothing, and
   writes nothing to the repository.
3. `deploy/release.sh <commit>`. In order, stopping at the first refusal:
   1. the commit is on `origin/main` (the tags are fetched too); the scripts are the reviewed
      ones; the tag's name is settled, `app-<date>-<short sha>`, with `-2`, `-3`, ... if the
      commit was already released that day; git can sign with a key of `allowed_signers`;
   2. CI's push run of the commit whose release jobs passed: "Typecheck, unit and UI tests",
      "Build WebZjs from source, production build, mainnet smoke test" and "Attest the release
      hash list". The engine dependency audit is not one of them: a new RustSec advisory turns it
      red with no change here, and must not block an urgent fix; review it on its own;
   3. its artifact, downloaded into a temporary directory, and `gh attestation verify` of the
      list (this repository's `ci.yml`, `refs/heads/main`, the commit, GitHub's runners);
   4. the whole tree: `dist/` and the list only, regular files only, `dist/` equal to the list,
      its wasm in the commit's `scripts/webzjs-vendor.sha256`, its CSP and `_headers` the
      commit's;
   5. `deploy/cloudflare/` of the commit: no UNCONFIRMED setting; `engines.json` kept every
      engine of the last release and lists every file of `dist/` over 25 MiB. The last release
      is the newest `app-*` tag of `origin/main` that is signed by a key `origin/main` lists
      today; a newer tag that is not is named and ignored, and when there is none the script
      says `NO BASELINE` (expected for the first release only);
   6. the live Worker, read-only: its settings (API) and its 404 and HTML handling (two plain
      requests to the site) compared field by field with `wrangler.toml`. Any difference
      refuses, unless `--accept-config-change` is given; the output says which ones
      `wrangler rollback` would not restore. A Workers Builds connection, triggers it cannot
      read, or a gradual deployment in progress refuse too. The deployed version is recorded as
      the rollback point. What this comparison cannot see is listed below;
   7. R2, add-only: every listed engine must be stored with its size and SHA-256 checksum, and
      its bytes must hash right. This build's engine is uploaded if it is absent, with one PUT
      carrying `x-amz-checksum-sha256` (never multipart: R2 keeps a SHA-256 only when the
      uploader gives one, and the Worker serves nothing without it), then checked again. A key
      is never overwritten or deleted;
   8. the pinned wrangler bundles the Worker of the commit with `site/` (`dist/` without the
      files over 25 MiB) and deploys it. Then the script asks Cloudflare which version is live,
      and makes the signed tag only if it is the one wrangler reported. The tag's message names
      the CI run, both versions and the SHA-256 of the hash list;
   9. the copy that lasts: it pushes the tag and makes a GitHub Release of it
      (`gh release create --verify-tag`) with `celari-dist.sha256` (the hash list) and
      `celari-dist.tar.gz` (`dist/`). CI's artifact is deleted after 90 days; from then on
      verify-live checks the site against these.
4. Run the "Verify live" workflow (or `scripts/verify-live.sh`): every listed file, byte for
   byte, and the headers. On the first release it also shows whether Workers static assets
   serve the dot-directory: `/.well-known/security.txt` (audit L13) is in the list like any
   other file, and a 404 for it fails the check.

The first release through this script: record the live version first
(`deploy/release.sh --show-live` prints it); it serves the tree of 8de9946, the last build
deployed by hand, which has no attestation and no tag. Releases before it get no tag.

### When a step fails after the deploy began

- **`wrangler deploy` fails.** wrangler uploads the new version, which is live from that moment,
  and applies routes and custom domains afterwards. The script therefore asks Cloudflare which
  version is live and says one of: nothing changed (fix the cause and release again); the new
  version **is live** although wrangler did not finish (roll back with the printed command, or
  fix the cause and run the release again); or the live version could not be read (look at
  `deploy/release.sh --show-live` first). None of these is tagged, and none may be tagged by
  hand.
- **The tag cannot be pushed, or the GitHub Release cannot be made.** The release stands and is
  tagged locally; the summary says `NOT PUBLISHED` and the exit status is 1. Fix the cause and
  run `deploy/release.sh --publish <tag>`: it checks the tag's signature, CI's list against the
  hash the tag records, the attestation and the tree again, then pushes and publishes. It needs
  CI's artifact, so do it within 90 days. If GitHub kept an incomplete draft of the release,
  delete the draft first.

## A release that changes the engine

The engine's file name and bytes change (wave 2 of the audit fixes, D2): CI's from-source run
builds it, `scripts/fetch-vendor-list.sh` brings its hash list into
`scripts/webzjs-vendor.sha256`, and the webzjs job warns that the new wasm is not in
`engines.json`, printing the entry to add. Add it next to the existing ones (never instead of
them), add its path to `run_worker_first` in `wrangler.toml`, and merge that. release.sh then
uploads the new object with its checksum before it deploys the Worker that serves it.

## Rolling back

`deploy/release.sh --rollback <version id>`, with the "Previous version" a release printed (its
tag's message names it too). It installs the lockfile-pinned wrangler of `origin/main`
(`npm ci --ignore-scripts`), checks that the Worker has that version, runs
`wrangler rollback <version id> --name celari-app`, asks Cloudflare which version is live
afterwards, and prints the release that version belongs to with the verify-live command for
it. `--dry-run` shows what it would do.

A rollback restores the Worker's code, static assets and versioned settings (compatibility date
and flags, bindings, the assets configuration). It does **not** restore routes and custom
domains, `workers_dev`, `preview_urls`, logpush or observability; release.sh never changes
those unless `--accept-config-change` was given. R2 objects stay, so every earlier version
still finds its engine. It makes no tag: afterwards verify-live reports a mismatch with the
newest tag until it is run with `--commit` of the live commit, or that commit is released
again.

## Checking the live site

`scripts/verify-live.sh` (weekly, and by hand) takes the newest `app-*` tag of `origin/main`,
which must be signed, under its own name, by a key `origin/main` lists. It reads the SHA-256 of
the hash list from the tag's message, takes the list and `dist/` from the tag's GitHub Release
(or, while there is no such release, from CI's artifact of the run), and trusts neither as it
comes: the list must hash to the tag's value, carry CI's attestation for the commit, and
describe `dist/` exactly; the archive may hold only regular files and directories under
`dist/`. A release whose list does not hash to the tag's value is a failure, not a reason to
fall back. Then it fetches every listed file from the site and compares bytes and headers.

Before the first release there is nothing to compare the site with: the weekly run says "No
release yet" (a notice) and passes; a run by hand fails. **Once a release exists, "No release
yet" means its tags are gone**: find out why (and see the tag ruleset in the owner checklist).

## What the comparison with the live Worker cannot see

Step 6 of a release compares what the Cloudflare API shows of the Worker with `wrangler.toml`:
its name, compatibility date and flags, the bindings (type, name, R2 bucket), `workers_dev`,
`preview_urls`, logpush, whether observability is enabled, the custom domains and zone routes
that point at it, and, from two requests to the site, the 404 handling and whether HTML paths
redirect. It also refuses a Workers Builds connection and a gradual deployment. It does not see:

- `assets.run_worker_first`: the API does not show it. `config.mjs` checks it against
  `engines.json` instead, and verify-live fetches every engine after the deploy.
- Which `html_handling` mode is live, beyond "redirects or not" (the three trailing-slash
  modes answer `/index.html` alike). verify-live fetches each page at the URL the file's mode
  gives it, so a wrong mode shows there, after the deploy.
- The values of variables and secrets. Only the type and name of a binding are compared, so
  one added in the dashboard shows as a difference, but a changed value does not.
- Settings `wrangler.toml` does not state: cron triggers, tail consumers, placement, limits,
  the sampling and log settings under observability, the destinations of logpush jobs.
- Routes of other Workers that match the same host, and zones beyond the first 50 of the
  account: only routes that point at `celari-app` are listed.
- Everything Cloudflare does in front of the Worker at the zone or account level: rules that
  rewrite, redirect or cache responses, Snippets, features that change HTML or inject scripts,
  the WAF, DNS records. These can change what a visitor receives without any change to the
  Worker.
- The R2 bucket's own settings (public access, custom domains, CORS, lifecycle rules, which
  could delete an engine) and any object that is not a listed engine.
- Earlier versions of the Worker: with `preview_urls` on, each uploaded version keeps an
  address of its own on workers.dev.
- The account itself: its members, its API tokens and their scopes, its audit log.

What catches the ones that reach visitors is verify-live: it compares the bytes and headers
the site actually serves with the signed build, whatever produced them. Look at the rest in the
dashboard when the account changes hands or a token is replaced.

## Browser storage

A wallet lives in the browser storage of its origin. Releases keep the origin, so wallets stay
where they are. Wallets made on another address (the workers.dev address, the earlier Vercel
preview) do not move to app.celariwallet.com by themselves: restore them there from the recovery
phrase, and keep the old address until that is done.
