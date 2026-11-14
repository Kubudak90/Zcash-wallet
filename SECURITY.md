# Security policy

Celari is a Zcash wallet that runs in the browser: the recovery phrase, the keys and the
wallet's data stay on the user's device. A flaw in it can cost people their funds or their
privacy, so we want to hear about it privately first.

## Reporting a vulnerability

Report it through GitHub's private vulnerability reporting:
<https://github.com/Kubudak90/Zcash-wallet/security/advisories/new>

The report is visible only to you and the maintainers until an advisory is published. Please do
not open a public issue, pull request or discussion for a vulnerability, and do not post it
elsewhere first. Reports in English or Turkish are welcome.

Helpful to include:

- what an attacker can do, and what they need first (a malicious lightwalletd server, a page on
  another origin, access to the device, a crafted transaction or address, ...);
- the steps to reproduce it, and the commit or the date you saw it on app.celariwallet.com;
- whether funds, keys, the recovery phrase or privacy (addresses, balances, history) are at
  risk.

## What happens next

- We aim to acknowledge a report within 7 days and to tell you within 30 days what we will do.
- We fix it on `main`, release it through the signed release pipeline (`deploy/README.md`) and
  publish a GitHub security advisory once users have the fix. We credit you there unless you
  prefer not to be named.
- Please give us 90 days, or until the fix is live if that is sooner, before you disclose it.
  If users are at risk in the meantime, we will agree on the timing with you.

## Scope

In scope:

- the wallet at https://app.celariwallet.com and its source in this repository (`src/`), how it
  stores the vault and the wallet data in the browser, and the headers and configuration it is
  served with (`public/_headers`, `deploy/cloudflare/`);
- the wallet engine as built here: `engine/zcash_client_memory`, the WebZjs patches in
  `patches/webzjs/` and the build scripts in `scripts/`;
- the build, CI and release pipeline (`.github/workflows/`, `deploy/`, `vite.*.ts`): anything
  that could put code other than a reviewed commit of `main` in front of users;
- the landing page at https://celariwallet.com (`landing/`).

Out of scope here, please report them upstream:

- flaws in librustzcash, WebZjs or other dependencies that do not depend on how Celari uses
  them (the Zcash crates: <https://github.com/zcash/librustzcash/security>; WebZjs:
  <https://github.com/ChainSafe/WebZjs>);
- the lightwalletd servers themselves. A server the wallet connects to is not trusted with the
  keys, so ways in which a malicious server can harm a Celari user are in scope.

Not accepted: reports that need a compromised device or browser, missing headers or settings
without a way to harm a user, volumetric denial of service, and social engineering.

## Rules for testing

- Use only your own wallets and funds. Never try to access another person's wallet, keys or
  data.
- Do not run denial-of-service or load tests against app.celariwallet.com, celariwallet.com or
  the public lightwalletd servers.
- Stop and report as soon as you have shown the problem; do not keep or share data you came
  across.

We will not pursue or support legal action against research done in good faith within these
rules.

## Supported versions

Only the current release served at https://app.celariwallet.com and the `main` branch get
fixes. Celari has not had an independent security audit yet (see the README).

## For maintainers

The same contact is published as `/.well-known/security.txt` (RFC 9116) on both sites:
`public/.well-known/security.txt` for the wallet and `landing/public/.well-known/security.txt`
for the landing page. They differ only in their `Canonical` line. Their `Expires` must stay
less than a year ahead: renew both together before it passes, then release the wallet and
deploy the landing page. From 60 days before the date CI's build job and the unit tests warn
(`scripts/security-txt.mjs`), and the weekly `scripts/verify-live.sh` run warns in the last 30;
none of them fails before the date has passed, so a near date never holds up a release.
Private vulnerability reporting must be enabled in the repository's settings (Security >
Private vulnerability reporting) for the contact link to work; `deploy/release.sh` warns when
it is not (`deploy/README.md`, owner checklist).
