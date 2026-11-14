// Browser persistence. The vault and wallet database are only ever stored
// encrypted (see vault.ts); settings and metadata hold nothing secret.

import { createStore, del, get, update } from 'idb-keyval';

import { mergeSettings, sanitizeSettings, settingsAfterWipe, type SanitizedSettings, type Settings } from './settings';
import type { EncryptedBlob, VaultRecord } from './vault';

const store = createStore('celari', 'kv');

/**
 * The database an older engine wrote, kept while the wallet is rebuilt and
 * rescanned in the current engine's format, until a pass that reaches the tip
 * has been saved (see WalletController.unlock). Encrypted like 'db'.
 */
const LEGACY_DB = 'db-legacy';

export type WalletKind = 'seed' | 'view';

export interface WalletMeta {
  kind: WalletKind;
  birthday: number;
  createdAt: number;
  /**
   * The engine's id of the wallet's account, written with each database Celari
   * creates. The engine may not name it from the database alone (WebZjs has no
   * account list before a pass has set the chain tip). Absent in metadata written
   * before the engine port.
   */
  accountId?: number;
}

// The settings and their defaults live in settings.ts, which opens no storage; re-exported for
// the modules that import them from here.
export { DEFAULT_SERVER, defaultSettings, type SanitizedSettings, type Settings } from './settings';

/**
 * A wallet is stored already: another Celari tab added one after this page looked
 * (review round 7, PLAT-1). Nothing was written.
 */
export class WalletExistsError extends Error {
  constructor() {
    super('a wallet is already stored in this browser');
    this.name = 'WalletExistsError';
  }
}

/** What readThenWrite reads before `decide` runs. */
interface Stored {
  vault: VaultRecord | undefined;
  meta: WalletMeta | undefined;
  /** As stored, unchecked (see sanitizeSettings). */
  settings: unknown;
}

/**
 * One readwrite transaction that first reads the stored vault, meta and settings, then lets
 * `decide` put and delete (or not) on what it read: no other tab can write between the
 * read and the writes. Resolves with what `decide` returned once the transaction commits;
 * `decide` throwing aborts it, and nothing is written.
 */
function readThenWrite<T>(decide: (stored: Stored, s: IDBObjectStore) => T): Promise<T> {
  return store(
    'readwrite',
    (s) =>
      new Promise<T>((resolve, reject) => {
        let outcome: { value: T } | { error: unknown } | null = null;
        const vault = s.get('vault');
        const meta = s.get('meta');
        const settings = s.get('settings');
        // The requests of one transaction complete in order: the others are done here.
        settings.onsuccess = () => {
          try {
            outcome = { value: decide({ vault: vault.result, meta: meta.result, settings: settings.result }, s) };
          } catch (error) {
            outcome = { error };
            s.transaction.abort();
          }
        };
        s.transaction.oncomplete = () => {
          if (outcome && 'value' in outcome) resolve(outcome.value);
          else reject(new Error('the transaction ended before its reads'));
        };
        s.transaction.onabort = () => reject(outcome && 'error' in outcome ? outcome.error : s.transaction.error);
      }),
  );
}

