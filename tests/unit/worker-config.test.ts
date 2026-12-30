import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { checkEngines, diffConfig, expectedConfig, parseToml } from '../../deploy/cloudflare/config.mjs';
import type { Engine } from '../../deploy/cloudflare/handler.js';

// The celari-app Worker's configuration in the repository (audit 2026-11-14, H1.4; reviewer R2,
// R3, R15): what deploy/release.sh compares with the live Worker before it deploys.

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const TOML = read('deploy/cloudflare/wrangler.toml');
const ENGINES = JSON.parse(read('deploy/cloudflare/engines.json')) as Engine[];

/** The engine the live Worker served when the Worker moved into the repository (tree of 8de9946). */
const LIVE_ENGINE: Engine = {
  path: '/assets/webzjs_wallet_bg-lwSo2sct.wasm',
  size: 60632213,
  sha256: 'de38cd03add21d1f68825a55010edc7740ad48c855edff018041f2a734edddf3',
};

describe('deploy/cloudflare/wrangler.toml', () => {
  const cfg = expectedConfig(parseToml(TOML));

  it('names the live Worker, its R2 bucket and its custom domain', () => {
    expect(cfg.name).toBe('celari-app');
    expect(cfg.bindings).toEqual(['r2_bucket WASM celari-app-wasm']);
    expect(cfg.routes).toEqual(['custom_domain app.celariwallet.com']);
    expect(parseToml(TOML).data).toMatchObject({ main: 'worker.js', keep_vars: true, assets: { directory: './site' } });
  });

  it('states workers.dev and preview URLs as they are live (off): a deploy never switches an origin on or off (reviewer R3)', () => {
    expect(cfg.workers_dev).toBe(false);
    expect(cfg.preview_urls).toBe(false);
  });

  it('holds no account id or token', () => {
    expect(TOML).not.toMatch(/account_id|api_token|[0-9a-f]{32}/i);
  });

  it('has no value left that was not read from the live Worker (release.sh refuses while one is)', () => {
    expect(parseToml(TOML).unconfirmed).toEqual([]);
    expect(cfg).toMatchObject({ compatibility_date: '2026-11-09', logpush: false, observability: true, not_found_handling: '404-page' });
  });

  it('routes exactly the engines of engines.json to the Worker', () => {
    const assets = parseToml(TOML).data.assets as { run_worker_first: string[] };
    expect([...assets.run_worker_first].sort()).toEqual(ENGINES.map((e) => e.path).sort());
    expect(() => checkEngines(parseToml(TOML), ENGINES)).not.toThrow();
  });
});

describe('deploy/cloudflare/engines.json (reviewer R15)', () => {
  it('still lists the engine the live Worker serves today; the list only grows', () => {
    expect(ENGINES).toContainEqual(LIVE_ENGINE);
    expect(() => checkEngines(parseToml(TOML), ENGINES, [LIVE_ENGINE])).not.toThrow();
  });

  const toml = (paths: string[]) => parseToml(`[assets]\nrun_worker_first = [${paths.map((p) => `"${p}"`).join(', ')}]\n`);
  const NEW: Engine = { path: '/assets/webzjs_wallet_bg-N3wN3wN3.wasm', size: 5, sha256: 'a'.repeat(64) };

  it('accepts a new engine added next to the old one', () => {
    expect(() => checkEngines(toml([LIVE_ENGINE.path, NEW.path]), [LIVE_ENGINE, NEW], [LIVE_ENGINE])).not.toThrow();
  });

  it('refuses an engine of the previous release that was dropped or changed', () => {
    expect(() => checkEngines(toml([NEW.path]), [NEW], [LIVE_ENGINE])).toThrow(/is gone; the list only grows/);
    const changed = { ...LIVE_ENGINE, size: LIVE_ENGINE.size + 1 };
    expect(() => checkEngines(toml([LIVE_ENGINE.path]), [changed], [LIVE_ENGINE])).toThrow(/changed since the previous release/);
  });

  it('refuses run_worker_first that does not list exactly the engines', () => {
    expect(() => checkEngines(toml([LIVE_ENGINE.path]), [LIVE_ENGINE, NEW])).toThrow(/run_worker_first/);
    expect(() => checkEngines(toml([LIVE_ENGINE.path, '/assets/*']), [LIVE_ENGINE])).toThrow(/run_worker_first/);
  });

  it('refuses malformed or duplicated entries', () => {
    expect(() => checkEngines(toml([]), [])).toThrow(/non-empty/);
    expect(() => checkEngines(toml([NEW.path]), [NEW, NEW])).toThrow(/twice/);
    expect(() => checkEngines(toml([NEW.path]), [{ ...NEW, extra: 1 }])).toThrow(/not an engine entry/);
    expect(() => checkEngines(toml(['/index.html']), [{ ...NEW, path: '/index.html' }])).toThrow(/not an engine entry/);
  });
});

