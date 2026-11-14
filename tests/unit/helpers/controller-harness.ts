// A harness for WalletController unit tests: storage in memory, a stub engine, and the few
// browser globals the controller touches (window.location, beforeunload listeners, Web Locks).
//
// The module mocks must be declared in the test file itself, because vi.mock is hoisted per
// file. Every controller test starts with these two lines (the factories come from here):
//
//   vi.mock('../../src/lib/storage', async () => (await import('./helpers/controller-harness')).storageModule());
//   vi.mock('../../src/engine', async (importOriginal) =>
//     (await import('./helpers/controller-harness')).engineModule(await importOriginal()));
//
// The real error classes of src/engine stay (the controller checks them with instanceof);
// only loadEngine is replaced, by one that hands out the engine `setupController` made.

import { vi, type Mock } from 'vitest';

import type { Addresses, NetworkStatus, Summary, ZcashEngine } from '../../../src/engine/types';
import { syntheticUfvk } from './ufvk';
import { defaultSettings, mergeSettings, sanitizeSettings, settingsAfterWipe, type Settings } from '../../../src/lib/settings';
import type { RepairBackup, SealedSlot, WalletMeta, storage as realStorage } from '../../../src/lib/storage';
import { createVault, encryptDb, type EncryptedBlob, type DbKey, type Secret, type VaultRecord, type VaultVersion } from '../../../src/lib/vault';

/** A low PBKDF2 iteration count keeps unlocking fast; production uses KDF_ITERATIONS. */
export const FAST = 1_000;
export const PASSWORD = 'correct horse battery';
export const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';

// A throwaway mainnet account of the vendored engine (the fixtures of address.test.ts):
// get_current_address, which keeps the transparent receiver, and a get_next_shielded_address answer.
export const ENGINE_FULL_UA =
  'u1f7a0d9844ulfk5lhw7c8yym68fcvwy7w4ztswv789xcn7e3strlfvdynq2ra80p75c83df79kcm2e23f4rg5wgxudd35npz5nllt59zmcfwcu5l33a0pz7w2l080xegff06flwzx3ypeeum3fmddlpr0mla7jkwspawdfcapxhtqqnpfzsarar54gup37ysyz55pjf0vzru22qtxxq3';
export const ENGINE_FRESH_UA =
  'u1uhaun9qtnjcucezz6eyk700hyp8xqfg9h22elczhtney9nry9yyl7hqxnaavn7h6qj49pfeaj9j3lwvwlas34xrqyltusxz7g2qsld308tx2s4cp4xgtwaezt2dyeql53x3atyskds0jy3qn69wncug00xgqf4r97gdqdketaqmh8dkg';

/** The stub engine's chain tip: near CHAIN_ANCHOR (lib/birthday.ts), as a server would report it in late 2026. */
export const STUB_TIP = 3_533_800;

// --- storage ------------------------------------------------------------------------

/** What the stored keys hold, by key ('vault', 'meta', 'db', 'db-legacy', 'db-repair-backup', 'settings'). */
export const memory = new Map<string, unknown>();
/** Every write the mocked storage made, by method name, in order. */
export const writes: string[] = [];
/** Set to make the next call of that write throw before it changes anything, as a transaction that aborts does. */
export const failNext = { saveRepair: false };

// storage.ts's SEALED_SLOTS: a value import would resolve to this mock itself.
const SEALED_SLOTS: readonly SealedSlot[] = ['db', 'db-legacy', 'db-repair-backup'];

const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v));
const read = <T>(key: string): T | undefined => clone(memory.get(key) as T | undefined);

/**
 * The storage object of src/lib/storage.ts over `memory`, with the same checks: every write
 * that the real one makes in a transaction after reading the stored vault checks the same salt.
 */
