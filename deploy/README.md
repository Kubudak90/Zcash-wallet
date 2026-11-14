# Deploying the wallet

https://app.celariwallet.com serves the wallet and https://celariwallet.com the landing page
(`landing/`). Both run on **Cloudflare Workers**, on two origins, so nothing of the landing page
runs next to the wallet's keys:

| Worker | Serves | In the repository |
| --- | --- | --- |
| `celari-app` | app.celariwallet.com: the static build, plus the engine wasm from R2 | `deploy/cloudflare/` |
| `celari-site` | celariwallet.com, static only | `landing/wrangler.toml`, `landing/public/` |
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
  paths (`config.mjs` checks it, and release.sh checks the list against the last release tag).
- `cloudflare/wrangler.toml`: the Worker's settings, equal to the live ones (release.sh compares
  them before every deploy). `workers_dev` stays on as it is live: wallets made on the
  workers.dev address live in that origin's storage, so turning it off is a separate owner
  decision (audit L17), after checking that address's traffic.
- `cloudflare/package.json` and `package-lock.json`: the pinned wrangler, installed by
  release.sh with `npm ci --ignore-scripts`.
- `release.sh`, `lib.sh`: the release (below). `scripts/verify-live.sh` (weekly in CI,
  `.github/workflows/verify-live.yml`) checks the live site against the signed list.
- Legacy, from the Vercel hosting: `vercel.json` and `make-branch.sh`. Nothing uses them; they
  go once the Vercel projects and the wildcard DNS record are removed (an owner step).

## Setting up (once)

- **Signing.** Release tags are signed with an SSH key that `.github/allowed_signers` lists;
  the file says how to add one. release.sh refuses to deploy until git signs with a listed key
  (`gpg.format ssh`, `user.signingkey`): it makes a test tag first and verifies it.
- **Cloudflare credentials**, in the shell that runs release.sh, never in a file of the repository:
  - `CLOUDFLARE_ACCOUNT_ID`.
  - `CLOUDFLARE_API_TOKEN`, a user API token with Workers Scripts: Edit, Workers R2 Storage:
    Read, Zone: Read and Workers Routes: Read on the zone, and Workers Builds Configuration:
    Read (the Builds API takes user tokens only). wrangler uses it too.
  - `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`: an R2 API token with Object Read & Write on
    the bucket `celari-app-wasm` only.
- Tools: bash 4.4 or later, git, gh (logged in), jq, node and npm, curl (on macOS:
  `brew install bash`).
- `deploy/cloudflare/wrangler.toml` still marks the settings nobody has read from the live
  Worker yet `# UNCONFIRMED` (compatibility date and flags, preview URLs, logpush,
  observability, `html_handling`, `not_found_handling`, custom domain or route). release.sh
  refuses to deploy while one is left. `deploy/release.sh --show-live` prints the live values
  (read-only) next to the file's; copy them in, drop the marks, and merge that through a reviewed
  pull request.

## Releasing a commit of main

1. Merge to `main` and wait for CI's push run: it builds WebZjs from source, checks it against
   `scripts/webzjs-vendor.sha256`, builds the app, uploads `celari-release`, runs the mainnet
   smoke test and signs the list (job "Attest the release hash list").
2. `deploy/release.sh <commit> --dry-run`: every check below, the wrangler bundle, and a list of
   whatever a real run would refuse. It uploads and deploys nothing.
3. `deploy/release.sh <commit>`. In order, stopping at the first refusal:
   1. the commit is on `origin/main`, and git can sign a tag with a key of `allowed_signers`;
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
      engine of the last release and lists every file of `dist/` over 25 MiB;
   6. the live Worker, read-only: its settings (API) and its 404 and HTML handling (two plain
      requests to the site) compared field by field with `wrangler.toml`. Any difference
      refuses, unless `--accept-config-change` is given; the output says which ones
      `wrangler rollback` would not restore. A Workers Builds connection, triggers it cannot
      read, or a gradual deployment in progress refuse too. The deployed version is recorded as
      the rollback point;
   7. R2, add-only: every listed engine must be stored with its size and SHA-256 checksum, and
      its bytes must hash right. This build's engine is uploaded if it is absent, with one PUT
      carrying `x-amz-checksum-sha256` (never multipart: R2 keeps a SHA-256 only when the
      uploader gives one, and the Worker serves nothing without it), then checked again. A key
      is never overwritten or deleted;
   8. the pinned wrangler bundles the Worker of the commit with `site/` (`dist/` without the
      files over 25 MiB) and deploys it. It prints the new version, the previous one and the
      rollback command, then makes the signed tag `app-<date>-<short sha>`, whose message names
      the CI run, the list's SHA-256 and both versions.
4. `git push origin <tag>`.
5. Run the "Verify live" workflow (or `scripts/verify-live.sh`): every listed file, byte for
   byte, and the headers. On the first release it also shows whether Workers static assets
   serve the dot-directory: `/.well-known/security.txt` (audit L13) is in the list like any
   other file, and a 404 for it fails the check.

The first release through this script: record the live version first (`npx wrangler
deployments list` in `deploy/cloudflare/`); it serves the tree of 8de9946, the last build
deployed by hand, which has no attestation and no tag. Releases before it get no tag.

## A release that changes the engine

The engine's file name and bytes change (wave 2 of the audit fixes, D2): CI's from-source run
builds it, `scripts/fetch-vendor-list.sh` brings its hash list into
`scripts/webzjs-vendor.sha256`, and the webzjs job warns that the new wasm is not in
`engines.json`, printing the entry to add. Add it next to the existing ones (never instead of
them), add its path to `run_worker_first` in `wrangler.toml`, and merge that. release.sh then
uploads the new object with its checksum before it deploys the Worker that serves it.

## Rolling back

`(cd deploy/cloudflare && npx wrangler rollback <previous version>)`, with the version
release.sh printed. It restores the Worker's code, static assets and versioned settings
(compatibility date and flags, bindings, the assets configuration). It does **not** restore
routes and custom domains, `workers_dev`, `preview_urls`, logpush or observability; release.sh
never changes those unless `--accept-config-change` was given. R2 objects stay, so every
earlier version still finds its engine. Afterwards verify-live reports a mismatch with the
newest tag until it is run with `--commit` of the live commit.

## Browser storage

A wallet lives in the browser storage of its origin. Releases keep the origin, so wallets stay
where they are. Wallets made on another address (the workers.dev address, the earlier Vercel
preview) do not move to app.celariwallet.com by themselves: restore them there from the recovery
phrase, and keep the old address until that is done.
