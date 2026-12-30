# celariwallet.com

The Celari landing page, served at https://celariwallet.com (the wallet itself is
at https://app.celariwallet.com, its own origin: nothing on this site runs next
to the wallet's keys).

- `public/` is the site as served: two static pages (`index.html` in English,
  `tr/index.html` in Turkish), the privacy policy of the browser extension and of
  this site (`privacy.html`, `tr/privacy.html`, at /privacy and /tr/privacy),
  `site.css`, the fonts (Geist, Geist Mono and Fraunces with its italic, the
  wallet's own files, SIL OFL 1.1, `FONT_LICENSES.txt`) and the icons.
- `build.py` writes the pages from one template and the texts in it and in
  `privacy.py`; edit those, then run `python3 landing/build.py`. `STORE` in it is the
  extension's page in the Chrome Web Store: empty until that page is public, and the
  "Add to Chrome" links appear with it. The privacy policy describes what the
  extension's code does; the extension's own data notice and its Chrome Web Store form
  say the same, so change the three together. The logo's paths are read from
  `src/components/Brand.tsx`, the icons are copied from
  `src/components/icons.tsx`, and the engraved C behind the hero is the
  wallet's `EngravedC` (`src/screens/AccountLayout.tsx`) drawn from the same
  numbers (the same lines to within 0.02 of its 1200 box).
- The look is the wallet's: its light and dark tokens (`src/styles.css`), so
  the page follows the system theme as the wallet does, and the type and
  ornaments of its welcome screen (`src/styles/account.css`).
- The motion is CSS only: the hero card's loop (a transparent balance shielded,
  balances hidden, a new address each turn), the engraved C's echoes and the
  light that runs through them, the ticker, the counters, the block pipe and
  the payment steps. Where the browser has scroll-driven animations
  (`animation-timeline`), sections rise in as they scroll into view and the
  header shows how far down the page you are; elsewhere the page is simply
  still. `prefers-reduced-motion` stops all of it, and every element rests in
  a readable state.
- `public/_headers` holds the headers the site sends: a CSP that allows one script,
  Ahrefs Web Analytics, from https://analytics.ahrefs.com, and beacons back to that origin
  only (`build.py` puts it in `<head>` of the landing pages, not of the privacy policy), no
  inline styles and nothing else from another origin, HSTS, no framing, and a year of
  caching for the fonts (the same values as `vercel.json`, the earlier Vercel project's configuration, which is kept
  until that project is removed; `tests/unit/vite-security.test.ts` keeps them equal).
- `public/.well-known/security.txt` is the security contact (RFC 9116), the same as the
  wallet's `public/.well-known/security.txt` but for its `Canonical` line; renew both together
  (`SECURITY.md`). After deploying, check that https://celariwallet.com/.well-known/security.txt
  answers with it: the site has no weekly check of its own.
- `public/_redirects` gives the pages their clean addresses (/tr, /privacy); a new page needs its
  lines there and its `Cache-Control` in `_headers`.
- Deploying: the Cloudflare Worker `celari-site` serves `public/` as static assets
  (`wrangler.toml`; no script, no build, not connected to Git). Publish the pages as a new
  version, from a clean checkout of a commit of `main`, with the wrangler that
  `deploy/cloudflare/package-lock.json` pins (never `npx`, which fetches whatever is current):

  ```
  (cd deploy/cloudflare && npm ci --ignore-scripts)
  (cd landing && ../deploy/cloudflare/node_modules/.bin/wrangler versions upload --message "<what changed>")
  (cd landing && ../deploy/cloudflare/node_modules/.bin/wrangler versions deploy "<version id>@100%")
  ```

  The upload changes nothing visitors see and prints the version's id and its own address, where
  the pages can be checked first. `wrangler deployments list` names the version before it; the
  third command with that id goes back to it.
- **Do not run `wrangler deploy` yet.** It also sets the Worker's addresses, and `wrangler.toml`
  marks those `# UNCONFIRMED`: nobody has read them from the live Worker, and unlike the wallet
  (`deploy/release.sh`) nothing compares them with it or refuses a deploy while they remain. Read
  each marked value in the Cloudflare dashboard, correct it, remove the marks and merge that
  through a reviewed pull request first.

  The permanent redirect from www.celariwallet.com is a separate Worker (`celari-www`) whose
  configuration is not in the repository yet.

The facts on the page come from the repository's README and
docs/engine-port.md; when those change, change the page with them.
