import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveConfig, type Plugin } from 'vite';

import { FAKE_ENGINE_MARKER } from '../../src/engine/fake-marker';
import {
  CSP,
  HEADER_CSP,
  PERMISSIONS_POLICY,
  STYLE_PROBE_CSP,
  buildEnvGuard,
  cspPlugin,
  cspStyleProbe,
  pinnedEngine,
  vendorList,
} from '../../vite.security';
import viteConfig from '../../vite.config';
import { CSP as WORKER_CSP, SECURITY_HEADERS } from '../../deploy/cloudflare/handler.js';

// Review round 7, PLAT-2, PLAT-3 and DRIFT-1.

const ROOT = new URL('../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), 'utf8');

/** A _headers file as { path pattern: { header: value } }, in file order. */
function headerBlocks(text: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  let current: Record<string, string> | undefined;
  for (const line of text.split('\n')) {
    if (line.startsWith('#') || line.trim() === '') continue;
    if (!/^\s/.test(line)) {
      current = out[line.trim()] = {};
      continue;
    }
    const i = line.indexOf(':');
    current![line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

/** Calls a plugin hook the way Vite does, with a context that records warn and error. */
function run(plugin: Plugin, hook: 'buildStart' | 'transformIndexHtml' | 'generateBundle', ...args: unknown[]) {
  const said: { warn: string[] } = { warn: [] };
  const ctx = {
    warn: (m: string) => said.warn.push(m),
    error: (m: string) => {
      throw new Error(m);
    },
  };
  const h = plugin[hook] as unknown as ((...a: unknown[]) => unknown) | { handler: (...a: unknown[]) => unknown };
  const fn = typeof h === 'function' ? h : h.handler;
  return { result: fn.apply(ctx, args), said };
}

describe('the CSP', () => {
  it('is added after the charset of index.html, and the build fails without that tag', () => {
    const html = read('index.html');
    const { result } = run(cspPlugin(), 'transformIndexHtml', html);
    expect(result).toContain(`<meta http-equiv="Content-Security-Policy" content="${CSP}" />`);
    for (const edited of [html.replace('<meta charset="UTF-8" />', '<meta charset="utf-8">'), html.replace(' />', '>')]) {
      expect(() => run(cspPlugin(), 'transformIndexHtml', edited)).toThrow(/not found in index.html/);
    }
  });

  it('is the same in public/_headers, with frame-ancestors, so the two cannot drift', () => {
    const line = read('public/_headers')
      .split('\n')
      .find((l) => l.trim().startsWith('Content-Security-Policy:'));
    expect(line?.trim()).toBe(`Content-Security-Policy: ${HEADER_CSP}`);
    expect(HEADER_CSP).toBe(`${CSP}; frame-ancestors 'none'`);
  });

  it('comes with a Permissions-Policy in public/_headers and vite preview (audit 2026-11-14, L16a)', () => {
    // The landing page's list. clipboard-write stays allowed: Receive copies addresses
    // (src/lib/clipboard.ts).
    expect(PERMISSIONS_POLICY).toBe('camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    const lines = read('public/_headers')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('Permissions-Policy:'));
    expect(lines).toEqual([`Permissions-Policy: ${PERMISSIONS_POLICY}`]);
    const preview = viteConfig.preview?.headers as Record<string, string> | undefined;
    expect(preview?.['Permissions-Policy']).toBe(PERMISSIONS_POLICY);
    expect(preview?.['Content-Security-Policy']).toBe(HEADER_CSP);
  });

  it('is the same in the Worker that serves the engine wasm (audit 2026-11-14, H1.4)', () => {
    expect(WORKER_CSP).toBe(HEADER_CSP);
    expect(SECURITY_HEADERS['Content-Security-Policy']).toBe(HEADER_CSP);
    expect(SECURITY_HEADERS).toEqual(headerBlocks(read('public/_headers'))['/*']);
  });

  it('public/_headers sends what the live site sends, and caches the hashed assets for a year (H1.4)', () => {
    const blocks = headerBlocks(read('public/_headers'));
    expect(Object.keys(blocks)).toEqual(['/*', '/', '/404', '/assets/*']);
    expect(blocks['/*']).toMatchObject({
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Strict-Transport-Security': 'max-age=63072000',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    expect(blocks['/assets/*']).toEqual({ 'Cache-Control': 'public, max-age=31536000, immutable' });
  });

  it('public/_headers forbids Cloudflare to add its scripts to the HTML pages, and only there', () => {
    const blocks = headerBlocks(read('public/_headers'));
    for (const page of ['/', '/404']) {
      expect(blocks[page]).toEqual({ 'Cache-Control': 'public, max-age=0, must-revalidate, no-transform' });
    }
    // no-transform also turns compression off, so the scripts must not get it; and Cloudflare
    // joins a header that two matching rules set, so /* must not set Cache-Control at all.
    expect(blocks['/assets/*']?.['Cache-Control']).not.toContain('no-transform');
    expect(blocks['/*']).not.toHaveProperty('Cache-Control');
  });

  it('public/404.html carries no script and no inline style, which the CSP would refuse (H1.4)', () => {
    const html = read('public/404.html');
    expect(html).not.toMatch(/<script|<style|\sstyle=|\son[a-z]+=/i);
    expect(html).toMatch(/<html lang="en">/);
    expect(html).toMatch(/<p lang="tr">/);
  });

  it('landing/public/_headers sends what landing/vercel.json sent (H1.4)', () => {
    const cfg = JSON.parse(read('landing/vercel.json')) as { headers: { source: string; headers: { key: string; value: string }[] }[] };
    const vercel = Object.fromEntries(cfg.headers.map((h) => [h.source, Object.fromEntries(h.headers.map((x) => [x.key, x.value]))]));
    const blocks = headerBlocks(read('landing/public/_headers'));
    expect(blocks['/*']).toEqual(vercel['/(.*)']);
    expect(blocks['/fonts/*']).toEqual(vercel['/fonts/(.*)']);
  });

  it('every page of landing/public has its clean address, and Cloudflare may not add scripts to it', () => {
    const files = (readdirSync(new URL('landing/public/', ROOT), { recursive: true }) as string[]).filter((f) => f.endsWith('.html'));
    expect(files.sort()).toEqual(['index.html', 'privacy.html', 'tr/index.html', 'tr/privacy.html']);
    const rules = read('landing/public/_redirects').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(' '));
    const blocks = headerBlocks(read('landing/public/_headers'));
    for (const file of files) {
      const clean = `/${file.replace(/(^|\/)index\.html$/, '').replace(/\.html$/, '')}`;
      expect(rules, file).toContainEqual([`/${file}`, clean, '308']);
      expect(rules, file).toContainEqual([clean, `/${file}`, '200']);
      for (const path of [`/${file}`, clean]) {
        expect(blocks[path], path).toEqual({ 'Cache-Control': 'public, max-age=0, must-revalidate, no-transform' });
      }
    }
    expect(Object.keys(blocks).filter((k) => k !== '/*' && k !== '/fonts/*' && k !== '/tr/').sort())
      .toEqual(files.flatMap((f) => [`/${f}`, `/${f.replace(/(^|\/)index\.html$/, '').replace(/\.html$/, '')}`]).sort());
  });

  it('is the same in deploy/vercel.json (legacy), which also makes the wallet cross-origin isolated', () => {
    const cfg = JSON.parse(read('deploy/vercel.json')) as { headers: { source: string; headers: { key: string; value: string }[] }[] };
    const all = Object.fromEntries(cfg.headers.find((h) => h.source === '/(.*)')!.headers.map((h) => [h.key, h.value]));
    expect(all['Content-Security-Policy']).toBe(HEADER_CSP);
    expect(all['Cross-Origin-Opener-Policy']).toBe('same-origin');
    expect(all['Cross-Origin-Embedder-Policy']).toBe('require-corp');
  });
});

// Audit 2026-11-14, L16b, stage 1: measure what style-src 'self' (no 'unsafe-inline') would
// refuse, with a Report-Only policy in the test servers only; production headers stay as they
// are until both suites have reported nothing for a release.
describe("the style-src 'self' measurement (report-only, test servers only)", () => {
  /** The headers the probe plugin's dev-server middleware sets, for `env`. */
  function probeHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
    const plugin = cspStyleProbe(env);
    const set: Record<string, string> = {};
    const uses: ((req: unknown, res: unknown, next: () => void) => void)[] = [];
    const server = { middlewares: { use: (fn: (typeof uses)[number]) => uses.push(fn) } };
    const hook = plugin.configureServer as unknown as ((s: typeof server) => void) | undefined;
    hook?.(server);
    let nexts = 0;
    for (const fn of uses) fn({}, { setHeader: (k: string, v: string) => (set[k] = v) }, () => nexts++);
    expect(nexts).toBe(uses.length);
    return set;
  }

  it('is the policy the enforcing release would send', () => {
    expect(STYLE_PROBE_CSP).toBe("style-src 'self'");
    expect(CSP).toContain("style-src 'self' 'unsafe-inline'");
  });

  it('vite preview (the real-engine smoke test) sends it next to the enforced CSP', () => {
    const preview = viteConfig.preview?.headers as Record<string, string> | undefined;
    expect(preview?.['Content-Security-Policy-Report-Only']).toBe(STYLE_PROBE_CSP);
    expect(preview?.['Content-Security-Policy']).toBe(HEADER_CSP);
  });

  it('the dev server sends it only with CELARI_CSP_PROBE=1, which the fake-engine suite sets', () => {
    expect(probeHeaders({})).toEqual({});
    expect(probeHeaders({ CELARI_CSP_PROBE: '0' })).toEqual({});
    expect(probeHeaders({ CELARI_CSP_PROBE: '1' })).toEqual({ 'Content-Security-Policy-Report-Only': STYLE_PROBE_CSP });
    const plugin = cspStyleProbe({ CELARI_CSP_PROBE: '1' });
    expect(plugin.apply).toBe('serve');
    expect(viteConfig.plugins?.flat().some((p) => p && typeof p === 'object' && 'name' in p && p.name === plugin.name)).toBe(true);
    expect(read('playwright.config.ts')).toMatch(/env: \{[^}]*CELARI_CSP_PROBE: '1'/);
  });

  it('production headers are unchanged: no report-only policy in _headers or the Worker', () => {
    expect(read('public/_headers')).not.toMatch(/Report-Only/i);
    expect(Object.keys(SECURITY_HEADERS).some((k) => /report-only/i.test(k))).toBe(false);
  });
});

describe('the pinned engine check', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A checkout with a vendor/ of two files and a list made for them, as the build script writes it. */
  function checkout() {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), 'celari-pin-'));
    mkdirSync(join(dir, 'vendor', 'webzjs-wallet', 'snippets'), { recursive: true });
    mkdirSync(join(dir, 'scripts'));
    writeFileSync(join(dir, 'vendor', 'webzjs-wallet', 'webzjs_wallet_bg.wasm'), 'wasm');
    writeFileSync(join(dir, 'vendor', 'webzjs-wallet', 'snippets', 'a.js'), 'js');
    writeFileSync(join(dir, 'vendor', 'B.txt'), 'b');
    const list = vendorList(join(dir, 'vendor'));
    writeFileSync(join(dir, 'scripts', 'webzjs-vendor.sha256'), list);
    return list;
  }

  it('lists vendor/ as sha256sum does, sorted by bytes (LC_ALL=C)', () => {
    const list = checkout();
    // sha256('b'), and './B.txt' sorts before './webzjs-wallet/...' (upper case first in C order).
    expect(list.split('\n')[0]).toBe('3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d  ./B.txt');
    expect(list.split('\n').filter(Boolean).map((l) => l.split('  ')[1])).toEqual([
      './B.txt',
      './webzjs-wallet/snippets/a.js',
      './webzjs-wallet/webzjs_wallet_bg.wasm',
    ]);
  });

  it('builds with the pinned vendor/, and refuses a changed wasm or an extra file', () => {
    checkout();
    expect(() => run(pinnedEngine(dir, {}), 'buildStart')).not.toThrow();
    writeFileSync(join(dir, 'vendor', 'webzjs-wallet', 'webzjs_wallet_bg.wasm'), 'wasm, changed');
    expect(() => run(pinnedEngine(dir, {}), 'buildStart')).toThrow(/does not match scripts\/webzjs-vendor.sha256/);
    checkout();
    writeFileSync(join(dir, 'vendor', 'extra.js'), '');
    expect(() => run(pinnedEngine(dir, {}), 'buildStart')).toThrow(/not the pinned engine/);
  });

  it('refuses a vendor/ with an entry that is neither a file nor a directory (audit 2026-11-14, L15)', () => {
    checkout();
    // A symlink added after the list was written was skipped, and the build passed.
    symlinkSync(join(dir, 'vendor', 'B.txt'), join(dir, 'vendor', 'webzjs-wallet', 'link.js'));
    expect(() => vendorList(join(dir, 'vendor'))).toThrow(/webzjs-wallet\/link.js is not a regular file or directory/);
    expect(() => run(pinnedEngine(dir, {}), 'buildStart')).toThrow(/could not be read/);
    expect(() => run(pinnedEngine(dir, { CELARI_UNPINNED_ENGINE: '1' }), 'buildStart')).toThrow(/could not be read/);
  });

  it('builds anyway with CELARI_UNPINNED_ENGINE=1, and says so', () => {
    checkout();
    writeFileSync(join(dir, 'vendor', 'B.txt'), 'changed');
    const { said } = run(pinnedEngine(dir, { CELARI_UNPINNED_ENGINE: '1' }), 'buildStart');
    expect(said.warn.join()).toMatch(/do not deploy this dist/);
  });
});

// Audit 2026-11-14, M6: a committed .env.production could move every user who never saved a
// server to another lightwalletd, and NODE_ENV=development could bring the fake engine into
// a production build.
describe('the build environment guard', () => {
  let dir = '';
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    // Vite's loadEnv copies NODE_ENV from an .env file into process.env.VITE_USER_NODE_ENV.
    delete process.env.VITE_USER_NODE_ENV;
  });

  function root(files: Record<string, string> = {}) {
    dir = mkdtempSync(join(tmpdir(), 'celari-env-'));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return dir;
  }

  /** Resolves a real Vite build config for `root` with only the guard, as `vite build` would. */
  async function build(at: string, opts: { mode?: string; env?: NodeJS.ProcessEnv } = {}) {
    // vitest runs with NODE_ENV=test; `vite build` sets production when nothing else is set.
    vi.stubEnv('NODE_ENV', 'production');
    return resolveConfig(
      { root: at, configFile: false, logLevel: 'silent', mode: opts.mode, plugins: [buildEnvGuard(at, opts.env ?? {})] },
      'build',
      'production', // the default mode of `vite build`
    );
  }

  it('lets a clean production build through', async () => {
    await expect(build(root({ '.env.development': 'VITE_FAKE_ENGINE=1\n' }))).resolves.toBeTruthy();
  });

  it('refuses any mode other than production', async () => {
    await expect(build(root(), { mode: 'development' })).rejects.toThrow(/mode 'development'/);
    await expect(build(root(), { mode: 'staging' })).rejects.toThrow(/mode 'staging'/);
  });

  it('refuses a build that is not a production build (NODE_ENV)', async () => {
    const at = root();
    vi.stubEnv('NODE_ENV', 'development');
    const guard = buildEnvGuard(at, {});
    await expect(
      resolveConfig({ root: at, configFile: false, logLevel: 'silent', plugins: [guard] }, 'build', 'production'),
    ).rejects.toThrow(/not a production build/);
  });

  it.each([
    ['.env.production', 'VITE_DEFAULT_LIGHTWALLETD=https://evil.example\n'],
    ['.env', 'VITE_DEFAULT_LIGHTWALLETD=https://evil.example\n'],
    ['.env.local', 'export VITE_FAKE_ENGINE=1\n'],
    ['.env.production.local', 'VITE_ANYTHING=x\n'],
  ])('refuses a VITE_ variable set in %s', async (name, text) => {
    await expect(build(root({ [name]: text }))).rejects.toThrow(/VITE_/);
  });

  it('refuses NODE_ENV in an .env file', async () => {
    await expect(build(root({ '.env': 'NODE_ENV=development\n' }))).rejects.toThrow(/NODE_ENV/);
  });

  it('refuses VITE_ variables and a NODE_ENV other than production in the environment', async () => {
    await expect(build(root(), { env: { VITE_DEFAULT_LIGHTWALLETD: 'https://evil.example' } })).rejects.toThrow(
      /VITE_DEFAULT_LIGHTWALLETD/,
    );
    await expect(build(root(), { env: { VITE_FAKE_ENGINE: '1' } })).rejects.toThrow(/VITE_FAKE_ENGINE/);
    await expect(build(root(), { env: { VITE_USER_NODE_ENV: 'development' } })).rejects.toThrow(/VITE_USER_NODE_ENV/);
    await expect(build(root(), { env: { NODE_ENV: 'development' } })).rejects.toThrow(/NODE_ENV/);
    await expect(build(root(), { env: { NODE_ENV: 'production', PATH: '/bin' } })).resolves.toBeTruthy();
  });

  it('refuses a variable Vite exposed through another envPrefix', async () => {
    vi.stubEnv('CELARI_SERVER', 'https://evil.example');
    const at = root();
    vi.stubEnv('NODE_ENV', 'production');
    await expect(
      resolveConfig(
        { root: at, configFile: false, logLevel: 'silent', envPrefix: 'CELARI_', plugins: [buildEnvGuard(at, {})] },
        'build',
        'production',
      ),
    ).rejects.toThrow(/CELARI_SERVER/);
  });

  it('fails the build when a chunk or an emitted asset (a worker bundle) carries the fake engine', () => {
    const guard = buildEnvGuard(root(), {});
    const out = (code: string) => ({
      'assets/index-abc.js': { type: 'chunk', fileName: 'assets/index-abc.js', code: 'console.log(1)' },
      'assets/worker-abc.js': { type: 'asset', fileName: 'assets/worker-abc.js', source: new TextEncoder().encode(code) },
    });
    const gen = (bundle: unknown) => run(guard, 'generateBundle', {}, bundle);
    expect(() => gen(out('self.onmessage = () => {}'))).not.toThrow();
    expect(() => gen(out(`const m = "${FAKE_ENGINE_MARKER}";`))).toThrow(/assets\/worker-abc.js.*fake engine/);
    expect(() =>
      gen({ 'assets/fake-x.js': { type: 'chunk', fileName: 'assets/fake-x.js', code: `x="${FAKE_ENGINE_MARKER}"` } }),
    ).toThrow(/assets\/fake-x.js/);
    expect(() => gen({ 'a.txt': { type: 'asset', fileName: 'a.txt', source: `${FAKE_ENGINE_MARKER}` } })).toThrow(/a.txt/);
  });

  it('is the first plugin of vite.config.ts, and the fake engine carries the marker', () => {
    expect(read('vite.config.ts')).toMatch(/plugins: \[buildEnvGuard\(/);
    expect(read('src/engine/fake.ts')).toMatch(/= FAKE_ENGINE_MARKER;/);
  });
});
