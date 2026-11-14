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

  it('keeps workers.dev on, as it is live: wallets made there live in that origin (reviewer R3)', () => {
    expect(cfg.workers_dev).toBe(true);
  });

  it('holds no account id or token', () => {
    expect(TOML).not.toMatch(/account_id|api_token|[0-9a-f]{32}/i);
  });

  it('marks every value not read from the live Worker, so release.sh refuses until they are', () => {
    const marked = parseToml(TOML).unconfirmed.map((l) => l.split(':')[1]!.trim().split(' ')[0]);
    expect(marked).toEqual([
      'compatibility_date',
      'compatibility_flags',
      'preview_urls',
      'logpush',
      'enabled',
      'html_handling',
      'not_found_handling',
      'pattern',
    ]);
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
    expect(() => expectedConfig(parseToml(TOML.replace(/^workers_dev = true$/m, '')))).toThrow(/workers_dev must be stated/);
    expect(() => expectedConfig(parseToml(TOML.replace(/^keep_vars = true$/m, 'keep_vars = false')))).toThrow(/keep_vars/);
  });

  it('reports each difference with the live Worker, and says which ones rollback does not undo (reviewer R2)', () => {
    const want = expectedConfig(parseToml(TOML));
    expect(diffConfig(want, { ...want }).differs).toBe(false);
    const { lines, differs } = diffConfig(want, { ...want, workers_dev: false, not_found_handling: '404-page' });
    expect(differs).toBe(true);
    expect(lines.filter((l) => l.startsWith('DIFFERS'))).toEqual([
      'DIFFERS  workers_dev: live false, repository true (not versioned: wrangler rollback does NOT restore it)',
      'DIFFERS  not_found_handling: live "404-page", repository "none" (versioned)',
    ]);
  });
});
