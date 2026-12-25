import { afterEach, describe, expect, it, vi } from 'vitest';

// Stand-ins: the real engine needs vendor/ (wasm), and which class loadEngine builds is all
// this file checks.
vi.mock('../../src/engine/webzjs', () => ({ WebzjsEngine: class { readonly which = 'webzjs'; } }));
vi.mock('../../src/engine/fake', () => ({ FakeEngine: class { readonly which = 'fake'; } }));

import { loadEngine } from '../../src/engine';

// Audit 2026-11-14, M6: the fake engine was gated on import.meta.env.DEV alone, and a .env
// with NODE_ENV=development makes DEV true in a `vite build` whose mode is 'production'.
describe('loadEngine', () => {
  afterEach(() => vi.unstubAllEnvs());

  const which = async () => ((await loadEngine()) as unknown as { which: string }).which;

  it('gives the fake engine only on the dev server (mode development) with VITE_FAKE_ENGINE=1', async () => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('PROD', false);
    vi.stubEnv('MODE', 'development');
    vi.stubEnv('VITE_FAKE_ENGINE', '1');
    expect(await which()).toBe('fake');
  });

  it('never gives it to a build in production mode, even when DEV is true (NODE_ENV=development)', async () => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('PROD', false);
    vi.stubEnv('MODE', 'production');
    vi.stubEnv('VITE_FAKE_ENGINE', '1');
    expect(await which()).toBe('webzjs');
  });

  it('never gives it without VITE_FAKE_ENGINE=1, nor in a production build', async () => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('PROD', false);
    vi.stubEnv('MODE', 'development');
    vi.stubEnv('VITE_FAKE_ENGINE', '');
    expect(await which()).toBe('webzjs');
    vi.stubEnv('DEV', false);
    vi.stubEnv('PROD', true);
    vi.stubEnv('MODE', 'production');
    vi.stubEnv('VITE_FAKE_ENGINE', '1');
    expect(await which()).toBe('webzjs');
  });
});