export const memoryStorage = {
  getVault: async () => read<VaultRecord>('vault'),
  getMeta: async () => read<WalletMeta>('meta'),
  getDb: async () => read<EncryptedBlob>('db'),
  setDb: async (blob: EncryptedBlob, salt: string) => {
    if (read<VaultRecord>('vault')?.kdf.salt !== salt) return false;
    writes.push('setDb');
    memory.set('db', clone(blob));
    return true;
  },
  saveWallet: async (vault: VaultRecord, meta: WalletMeta, db: EncryptedBlob) => {
    if (memory.has('vault') && memory.has('meta')) throw new Error('a wallet is already stored in this browser');
    writes.push('saveWallet');
    memory.set('vault', clone(vault));
    memory.set('meta', clone(meta));
    memory.set('db', clone(db));
    memory.delete('db-legacy');
    memory.delete('db-repair-backup');
  },
  upgradeVault: async (next: VaultRecord) => {
    if (read<VaultRecord>('vault')?.kdf.salt !== next.kdf.salt) return false;
    writes.push('upgradeVault');
    memory.set('vault', clone(next));
    return true;
  },
  replaceDb: async (db: EncryptedBlob, meta: WalletMeta, legacy: EncryptedBlob | null, salt: string) => {
    if (read<VaultRecord>('vault')?.kdf.salt !== salt) throw new Error('the wallet was removed or replaced in another tab');
    writes.push('replaceDb');
    memory.set('db', clone(db));
    memory.set('meta', clone(meta));
    if (legacy) memory.set('db-legacy', clone(legacy));
  },
  upgradeVaultAndDb: async (
    next: VaultRecord,
    blobs: Partial<Record<SealedSlot, EncryptedBlob>>,
    salt: string,
    expectedIvs: Partial<Record<SealedSlot, string>>,
  ) => {
    if (read<VaultRecord>('vault')?.kdf.salt !== salt || next.kdf.salt !== salt) return false;
    const slots = Object.keys(blobs) as SealedSlot[];
    if (slots.some((slot) => expectedIvs[slot] === undefined || read<EncryptedBlob>(slot)?.iv !== expectedIvs[slot])) return false;
    writes.push('upgradeVaultAndDb');
    memory.set('vault', clone(next));
    for (const slot of slots) memory.set(slot, clone(blobs[slot]));
    return true;
  },
  saveRepair: async (db: EncryptedBlob, before: EncryptedBlob, salt: string, accountId: number) => {
    if (read<VaultRecord>('vault')?.kdf.salt !== salt) return false;
    if (failNext.saveRepair) {
      failNext.saveRepair = false;
      throw new Error('the browser refused the write (quota)');
    }
    writes.push('saveRepair');
    memory.set('db', clone(db));
    if (read<Partial<RepairBackup>>('db-repair-backup')?.salt !== salt) {
      memory.set('db-repair-backup', { salt, iv: before.iv, ct: before.ct });
    }
    const meta = read<WalletMeta>('meta');
    if (meta !== undefined && meta.accountId !== accountId) memory.set('meta', { ...meta, accountId });
    return true;
  },
  getRepairBackup: async () => read<Partial<RepairBackup>>('db-repair-backup'),
  dropRepairBackup: async (salt: string) => {
    if (read<Partial<RepairBackup>>('db-repair-backup')?.salt !== salt) return;
    writes.push('dropRepairBackup');
    memory.delete('db-repair-backup');
  },
  pruneRepairBackup: async () => {
    const kept = read<Partial<RepairBackup>>('db-repair-backup');
    if (kept === undefined) return false;
    if (kept.salt === read<VaultRecord>('vault')?.kdf.salt) return true;
    writes.push('pruneRepairBackup');
    memory.delete('db-repair-backup');
    return false;
  },
  getSealedBlobs: async () =>
    Object.fromEntries(SEALED_SLOTS.filter((slot) => memory.has(slot)).map((slot) => [slot, read<unknown>(slot)])),
  getLegacyDb: async () => read<EncryptedBlob>('db-legacy'),
  hasLegacyDb: async () => memory.has('db-legacy'),
  dropLegacyDb: async () => {
    writes.push('dropLegacyDb');
    memory.delete('db-legacy');
  },
  loadSettings: async () => sanitizeSettings(read<unknown>('settings')),
  getSettings: async () => sanitizeSettings(read<unknown>('settings')).settings,
  updateSettings: async (patch: Partial<Settings>) => {
    writes.push('updateSettings');
    const merged = mergeSettings(read<unknown>('settings'), patch);
    memory.set('settings', clone(merged));
    return sanitizeSettings(merged).settings;
  },
  wipeWallet: async (salt: string | null) => {
    const vault = read<VaultRecord>('vault');
    if (vault !== undefined && vault.kdf.salt !== salt) return false;
    writes.push('wipeWallet');
    for (const key of ['vault', 'meta', 'db', 'db-legacy', 'db-repair-backup']) memory.delete(key);
    if (memory.has('settings')) memory.set('settings', settingsAfterWipe(read<unknown>('settings')));
    return true;
  },
} satisfies typeof realStorage;

