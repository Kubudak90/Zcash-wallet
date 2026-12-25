// The production build's security checks, kept apart from vite.config.ts so
// tests/unit/vite-security.test.ts can run them: the build environment guard (no VITE_
// variables, production mode only, no fake engine in the output), the Content-Security-Policy
// (a <meta> in dist/index.html, the same policy as a header in public/_headers and in
// `vite preview`), and the check that the WebZjs engine in vendor/ is the one
// scripts/webzjs-vendor.sha256 pins.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { Plugin } from 'vite';

import { FAKE_ENGINE_MARKER } from './src/engine/fake-marker';

/** What Vite itself puts into import.meta.env; anything else came from the build environment. */
const VITE_BUILT_IN_ENV = new Set(['BASE_URL', 'MODE', 'DEV', 'PROD', 'SSR']);

/** Names an .env file defines (dotenv syntax: `KEY=value`, `KEY: value`, `export KEY=value`). */
function envFileKeys(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*[=:]/.exec(line)?.[1])
    .filter((k): k is string => k !== undefined);
}

/**
 * Fails a `vite build` that anything but the committed source could steer (audit 2026-11-14,
 * M6). The app reads no build-time setting any more: a VITE_DEFAULT_LIGHTWALLETD in a committed
 * .env.production once moved every user who never saved a server to another lightwalletd,
 * with no confirmation, and a .env with NODE_ENV=development made import.meta.env.DEV true in a
 * production build, which is what kept the fake engine out. So the build must be a production
 * build in mode 'production'; no VITE_ variable (nor NODE_ENV) may come from an .env file Vite
 * would load or from the environment, and nothing but Vite's own keys may reach
 * import.meta.env (another envPrefix included). generateBundle then refuses any chunk or
 * emitted asset (worker bundles arrive as assets) that carries the fake engine.
 *
 * VITE_FAKE_ENGINE=1 is for the dev server (npm run dev:fake, the Playwright UI tests), which
 * this build-only plugin does not see. `throw` in configResolved: Vite gives that hook no
 * plugin context.
 */
export function buildEnvGuard(root: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): Plugin {
  return {
    name: 'celari-build-env-guard',
    apply: 'build',
    enforce: 'pre',
    configResolved(config) {
      const problems: string[] = [];
      if (config.mode !== 'production') problems.push(`mode '${config.mode}' (only 'production' is built)`);
      if (!config.isProduction || config.env.DEV !== false || config.env.PROD !== true) {
        problems.push(`not a production build (NODE_ENV is ${JSON.stringify(process.env.NODE_ENV ?? null)})`);
      }
      const dirs = new Set([resolve(root), resolve(typeof config.envDir === 'string' ? config.envDir : root)]);
      for (const dir of dirs) {
        for (const name of ['.env', '.env.local', `.env.${config.mode}`, `.env.${config.mode}.local`]) {
          const file = join(dir, name);
          if (!existsSync(file)) continue;
          for (const key of envFileKeys(readFileSync(file, 'utf8'))) {
            if (key.startsWith('VITE_') || key === 'NODE_ENV') problems.push(`${key} is set in ${file}`);
          }
        }
      }
      for (const [key, value] of Object.entries(env)) {
        if (key.startsWith('VITE_')) problems.push(`${key} is set in the environment`);
        if (key === 'NODE_ENV' && value !== undefined && value !== 'production') {
          problems.push(`NODE_ENV is ${JSON.stringify(value)} in the environment`);
        }
      }
      for (const key of Object.keys(config.env)) {
        if (!VITE_BUILT_IN_ENV.has(key)) problems.push(`${key} would reach import.meta.env`);
      }
      if (problems.length > 0) {
        throw new Error(
          `celari-build-env-guard: refusing to build (${problems.join('; ')}). A production build takes no ` +
            'settings from the environment; remove them (audit 2026-11-14, M6).',
        );
      }
    },
    generateBundle(_options, bundle) {
      for (const out of Object.values(bundle)) {
        const bytes = out.type === 'chunk' ? out.code : out.source;
        const found = typeof bytes === 'string' ? bytes.includes(FAKE_ENGINE_MARKER) : Buffer.from(bytes).includes(FAKE_ENGINE_MARKER);
        if (found) this.error(`${out.fileName} contains the fake engine (FAKE_ENGINE_MARKER); it must never ship`);
      }
    },
  };
}

// Production-only CSP. The dev server injects inline scripts (React refresh),
// so the policy is added at build time only.
export const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  // lightwalletd proxies are user-configurable, so any https origin is allowed.
  "connect-src 'self' https:",
  "img-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/**
 * The policy as a response header (public/_headers, `vite preview`). Under CSP3 a worker
 * started from a same-origin URL takes its policy from its own response, not from the page's
 * <meta>, so without the header WebZjs's workers (the wasm thread pool, and the thread that
 * makes the gRPC-web requests) run with none (review round 7, PLAT-3). frame-ancestors only
 * works in a header.
 */
export const HEADER_CSP = `${CSP}; frame-ancestors 'none'`;

/**
 * Powerful features the wallet never uses, switched off for the page and anything it could
 * embed (audit 2026-11-14, L16a): the landing page's list. clipboard-write is left alone,
 * Receive copies addresses (src/lib/clipboard.ts). A header only (public/_headers,
 * `vite preview`); tests/unit/vite-security.test.ts keeps them equal.
 */
export const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=()';