export const storage = {
  getVault: () => get<VaultRecord>('vault', store),
  getMeta: () => get<WalletMeta>('meta', store),
  getDb: () => get<EncryptedBlob>('db', store),

  /**
   * Saves the wallet database, only while the stored vault is still the one `salt`
   * belongs to: true once written, false when the wallet was removed or replaced (in
   * another tab) since this page opened it. Writing then would bring a removed wallet's
   * data back, or put it over the next wallet's (review round 7, VAULT-2, SPEND-5).
   */
  setDb: (blob: EncryptedBlob, salt: string) =>
    readThenWrite(({ vault }, s) => {
      if (vault?.kdf.salt !== salt) return false;
      s.put(blob, 'db');
      return true;
    }),

  /**
   * A new wallet: nothing of an earlier one (an old-format copy included) stays. Refused
   * with WalletExistsError when a wallet is stored already (the same test as boot()'s for
   * the lock screen): this page showed onboarding before another tab added one, and
   * replacing it here would drop that wallet's only stored copy of its secret without the
   * warning and typed confirmation of "Remove wallet" (review round 7, PLAT-1).
   */
  saveWallet: (vault: VaultRecord, meta: WalletMeta, db: EncryptedBlob) =>
    readThenWrite((stored, s) => {
      if (stored.vault !== undefined && stored.meta !== undefined) throw new WalletExistsError();
      s.put(vault, 'vault');
      s.put(meta, 'meta');
      s.put(db, 'db');
      s.delete(LEGACY_DB);
    }),

  /**
   * Replaces the stored vault with `next` (the same wallet and password, the secret sealed
   * again), only while the stored one has the same salt: true once written.
   */
  upgradeVault: (next: VaultRecord) =>
    readThenWrite(({ vault }, s) => {
      if (vault?.kdf.salt !== next.kdf.salt) return false;
      s.put(next, 'vault');
      return true;
    }),

  /**
   * A database rebuilt from the secret replaces the stored one, with its metadata,
   * in one transaction. `legacy` (the old-format blob it replaces) is kept under
   * db-legacy; null leaves db-legacy as it is. Like setDb, only while the stored vault is
   * the one `salt` belongs to; otherwise nothing is written and it throws.
   */
  replaceDb: (db: EncryptedBlob, meta: WalletMeta, legacy: EncryptedBlob | null, salt: string) =>
    readThenWrite(({ vault }, s) => {
      if (vault?.kdf.salt !== salt) throw new Error('the wallet was removed or replaced in another tab');
      s.put(db, 'db');
      s.put(meta, 'meta');
      if (legacy) s.put(legacy, LEGACY_DB);
    }),

  getLegacyDb: () => get<EncryptedBlob>(LEGACY_DB, store),
  async hasLegacyDb(): Promise<boolean> {
    return (await get(LEGACY_DB, store)) !== undefined;
  },
  dropLegacyDb: () => del(LEGACY_DB, store),

  /**
   * The stored settings, each checked (sanitizeSettings): a value no build saves is replaced,
   * except a server address, which is kept and flagged (audit 2026-11-14, L4.1). Nothing is
   * written back; a later change writes only its own keys.
   */
  async loadSettings(): Promise<SanitizedSettings> {
    return sanitizeSettings(await get<unknown>('settings', store));
  },
  async getSettings(): Promise<Settings> {
    return (await storage.loadSettings()).settings;
  },
  /**
   * Applies `patch` to the stored settings in one readwrite transaction (idb-keyval update):
   * only its keys change, each checked, over what is stored now (mergeSettings). A page left
   * open with older settings wrote its whole object before, so changing the language there
   * undid a server chosen in another tab since (audit 2026-11-14, L5). Resolves with the
   * settings as stored, read as getSettings reads them.
   */
  async updateSettings(patch: Partial<Settings>): Promise<Settings> {
    // update() resolves to nothing: the merged value is kept from inside the transaction.
    let merged: Settings | undefined;
    await update<unknown>(
      'settings',
      (stored) => {
        merged = mergeSettings(stored, patch);
        return merged;
      },
      store,
    );
    return sanitizeSettings(merged).settings;
  },

  /**
   * Removes the wallet whose vault has `salt`, in one transaction: true once removed (or when
   * no vault is stored, the leftovers go). False, writing nothing, when the stored vault is
   * another one: the confirmation was given for a wallet that another tab removed and
   * replaced since (review round 8, F-01). In the same transaction the server goes back to the
   * default, the other settings stay (settingsAfterWipe, audit 2026-11-14, L4.3).
   */
  wipeWallet: (salt: string | null) =>
    readThenWrite(({ vault, settings }, s) => {
      if (vault !== undefined && vault.kdf.salt !== salt) return false;
      for (const key of ['vault', 'meta', 'db', LEGACY_DB]) s.delete(key);
      // Nothing stored means the defaults already.
      if (settings !== undefined) s.put(settingsAfterWipe(settings), 'settings');
      return true;
    }),
};