/** The factory for vi.mock('../../src/lib/storage'). */
export function storageModule() {
  return { storage: memoryStorage };
}

/** Settings as the controller is constructed with them: the real defaults (settings.ts opens no storage). */
export function testSettings(): Settings {
  return defaultSettings();
}

// --- engine -----------------------------------------------------------------------------

/** A ZcashEngine whose every method is a vi.fn with an answer an honest, synced wallet gives. */
export type StubEngine = {
  // NonNullable: the engine's optional methods (repair, accountViewingKeys, ...) are mocks too once a test sets them.
  [K in keyof ZcashEngine]-?: NonNullable<ZcashEngine[K]> extends (...a: infer A) => infer R ? Mock<(...a: A) => R> : ZcashEngine[K];
};

export const DB_BYTES = new Uint8Array([1, 2, 3, 4]);

export function stubEngine(overrides: Partial<Record<keyof ZcashEngine, unknown>> = {}): StubEngine {
  const summary: Summary = {
    tipHeight: STUB_TIP,
    scannedHeight: STUB_TIP,
    balances: { orchard: 0n, sapling: 0n, ironwood: 0n, transparent: 0n, pending: 0n },
  };
  const status: NetworkStatus = { branchId: '37a5165b', height: STUB_TIP, supported: true };
  const addresses: Addresses = { unified: ENGINE_FULL_UA, transparent: null };
  const engine = {
    init: vi.fn(async () => {}),
    latestHeight: vi.fn(async () => STUB_TIP),
    networkStatus: vi.fn(async () => status),
    localNetworkStatus: vi.fn(() => null),
    ironwood: true,
    isValidViewingKey: vi.fn(async () => true),
    // A decodable viewing key per phrase (lib/viewingKey.ts compares them), like the engine's.
    viewingKey: vi.fn(async (phrase: string) => syntheticUfvk(phrase)),
    open: vi.fn(async () => 0),
    addSeedAccount: vi.fn(async () => 0),
    addViewAccount: vi.fn(async () => 0),
    exportDb: vi.fn(async () => DB_BYTES.slice()),
    sync: vi.fn(async () => {}),
    setHistoryEnhancement: vi.fn(),
    onStopped: vi.fn(),
    syncProgress: vi.fn(async () => null),
    summary: vi.fn(async () => summary),
    addresses: vi.fn(async () => addresses),
    nextShieldedAddress: vi.fn(async () => ENGINE_FRESH_UA),
    history: vi.fn(async () => []),
    send: vi.fn(async () => {}),
    shield: vi.fn(async () => {}),
    rebroadcast: vi.fn(async () => {}),
  };
  return Object.assign(engine, overrides) as unknown as StubEngine;
}

let currentEngine: StubEngine | null = null;