/**
 * The style policy the wallet should end up with: no 'unsafe-inline' (audit 2026-11-14,
 * L16b). React's style props go through the CSSOM and the QR code uses SVG presentation
 * attributes, neither of which this refuses, but a regression would hit every user at once,
 * so this release only measures: the test servers send it as
 * Content-Security-Policy-Report-Only (`vite preview` always, the dev server with
 * CELARI_CSP_PROBE=1, see cspStyleProbe), and the e2e suites look at what it reports.
 * Production headers (public/_headers, deploy/cloudflare/handler.js) do not carry it. Once both
 * suites have reported nothing for a release cycle, the enforcing release changes the
 * style-src of CSP above to this, and the unit tests carry it to _headers and the Worker.
 */
export const STYLE_PROBE_CSP = "style-src 'self'";

/**
 * Sends STYLE_PROBE_CSP as a Report-Only policy from the dev server when CELARI_CSP_PROBE=1
 * (playwright.config.ts sets it for the fake-engine suite), so every style attribute the UI
 * sets fires a securitypolicyviolation event that tests/e2e/helpers.ts collects. The dev
 * server injects CSS as <style> elements, which the production build never does, so the
 * suite counts only style-src-attr reports; <style> and <link> are measured by the
 * real-engine smoke test against `vite preview` (reviewer R10). Report-only: nothing is
 * blocked, and without the variable the dev server is unchanged.
 */
export function cspStyleProbe(env: NodeJS.ProcessEnv = process.env): Plugin {
  return {
    name: 'celari-csp-style-probe',
    apply: 'serve',
    configureServer(server) {
      if (env.CELARI_CSP_PROBE !== '1') return;
      server.middlewares.use((_req, res, next) => {
        res.setHeader('Content-Security-Policy-Report-Only', STYLE_PROBE_CSP);
        next();
      });
    },
  };
}

const CHARSET = '<meta charset="UTF-8" />';

/**
 * Adds the CSP <meta> right after the charset. Fails the build when that tag is not there
 * (review round 7, PLAT-2): a plain replace would silently ship a page with no policy after
 * an edit of index.html. `throw`, not this.error: Vite types this hook's `this` as void.
 */
export function cspPlugin(): Plugin {
  return {
    name: 'celari-csp',
    apply: 'build',
    transformIndexHtml(html) {
      const out = html.replace(CHARSET, `${CHARSET}\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`);
      if (out === html) throw new Error(`celari-csp: ${CHARSET} not found in index.html; the CSP was not added`);
      return out;
    },
  };
}

/**
 * The list scripts/webzjs-vendor.sha256 holds, computed for `dir` as CI computes it:
 *   (cd vendor && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum)
 * Regular files only, named './<path>', sorted by their bytes. Any other entry (a symlink, a
 * FIFO, ...) throws, as CI's check of vendor/ refuses it: the list covers files only, so a
 * symlink added next to the listed files was skipped and the build passed, while Vite would
 * follow it into the bundle (audit 2026-11-14, L15).
 */
export function vendorList(dir: string): string {
  // Walked by hand: Dirent.parentPath of a recursive readdir needs Node 20.12 or later.
  const walk = (sub: string): string[] =>
    readdirSync(join(dir, sub), { withFileTypes: true }).flatMap((d) => {
      const path = sub ? `${sub}/${d.name}` : d.name;
      if (d.isDirectory()) return walk(path);
      if (d.isFile()) return [`./${path}`];
      throw new Error(`${path} is not a regular file or directory`);
    });
  const files = walk('').sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return files
    .map((f) => `${createHash('sha256').update(readFileSync(join(dir, f))).digest('hex')}  ${f}\n`)
    .join('');
}

/**
 * Fails `vite build` unless vendor/ is exactly the pinned engine (review round 7, DRIFT-1).
 * scripts/build-webzjs.sh leaves a build that does not match the list in place (CI reports
 * its diff), and a vendor/ left over from before a `git pull` that changed the engine is not
 * rebuilt at all: either way a locally built dist/ would ship a key-handling wasm that is not
 * the reviewed one, with no message. A Vite plugin rather than an npm `prebuild` script,
 * which `npx vite build` and npm's ignore-scripts would skip.
 *
 * CELARI_UNPINNED_ENGINE=1 builds anyway, with a warning: for engine work, and for hosts other
 * than x86_64 Ubuntu 24.04 with clang-18, which by design do not reproduce the list.
 */
export function pinnedEngine(root: string, env: NodeJS.ProcessEnv = process.env): Plugin {
  return {
    name: 'celari-pinned-engine',
    apply: 'build',
    buildStart() {
      const listFile = join(root, 'scripts', 'webzjs-vendor.sha256');
      let actual: string;
      try {
        actual = vendorList(join(root, 'vendor'));
      } catch (e) {
        this.error(`vendor/ could not be read (${e instanceof Error ? e.message : String(e)}): build it with npm run build:webzjs`);
      }
      if (actual === readFileSync(listFile, 'utf8')) return;
      const message =
        'vendor/ does not match scripts/webzjs-vendor.sha256, so it is not the pinned engine: rebuild it with npm run build:webzjs';
      if (env.CELARI_UNPINNED_ENGINE === '1') {
        this.warn(`${message} (building anyway: CELARI_UNPINNED_ENGINE=1; do not deploy this dist/)`);
        return;
      }
      this.error(`${message}, or set CELARI_UNPINNED_ENGINE=1 for engine work (never for a deployment)`);
    },
  };
}
