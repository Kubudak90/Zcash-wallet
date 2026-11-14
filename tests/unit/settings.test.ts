import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

// storage.ts opens IndexedDB when it loads, which the unit tests lack: an empty store stands in.
vi.mock('idb-keyval', () => ({
  createStore: () => () => Promise.resolve(undefined),
  get: async () => undefined,
  set: async () => {},
  del: async () => {},
  update: async () => {},
}));

/** The default lightwalletd server: the one Celari has always shipped. */
const CHAINSAFE = 'https://zcash-mainnet.chainsafe.dev';

describe('the default server (audit 2026-11-14, M6)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('cannot come from the build environment', async () => {
    // A stray .env.production (or a CI variable) set this; it must not move anyone's wallet.
    vi.stubEnv('VITE_DEFAULT_LIGHTWALLETD', 'https://evil.example');
    vi.resetModules();
    const storage = await import('../../src/lib/storage');
    const settings = await import('../../src/lib/settings');
    expect(storage.DEFAULT_SERVER).toBe(CHAINSAFE);
    expect(settings.DEFAULT_SERVER).toBe(CHAINSAFE);
    expect(storage.defaultSettings().serverUrl).toBe(CHAINSAFE);
    expect((await storage.storage.getSettings()).serverUrl).toBe(CHAINSAFE);
  });

  it('is a literal in the source, read from no environment variable', () => {
    for (const file of ['src/lib/settings.ts', 'src/lib/storage.ts']) {
      const source = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
      expect(source, file).not.toMatch(/import\.meta\.env/);
    }
  });

  it('keeps the settings defaults as they were', async () => {
    const { defaultSettings } = await import('../../src/lib/settings');
    expect(defaultSettings()).toEqual({
      lang: 'en',
      serverUrl: CHAINSAFE,
      autoLockMinutes: 15,
      hideBalances: false,
      historyEnhancement: true,
    });
  });
});