/** The factory for vi.mock('../../src/engine'): the real module, with loadEngine handing out the stub. */
export function engineModule(actual: object) {
  return {
    ...actual,
    loadEngine: vi.fn(async () => {
      if (!currentEngine) throw new Error('setupController() has not made an engine');
      return currentEngine;
    }),
  };
}

// --- browser globals ----------------------------------------------------------------------

/** A LockManager holding one lock at a time, like Web Locks across the pages of one origin. */
export class FakeLocks {
  held = false;
  private waiters: (() => void)[] = [];

  request(_name: string, options: { signal?: AbortSignal }, callback: () => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      const take = () => {
        this.held = true;
        callback().then(() => {
          this.held = false;
          this.waiters.shift()?.();
          resolve();
        }, reject);
      };
      if (!this.held) return take();
      this.waiters.push(take);
      options.signal?.addEventListener('abort', () => {
        this.waiters = this.waiters.filter((w) => w !== take);
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  }
}

export interface BrowserStubs {
  reload: Mock<() => void>;
  listeners: Map<string, Set<unknown>>;
  locks: FakeLocks;
}

/** Stubs window, navigator and crossOriginIsolated; undone by vi.unstubAllGlobals(). */
export function stubBrowser(): BrowserStubs {
  const reload = vi.fn<() => void>();
  const listeners = new Map<string, Set<unknown>>();
  const locks = new FakeLocks();
  vi.stubGlobal('window', {
    location: { reload },
    addEventListener: (type: string, fn: unknown) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: unknown) => void listeners.get(type)?.delete(fn),
  });
  vi.stubGlobal('navigator', { locks });
  vi.stubGlobal('crossOriginIsolated', true);
  return { reload, listeners, locks };
}

// --- wallets ---------------------------------------------------------------------------------

/**
 * Stores a wallet as Celari would have: a vault of `version` (sealed with FAST iterations),
 * its meta, and a database blob holding `db` sealed under the vault's database key.
 */
export async function storeWallet({
  password = PASSWORD,
  secret = { kind: 'seed', phrase: PHRASE } as Secret,
  version = 2 as VaultVersion,
  meta = { kind: 'seed', birthday: STUB_TIP - 10, createdAt: 1_800_000_000_000, accountId: 0 } as WalletMeta,
  db = DB_BYTES as Uint8Array | null,
} = {}): Promise<{ record: VaultRecord; key: DbKey }> {
  const { record, key } = await createVault(password, secret, FAST, version);
  memory.set('vault', record);
  memory.set('meta', meta);
  if (db) memory.set('db', await encryptDb(key, db));
  return { record, key };
}

export interface Harness extends BrowserStubs {
  // The controller module is imported by the test file, after its vi.mock lines.
  engine: StubEngine;
}

/**
 * Resets the stored data and the browser stubs and makes the engine the next boot() loads.
 * Call it in beforeEach; then `new WalletController(testSettings())` and `await c.boot()`.
 */
export function setupController(overrides: Parameters<typeof stubEngine>[0] = {}): Harness {
  memory.clear();
  writes.length = 0;
  failNext.saveRepair = false;
  const browser = stubBrowser();
  currentEngine = stubEngine(overrides);
  return { ...browser, engine: currentEngine };
}

/**
 * Stops a controller's sync loop and timers, so a test leaves nothing running. The controller
 * keeps them private; tests reach in on purpose.
 */
export function stopController(controller: object): void {
  const c = controller as { stopped: boolean; syncTimer: ReturnType<typeof setTimeout> | null };
  c.stopped = true;
  if (c.syncTimer) clearTimeout(c.syncTimer);
}

/**
 * Waits for a controller's saves under way (a fresh address is saved after unlock, without
 * being awaited), so none lands in the next test's storage and browser stubs. Call it in
 * afterEach, after stopController.
 */
export async function settleController(controller: object): Promise<void> {
  // The save of a fresh address starts once the engine's answer is in: a few ticks after unlock.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await (controller as { persisting: Promise<unknown> }).persisting;
}
