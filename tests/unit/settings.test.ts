import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

// storage.ts opens IndexedDB when it loads, which the unit tests lack: a map stands in.
const idb = vi.hoisted(() => new Map<string, unknown>());
vi.mock('idb-keyval', () => ({
  createStore: () => () => Promise.resolve(undefined),
  get: async (key: string) => structuredClone(idb.get(key)),
  set: async (key: string, value: unknown) => void idb.set(key, structuredClone(value)),
  del: async (key: string) => void idb.delete(key),
  update: async (key: string, updater: (old: unknown) => unknown) => void idb.set(key, updater(idb.get(key))),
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

describe('settings read from storage (audit 2026-11-14, L4.1)', () => {
  const load = async () => (await import('../../src/lib/settings')).sanitizeSettings;

  it('takes an unknown language as English', async () => {
    const sanitize = await load();
    const r = sanitize({ lang: 'de' });
    expect(r.settings.lang).toBe('en');
    expect(r.fixed).toEqual(['lang']);
    expect(sanitize({ lang: 'tr' }).settings.lang).toBe('tr');
  });

  it('clamps the auto-lock time to the choices Settings offers', async () => {
    const sanitize = await load();
    expect(sanitize({ autoLockMinutes: 1e9 }).settings.autoLockMinutes).toBe(60);
    expect(sanitize({ autoLockMinutes: 0 }).settings.autoLockMinutes).toBe(5);
    expect(sanitize({ autoLockMinutes: -3 }).settings.autoLockMinutes).toBe(5);
    expect(sanitize({ autoLockMinutes: 20 }).settings.autoLockMinutes).toBe(15);
    expect(sanitize({ autoLockMinutes: 'x' }).settings.autoLockMinutes).toBe(15);
    expect(sanitize({ autoLockMinutes: Number.NaN }).settings.autoLockMinutes).toBe(15);
    expect(sanitize({ autoLockMinutes: Infinity }).settings.autoLockMinutes).toBe(15);
    expect(sanitize({ autoLockMinutes: 1e9 }).fixed).toEqual(['autoLockMinutes']);
  });

  it('keeps a stored server it cannot normalise, unchanged, and flags it', async () => {
    const sanitize = await load();
    // Builds before review round 8 saved any https URL; moving such a wallet to the default
    // server would send its IP and sync there without asking (reviewer D4-R3).
    expect(sanitize({ serverUrl: 'http://evil' })).toMatchObject({
      settings: { serverUrl: 'http://evil' },
      invalid: ['serverUrl'],
      fixed: [],
    });
    expect(sanitize({ serverUrl: 'https://u:p@x.example' })).toMatchObject({
      settings: { serverUrl: 'https://u:p@x.example' },
      invalid: ['serverUrl'],
    });
  });

  it('normalises a server it can, and gives a missing one the default', async () => {
    const sanitize = await load();
    expect(sanitize({ serverUrl: 'https://Lightd.example.com/' })).toMatchObject({
      settings: { serverUrl: 'https://lightd.example.com' },
      invalid: [],
      fixed: ['serverUrl'],
    });
    expect(sanitize({}).settings.serverUrl).toBe(CHAINSAFE);
    expect(sanitize({}).fixed).toEqual([]);
    expect(sanitize({ serverUrl: 42 })).toMatchObject({ settings: { serverUrl: CHAINSAFE }, fixed: ['serverUrl'] });
    expect(sanitize(undefined).settings).toEqual(sanitize({}).settings);
    expect(sanitize('junk').settings).toEqual(sanitize({}).settings);
  });

  it('gives the switches their defaults when they are not booleans', async () => {
    const sanitize = await load();
    const r = sanitize({ hideBalances: 'yes', historyEnhancement: 0 });
    expect(r.settings).toMatchObject({ hideBalances: false, historyEnhancement: true });
    expect(r.fixed).toEqual(['hideBalances', 'historyEnhancement']);
    expect(sanitize({ hideBalances: true, historyEnhancement: false }).settings).toMatchObject({
      hideBalances: true,
      historyEnhancement: false,
    });
  });

  it('are checked when storage reads them, and nothing is written back', async () => {
    const { storage } = await import('../../src/lib/storage');
    idb.set('settings', { lang: 'de', autoLockMinutes: 1e9, serverUrl: 'https://u:p@x.example', hideBalances: true });
    try {
      expect(await storage.loadSettings()).toEqual({
        settings: {
          lang: 'en',
          serverUrl: 'https://u:p@x.example',
          autoLockMinutes: 60,
          hideBalances: true,
          historyEnhancement: true,
        },
        fixed: ['lang', 'autoLockMinutes'],
        invalid: ['serverUrl'],
      });
      expect((await storage.getSettings()).autoLockMinutes).toBe(60);
      // Reading changes nothing stored.
      expect(idb.get('settings')).toMatchObject({ lang: 'de', autoLockMinutes: 1e9 });
    } finally {
      idb.clear();
    }
  });

  it('reads what an older build stored, with fewer keys, as it reads today', async () => {
    const sanitize = await load();
    // The first release stored lang, serverUrl and autoLockMinutes only (1ffb0a1).
    expect(sanitize({ lang: 'tr', serverUrl: 'https://lightd.example.com/', autoLockMinutes: 30 })).toEqual({
      settings: {
        lang: 'tr',
        serverUrl: 'https://lightd.example.com',
        autoLockMinutes: 30,
        hideBalances: false,
        historyEnhancement: true,
      },
      fixed: ['serverUrl'],
      invalid: [],
    });
  });

  it('passes every value the UI can save unchanged', async () => {
    const { sanitizeSettings, AUTO_LOCK_CHOICES } = await import('../../src/lib/settings');
    for (const lang of ['en', 'tr'] as const)
      for (const autoLockMinutes of AUTO_LOCK_CHOICES)
        for (const hideBalances of [false, true])
          for (const historyEnhancement of [false, true])
            for (const serverUrl of [CHAINSAFE, 'https://lightd.example.com:9067', 'https://lightd.example.com/grpc']) {
              const s = { lang, serverUrl, autoLockMinutes, hideBalances, historyEnhancement };
              expect(sanitizeSettings(s)).toEqual({ settings: s, fixed: [], invalid: [] });
            }
  });

  it('keeps the auto-lock choices Settings has offered since the first release', async () => {
    const { AUTO_LOCK_CHOICES } = await import('../../src/lib/settings');
    expect(AUTO_LOCK_CHOICES).toEqual([5, 15, 30, 60]);
  });
});

describe('a settings change (audit 2026-11-14, L5)', () => {
  it('writes only the keys it changes, over what is stored', async () => {
    const { mergeSettings } = await import('../../src/lib/settings');
    const B = 'https://lightd.example.com';
    expect(mergeSettings({ serverUrl: B, lang: 'en' }, { lang: 'tr' })).toMatchObject({ serverUrl: B, lang: 'tr' });
    // A stored server no build could connect to is not rewritten by an unrelated toggle.
    expect(mergeSettings({ serverUrl: 'https://u:p@x' }, { hideBalances: true })).toMatchObject({
      serverUrl: 'https://u:p@x',
      hideBalances: true,
    });
    // Nothing stored yet: the defaults, with the change.
    expect(mergeSettings(undefined, { lang: 'tr' })).toEqual({
      lang: 'tr',
      serverUrl: CHAINSAFE,
      autoLockMinutes: 15,
      hideBalances: false,
      historyEnhancement: true,
    });
  });

  // Only the keys of the change are checked: sanitising the whole stored object on every write
  // would rewrite a server the user typed in another form, and drop what a newer build stored.
  it('an unrelated toggle writes everything else back exactly as stored: unnormalised, out of range or unknown', async () => {
    const { mergeSettings } = await import('../../src/lib/settings');
    const stored = {
      lang: 'de',
      // Normalisable, but not in the normal form: reading normalises it, a write must not.
      serverUrl: 'https://Lightd.Example.com/',
      autoLockMinutes: 1e9,
      hideBalances: 'yes',
      // What a newer build may store next to today's keys.
      theme: { name: 'dark', contrast: 2 },
    };
    expect(mergeSettings(stored, { historyEnhancement: false })).toEqual({ ...stored, historyEnhancement: false });
    // Reading them is where they are checked, with nothing written back.
    const { sanitizeSettings } = await import('../../src/lib/settings');
    expect(sanitizeSettings(mergeSettings(stored, { historyEnhancement: false })).settings).toEqual({
      lang: 'en',
      serverUrl: 'https://lightd.example.com',
      autoLockMinutes: 60,
      hideBalances: false,
      historyEnhancement: false,
    });
  });

  it('sanitises the keys it changes', async () => {
    const { mergeSettings } = await import('../../src/lib/settings');
    expect(mergeSettings({ lang: 'tr' }, { autoLockMinutes: 1e9 })).toMatchObject({ lang: 'tr', autoLockMinutes: 60 });
    expect(mergeSettings({}, { serverUrl: 'https://Lightd.example.com/' }).serverUrl).toBe('https://lightd.example.com');
  });
});

describe('removing the wallet (audit 2026-11-14, L4.3)', () => {
  it('puts the server back to the default and keeps the rest', async () => {
    const { settingsAfterWipe } = await import('../../src/lib/settings');
    expect(
      settingsAfterWipe({
        lang: 'tr',
        serverUrl: 'https://lightd.example.com',
        autoLockMinutes: 30,
        hideBalances: true,
        historyEnhancement: false,
      }),
    ).toEqual({ lang: 'tr', serverUrl: CHAINSAFE, autoLockMinutes: 30, hideBalances: true, historyEnhancement: false });
  });
});
