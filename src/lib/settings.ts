// The settings of this browser and their defaults. Pure: nothing here opens storage, so the
// defaults can be read (and tested) without IndexedDB. storage.ts reads and writes them.

import { normalizeServerUrl } from './serverUrl';

export interface Settings {
  lang: 'tr' | 'en';
  serverUrl: string;
  autoLockMinutes: number;
  /** Amounts show as a placeholder (useHideBalances); kept across locks. */
  hideBalances: boolean;
  /**
   * Sync passes fetch the wallet's own transactions in full (ZcashEngine.setHistoryEnhancement):
   * memos, and after a restore the recipients and fees of past sends; the server then learns
   * which transactions are the wallet's. On by default.
   */
  historyEnhancement: boolean;
}

/**
 * The lightwalletd server a wallet uses until its owner picks another in Settings. A literal, read
 * from no build variable: before, VITE_DEFAULT_LIGHTWALLETD replaced it, so a stray .env file or CI
 * variable could move every wallet that never saved a server to another one, without the
 * confirmation Settings asks for (audit 2026-11-14, M6).
 */
export const DEFAULT_SERVER = 'https://zcash-mainnet.chainsafe.dev';

/**
 * English is the primary language, whatever the browser's: Turkish is one tap
 * away on Welcome, Unlock and Settings. A language chosen earlier is stored
 * with the settings and still wins (getSettings spreads it over these).
 */
export function defaultSettings(): Settings {
  return { lang: 'en', serverUrl: DEFAULT_SERVER, autoLockMinutes: 15, hideBalances: false, historyEnhancement: true };
}

/** The auto-lock times Settings offers, in minutes; the same since the first release. */
export const AUTO_LOCK_CHOICES: readonly number[] = [5, 15, 30, 60];

/** Settings as read from storage, with what reading them had to change or could not. */
export interface SanitizedSettings {
  settings: Settings;
  /** Keys whose stored value was replaced or normalised (a stored server written in another form included). */
  fixed: (keyof Settings)[];
  /**
   * Keys whose stored value is kept although it is not valid: only a server address no current
   * build saves (see sanitizeServerUrl). The lock screen points it out (audit 2026-11-14, L4.2).
   */
  invalid: (keyof Settings)[];
}

type Check<K extends keyof Settings> = (value: unknown) => { value: Settings[K]; invalid?: boolean };

/**
 * A stored server address. One normalizeServerUrl accepts is stored in its normal form. One it
 * refuses is kept as it is and flagged: builds before review round 8 saved any https URL (with a
 * user name, a query or a fragment), and such an address never connected (fetch refuses
 * credentials, the gRPC paths went to the server's root, CSP blocks plain http), so it fails as
 * it always did. Replacing it with DEFAULT_SERVER would move a user who chose another server to
 * the default operator, its IP and sync with it, without asking (audit 2026-11-14, L4.1).
 */
const sanitizeServerUrl: Check<'serverUrl'> = (value) => {
  if (typeof value !== 'string') return { value: DEFAULT_SERVER };
  const normal = normalizeServerUrl(value);
  return normal === null ? { value, invalid: true } : { value: normal };
};

/**
 * Each setting's check. Storage is plain IndexedDB that any script of the origin (or a tab
 * left open with DevTools) can write, so nothing read from it is taken as it is: an auto-lock
 * time of 1e9 minutes would never lock (audit 2026-11-14, L4.1).
 */
const CHECKS: { [K in keyof Settings]: Check<K> } = {
  lang: (v) => ({ value: v === 'tr' || v === 'en' ? v : 'en' }),
  serverUrl: sanitizeServerUrl,
  autoLockMinutes: (v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return { value: defaultSettings().autoLockMinutes };
    // Clamped to the choices' range, then down to the nearest choice: never longer than asked for.
    const clamped = Math.min(Math.max(v, AUTO_LOCK_CHOICES[0]!), AUTO_LOCK_CHOICES[AUTO_LOCK_CHOICES.length - 1]!);
    return { value: AUTO_LOCK_CHOICES.filter((n) => n <= clamped).pop()! };
  },
  hideBalances: (v) => ({ value: typeof v === 'boolean' ? v : defaultSettings().hideBalances }),
  historyEnhancement: (v) => ({ value: typeof v === 'boolean' ? v : defaultSettings().historyEnhancement }),
};

const KEYS = Object.keys(CHECKS) as (keyof Settings)[];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Settings from what storage holds: each key checked (CHECKS), a missing one at its default.
 * A key that is missing is not 'fixed': older builds stored fewer settings.
 */
export function sanitizeSettings(raw: unknown): SanitizedSettings {
  const stored = isRecord(raw) ? raw : {};
  const settings = defaultSettings();
  const fixed: (keyof Settings)[] = [];
  const invalid: (keyof Settings)[] = [];
  for (const key of KEYS) {
    if (!(key in stored)) continue;
    const { value, invalid: bad } = (CHECKS[key] as Check<typeof key>)(stored[key]);
    (settings as unknown as Record<string, unknown>)[key] = value;
    if (bad) invalid.push(key);
    else if (value !== stored[key]) fixed.push(key);
  }
  return { settings, fixed, invalid };
}

/** Only the keys of `patch`, each checked as sanitizeSettings checks it. */
export function sanitizePatch(patch: Partial<Settings>): Partial<Settings> {
  const out: Record<string, unknown> = {};
  for (const key of KEYS) if (key in patch) out[key] = (CHECKS[key] as Check<typeof key>)(patch[key]).value;
  return out as Partial<Settings>;
}

/**
 * The object a settings change stores: what is stored, with the keys of `patch` (checked) over
 * it. The other keys are written back as they are, so an unrelated toggle never rewrites a
 * stored server address, and a page left open with older settings does not undo a change made
 * in another (audit 2026-11-14, L5). Unknown keys a newer build stored stay.
 */
export function mergeSettings(stored: unknown, patch: Partial<Settings>): Settings {
  return { ...defaultSettings(), ...(isRecord(stored) ? stored : {}), ...sanitizePatch(patch) } as Settings;
}

/**
 * The settings "Remove wallet" leaves: the server back to the default, so the next wallet does
 * not start on the removed one's custom server unasked; language and display choices stay
 * (audit 2026-11-14, L4.3).
 */
export function settingsAfterWipe<T extends object>(stored: T): T & { serverUrl: string } {
  return { ...stored, serverUrl: DEFAULT_SERVER };
}