// Review of the release pipeline, items 12 and 13: nothing is deployed with an unpinned
// wrangler, and the landing page's Worker, which has no release script of its own, is not
// deployed from the repository while its settings are guesses.
describe('deploying without release.sh', () => {
  const DOCS = ['deploy/README.md', 'landing/README.md', 'landing/wrangler.toml', 'deploy/cloudflare/wrangler.toml', 'README.md', 'SECURITY.md'];

  it('no document tells anyone to run wrangler through npx', () => {
    // `npx wrangler` fetches whatever version is current, `npx wrangler@x` whatever the registry
    // serves under that version: neither is the lockfile's package.
    for (const doc of DOCS) expect(read(doc), doc).not.toMatch(/npx\s+wrangler|wrangler@/);
    // The scripts: no command line with npx (comments may name it).
    const code = (path: string) => read(path).split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n');
    for (const script of ['deploy/release.sh', 'deploy/lib.sh', 'scripts/verify-live.sh']) expect(code(script), script).not.toMatch(/npx/);
  });

  it('the rollback in the documents is release.sh --rollback, which installs the pinned wrangler', () => {
    expect(read('deploy/README.md')).toContain('`deploy/release.sh --rollback <version id>`');
    expect(read('deploy/README.md')).not.toMatch(/wrangler rollback <previous version>/);
    expect(read('deploy/release.sh')).toContain('"$NPM" ci --ignore-scripts --no-audit --no-fund');
  });

  it('landing/wrangler.toml and its README forbid wrangler deploy while a value is UNCONFIRMED, and publish the pages as versions', () => {
    const toml = read('landing/wrangler.toml');
    const marks = parseToml(toml).unconfirmed;
    const readme = read('landing/README.md').replace(/\s+/g, ' ');
    if (marks.length > 0) {
      expect(toml).toContain('# NEVER `wrangler deploy` WHILE A MARK IS LEFT.');
      expect(toml.replace(/\n# /g, ' ')).toContain('do not run it until every mark is gone');
      expect(readme).toContain('**Do not run `wrangler deploy` yet.**');
      expect(readme).toContain('nothing compares them with it or refuses a deploy while they remain');
      // Only what a version does not carry may still be a guess: the Worker's addresses.
      for (const mark of marks) expect(mark).toMatch(/workers_dev|preview_urls|pattern/);
    } else {
      // The marks are gone: say how it is deployed and checked now, and change this test.
      expect(toml).not.toContain('WHILE A MARK IS LEFT');
    }
    // Either way the command is the lockfile-pinned wrangler.
    expect(readme).toContain('(cd deploy/cloudflare && npm ci --ignore-scripts)');
    expect(readme).toContain('../deploy/cloudflare/node_modules/.bin/wrangler versions upload');
    expect(readme).toContain('../deploy/cloudflare/node_modules/.bin/wrangler versions deploy');
  });

  it('landing/wrangler.toml has no script and holds no account id or token', () => {
    const toml = read('landing/wrangler.toml');
    const { data } = parseToml(toml);
    expect(data.main).toBeUndefined();
    expect(data).toMatchObject({ name: 'celari-site', assets: { directory: './public' } });
    expect(toml).not.toMatch(/account_id|api_token|[0-9a-f]{32}/i);
  });

  it('the owner checklist names what only the owner can do', () => {
    const doc = read('deploy/README.md').replace(/\s+/g, ' ');
    for (const item of ['Release signing key', 'Private vulnerability reporting', 'Protect `main`', 'Protect the `app-*` tags', 'No Workers Builds connection']) {
      expect(doc, item).toContain(`- [ ] **${item}`);
    }
    expect(doc).toContain('## What the comparison with the live Worker cannot see');
  });
});

describe('the wrangler.toml reader', () => {
  it('refuses TOML outside the subset it reads', () => {
    for (const bad of [
      "name = 'single'",
      'name = "a\\"b"',
      'routes = [{ pattern = "x" }]',
      'name = "a"\nname = "b"',
      'run_worker_first = [1]',
      'x = 1.5',
      'name = "unterminated',
    ]) {
      expect(() => parseToml(bad), bad).toThrow(/wrangler.toml:\d+/);
    }
  });

  it('refuses settings it does not compare with the live Worker, and settings left to defaults', () => {
    expect(() => expectedConfig(parseToml(`account_id = "x"\n${TOML}`))).toThrow();
    expect(() => expectedConfig(parseToml(TOML.replace(/^workers_dev = false$/m, '')))).toThrow(/workers_dev must be stated/);
    expect(() => expectedConfig(parseToml(TOML.replace(/^keep_vars = true$/m, 'keep_vars = false')))).toThrow(/keep_vars/);
  });

  it('reports each difference with the live Worker, and says which ones rollback does not undo (reviewer R2)', () => {
    const want = expectedConfig(parseToml(TOML));
    expect(diffConfig(want, { ...want }).differs).toBe(false);
    const { lines, differs } = diffConfig(want, { ...want, workers_dev: true, not_found_handling: 'none' });
    expect(differs).toBe(true);
    expect(lines.filter((l) => l.startsWith('DIFFERS'))).toEqual([
      'DIFFERS  workers_dev: live true, repository false (not versioned: wrangler rollback does NOT restore it)',
      'DIFFERS  not_found_handling: live "none", repository "404-page" (versioned)',
    ]);
  });
});
