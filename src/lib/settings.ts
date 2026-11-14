// The settings of this browser and their defaults. Pure: nothing here opens storage, so the
// defaults can be read (and tested) without IndexedDB. storage.ts reads and writes them.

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
