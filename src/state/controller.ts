// Owns the wallet lifecycle: boot, create/restore, unlock, the background
// sync loop and spending. React reads it through useWallet() (./wallet.tsx).
//
// Secrets policy: the seed phrase is only decrypted for the moment it is
// needed (adding the account, signing, revealing it) and is never kept in
// state. While unlocked, only the database key stays in memory so the
// wallet database can be re-encrypted after each sync. A vault of version 2
// seals the secret under a different key, so that one cannot open it; a
// version 1 vault can (lib/vault.ts, review round 7, VAULT-1), and so can be
// forged with it. Unlock therefore checks the database against the secret and
// stores a vault upgrade only after that, and later password checks must open
// the secret unlock opened (audit 2026-11-14, M1). Locking reloads the page,
// which drops the key and the wasm memory together; during a catch-up pass
// the lock screen shows first and the reload waits until the pass is saved
// (see lock()).
//
// One page at a time opens the wallet (lib/tabLock.ts): every page saves its own
// copy of the database over the stored one.

// The clock's ceiling for the chain tip: a rule of mainnet's block times, not of one engine (pure, no wasm).
import { tipCeiling } from '../engine/webzjs-upgrades';
import {
  AddressMismatchError,
  EngineStoppedError,
  NewerDatabaseFormatError,
  OldDatabaseFormatError,
  SpendRefusedError,
  loadEngine,
  type Addresses,
  type HistoryItem,
  type SendStage,
  type Summary,
  type SyncProgress,
  type ZcashEngine,
  ServerDataRefusedError,
} from '../engine';
import { isShieldedOnlyUnified, shieldedFallback } from '../lib/address';
import { chainCeiling, newWalletBirthdayAt, shownBirthday } from '../lib/birthday';
import { earlierPayments, earlierPaymentsFingerprint } from '../lib/earlierPayments';
import { canSpend, nextCheck, type NetworkCheck } from '../lib/network';
import { isStuck, isWalletBusy, nextStuckStreak, repairableOffer, type RepairOffer, type StuckStreak } from '../lib/repair';
import { serverAfterReload } from '../lib/serverUrl';
import { DEFAULT_SERVER, sanitizeSettings } from '../lib/settings';
import { storage, type SealedSlot, type Settings, type WalletMeta } from '../lib/storage';
import { resendable } from '../lib/resend';
import { holdTabLock, type ReleaseTabLock } from '../lib/tabLock';
import { CATCH_UP_BLOCKS, STALL_MS, catchUpFor, type QueueReading, type SyncInfo } from '../lib/syncView';
import {
  KDF_ITERATIONS,
  VAULT_WRITE_VERSION,
  createVault,
  decryptDb,
  encryptDb,
  sealedBirthday,
  unlockVault,
  type DbKey,
  type DbUpgrade,
  type EncryptedBlob,
  type Secret,
  type VaultRecord,
  type VaultVersion,
} from '../lib/vault';
import { sameViewingKey, viewingKeysMatch } from '../lib/viewingKey';

export type Phase = 'booting' | 'bootError' | 'welcome' | 'locked' | 'ready';

export interface WalletState {
  phase: Phase;
  bootError: string | null;
  settings: Settings;
  /**
   * Settings kept although they are not valid (sanitizeSettings): only a server address no
   * current build saves, which the lock screen points out (audit 2026-11-14, L4.1, L4.2).
   */
  settingsInvalid: (keyof Settings)[];
  /**
   * The server this page's engine was started on (boot), null before: a page uses one server
   * until it reloads. `settings.serverUrl` is what is stored, and another tab may have stored
   * another since; then that one only takes effect with a reload (lib/serverUrl.ts
   * serverAfterReload), and the page says so instead of showing it as the server in use
   * (audit 2026-11-14, L5).
   */
  engineServer: string | null;
  meta: WalletMeta | null;
  accountId: number | null;
  summary: Summary | null;
  addresses: Addresses | null;
  history: HistoryItem[];
  sync: SyncInfo;
  /** Whether the network still accepts what the engine builds; read at boot and on every pass. */
  network: NetworkCheck;
  /** Whether the engine sees the NU6.3 Ironwood pool (ZcashEngine.ironwood); false until it has loaded. */
  ironwood: boolean;
  /** True while a send or shield runs; the UI keeps the user on its progress meanwhile. */
  spending: boolean;
  /** The lock screen shows while a catch-up pass finishes and is saved (see lock()). */
  softLocked: boolean;
  /**
   * The database an older engine wrote was rebuilt from the secret and the wallet is being
   * rescanned from its birthday; the old database is kept until a pass reaches the tip (see unlock()).
   */
  upgradeRescan: boolean;
  /**
   * The last send or shield may be out, but saving the wallet after it failed (review round 8,
   * F-03): after a reload History would not show it until it is mined. Cleared by the next save.
   */
  unsavedSpend: boolean;
  /**
   * Reload was asked for while a payment runs: the page reloads once it ends and is saved, within
   * SPEND_LOCK_MAX_MS (restartEngine, audit 2026-11-14, L9).
   */
  reloadPending: boolean;
  /**
   * The engine cannot compute the wallet's summary from its database (audit 2026-11-14, M3: a
   * balance that overflows, from impossible amounts a server sent): balances are not shown, and
   * nothing is saved over the stored database until a summary works again (persist).
   */
  dataProblem: DataProblem | null;
  /**
   * The unlock that opened this session found a version 1 vault and stored it as version 2: a
   * notice is shown once (audit 2026-11-14, M1.3). Not stored: the next unlock finds version 2.
   */
  vaultUpgradedFromV1: boolean;
  /**
   * A repair rescan would cure what is wrong with the wallet's data, or may (audit 2026-11-14,
   * REPAIR; lib/repair.ts): shown as an offer, with repairWallet() behind its confirmation.
   * Never acted on by the controller itself. Null with an engine that cannot repair.
   */
  repairOffer: RepairOffer | null;
  /**
   * The last pass failed because the engine refused what the server sent, storing nothing
   * (ServerDataRefusedError; audit 2026-11-14, review of M3/M8): the remedy is another server,
   * never a repair, so no repair offer is made for it. Cleared by the next pass that ends well.
   */
  serverRefused: boolean;
  /** repairWallet() is running: no pass and no payment starts meanwhile. */
  repairing: boolean;
  /**
   * The wallet was repaired and is being scanned again from `rescanFrom` (null after a reload:
   * the wallet's birthday); the database from before is kept until a saved pass reaches the tip.
   * Balances rebuild meanwhile, and nothing can be spent (RepairRescanError).
   */
  repairRescan: RepairRescan | null;
}

/** WalletState.repairRescan. */
export interface RepairRescan {
  rescanFrom: number | null;
}

export interface ControllerOptions {
  /** The vault version to write; default VAULT_WRITE_VERSION. Tests set 3 to run the dormant upgrade. */
  vaultWriteVersion?: VaultVersion;
}

/** storage.SEALED_SLOTS, in the order upgradeDatabaseKey reads them ('db' first). */
const SEALED_SLOT_NAMES: readonly SealedSlot[] = ['db', 'db-legacy', 'db-repair-backup'];

/** Why the wallet's data cannot be used as it is (WalletState.dataProblem). */
export interface DataProblem {
  reason: 'summary';
  message: string;
}

const SYNC_INTERVAL_MS = 30_000;
const SYNC_RETRY_MS = 10_000;
const PROGRESS_POLL_MS = 2_000;
/** How often the engine's pass counters are read while a catch-up pass runs. */
const PASS_PROGRESS_POLL_MS = 1_000;
const HISTORY_LIMIT = 100;
/**
 * How long Receive waits for a fresh address before it shows the last one it showed.
 * WebZjs hands one out only between sync passes, and a catch-up pass lasts minutes.
 */
const RECEIVE_WAIT_MS = 1_500;
/**
 * A soft lock reloads after this long at the latest, even while its pass has not ended: a
 * download the server holds open never ends on its own, and the lock screen must not keep the
 * key in memory for ever (review round 7, VAULT-3). At most the unsaved part of one pass is lost.
 */
const SOFT_LOCK_MAX_MS = 15 * 60_000;
/**
 * A lock asked for during a spend waits for the spend at most this long (review round 7,
 * SPEND-4): a spend held up by a pass or a request that never ends must not keep the wallet
 * unlocked for ever. Before 'broadcasting' nothing has left the wallet, so the reload loses
 * nothing; during it the stored transaction is saved first (see spendLockExpired).
 */
const SPEND_LOCK_MAX_MS = 5 * 60_000;
/** How long spendLockExpired waits for the save of a transaction that is being broadcast. */
const SPEND_LOCK_SAVE_MS = 30_000;
/** How long the sync loop waits for the network tip before and after a pass. */
const TIP_TIMEOUT_MS = 60_000;
/** How often a send the wallet stored but the chain has not mined yet is sent again (rebroadcastPending). */
const REBROADCAST_MS = 5 * 60_000;
/** How long one resend may take before the loop stops waiting for it (the engine's requests have no timeout). */
const REBROADCAST_TIMEOUT_MS = 60_000;
/**
 * How long repairWallet() keeps asking an engine that says its database is in use, and how often.
 * The pass has ended by then and no payment runs; what is left holds it for a moment only (a
 * fresh address being recorded, a summary being read, a resend).
 */
const REPAIR_BUSY_WAIT_MS = 15_000;
const REPAIR_BUSY_RETRY_MS = 250;
/**
 * How long repairWallet() waits for the running pass to end before it gives up, with nothing
 * changed. A pass at the tip takes seconds, and a catch-up pass ends at its time budget (300 s,
 * docs/engine-port.md Decision 8), so most are over within this; one a server holds open never
 * ends, and the confirmation must not show "repairing" behind it for ever with payments refused.
 */
const REPAIR_PASS_WAIT_MS = 2 * 60_000;

/** The shielded address one opening of the Receive screen shows. */
export interface ReceiveAddress {
  address: string;
  /** Never shown before; false for the last one shown (or the full address), which still works. */
  fresh: boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The scan queue in a reading of the engine's pass counters, with that reading's `visited`. */
const queueOf = (p: SyncProgress | null): QueueReading | null => (p?.queue ? { ...p.queue, visited: p.visited } : null);

export class NotASeedWalletError extends Error {
  constructor() {
    super('this wallet has no spending key');
    this.name = 'NotASeedWalletError';
  }
}

/**
 * Unlocking found a stored wallet database it could not read for another reason than an
 * older engine's format (corrupted data, a wasm trap, running out of memory). Nothing
 * stored was changed.
 */
export class WalletDataError extends Error {
  constructor(cause: unknown) {
    super(`the wallet database could not be read: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'WalletDataError';
  }
}

/**
 * Another Celari page (tab or window) has a wallet open, so this one does not open or write
 * anything (lib/tabLock.ts). Nothing was changed.
 */
export class OtherTabError extends Error {
  constructor() {
    super('Celari has the wallet open in another tab or window');
    this.name = 'OtherTabError';
  }
}

/**
 * "Remove wallet" refused: the wallet stored now is not the one the confirmation was given for
 * (another tab removed it and stored another since this page showed it). Nothing was removed.
 */
export class WalletChangedError extends Error {
  constructor() {
    super('the wallet stored in this browser changed in another tab; nothing was removed');
    this.name = 'WalletChangedError';
  }
}

/**
 * A spend stopped before its broadcast: the wallet was locked or removed meanwhile (the database
 * key is gone), so nothing left the wallet (audit 2026-11-14, L9).
 */
export class WalletLockedError extends Error {
  constructor() {
    super('the wallet was locked or removed during the payment; nothing was sent');
    this.name = 'WalletLockedError';
  }
}

/**
 * The wallet data opened with the password does not belong together (audit 2026-11-14, M1.2):
 * the stored database holds another wallet's account than the secret the vault opened, or the
 * vault holds another secret than the one this session opened. Something replaced it. Nothing
 * was opened, shown or changed.
 */
export class WalletMismatchError extends Error {
  constructor() {
    super('the stored wallet data does not belong to the wallet the password opened; nothing was opened or changed');
    this.name = 'WalletMismatchError';
  }
}

/**
 * A password check after unlock opened a secret whose viewing key could not be derived, so it
 * could not be compared with the one this session opened (isBoundSecret). Neither a wrong
 * password nor a replaced wallet: nothing was handed out, signed, unlocked or changed, and
 * trying again (or reloading) may do.
 */
export class SecretCheckError extends Error {
  constructor() {
    super('the wallet could not be checked against the one this session opened; nothing was shown or changed. Try again, or reload the page');
    this.name = 'SecretCheckError';
  }
}

/**
 * Unlocking would rebuild the wallet database from the secret of a version 1 vault: the database
 * is missing ('missing') or in an older engine's format ('oldFormat'). Asked first (audit
 * 2026-11-14, M1.3): unlock(password, { rebuild: true }) goes on, rescanning from `birthday`.
 * Nothing was written.
 */
export class RebuildConsentError extends Error {
  readonly reason: 'missing' | 'oldFormat';
  readonly birthday: number;
  constructor(reason: 'missing' | 'oldFormat', birthday: number) {
    super(`the wallet database must be rebuilt from the secret (${reason}); asking first`);
    this.name = 'RebuildConsentError';
    this.reason = reason;
    this.birthday = birthday;
  }
}

/**
 * Unlocking found a stored database the engine refuses to open for a reason a rescan cures
 * (RepairableWalletError: `reason` 'conflict' or 'range'). Asked first (audit 2026-11-14,
 * REPAIR): unlock(password, { repair: true }) rebuilds the database from the secret and rescans
 * from `birthday`, keeping the stored database as the repair copy. Nothing was written.
 */
export class RepairConsentError extends Error {
  readonly reason: 'conflict' | 'range';
  readonly birthday: number;
  constructor(reason: 'conflict' | 'range', birthday: number, options?: { cause?: unknown }) {
    super(`the wallet database needs a repair rescan (${reason}); asking first`, options);
    this.name = 'RepairConsentError';
    this.reason = reason;
    this.birthday = birthday;
  }
}

/**
 * createWallet() did not start: another wallet is being created on this page, or one is open
 * or stored already. Nothing was opened, stored or changed.
 */
export class CreationRefusedError extends Error {
  constructor(why: string) {
    super(`the wallet was not created: ${why}; nothing was changed`);
    this.name = 'CreationRefusedError';
  }
}

/** repairWallet() did not start: the wallet is not in a state to be repaired. Nothing was changed. */
export class RepairRefusedError extends Error {
  constructor(why: string) {
    super(`the wallet was not repaired: ${why}; nothing was changed`);
    this.name = 'RepairRefusedError';
  }
}

/**
 * A spend refused before anything was built: the wallet is being repaired, or rescanned after a
 * repair, and its balance is not complete until that has reached the tip (WalletState.repairRescan).
 */
export class RepairRescanError extends Error {
  constructor() {
    super('spending is disabled until the rescan after the repair has finished');
    this.name = 'RepairRescanError';
  }
}

/** A spend refused before anything left the wallet: the network check did not say yes (see canSpend). */
export class NetworkNotSupportedError extends Error {
  constructor() {
    super('spending is disabled: the engine does not support the network, or that could not be checked');
    this.name = 'NetworkNotSupportedError';
  }
}

/**
 * A new wallet's birthday was not picked: the server did not answer the network check, so the tip
 * it reports is not taken (audit 2026-11-14, L6). Nothing was stored; trying again asks again.
 */
export class ServerNotAnsweringError extends Error {
  constructor() {
    super('the server did not answer the network check; try again');
    this.name = 'ServerNotAnsweringError';
  }
}

/**
 * Asks the browser to keep this site's storage (the vault and the wallet database) out of
 * eviction under storage pressure (review round 7, VAULT-6). Best effort: browsers decide by
 * their own rules (Safari mostly grants it to Home Screen apps, Firefox asks the user), and
 * nothing waits for it or fails with it. The create and restore screens say the browser can
 * still delete the data, and that the recovery phrase is then the only backup.
 */
async function requestPersistence(): Promise<void> {
  try {
    const s = (navigator as Partial<Navigator>).storage;
    if (s?.persisted && !(await s.persisted())) await s.persist?.();
  } catch {
    // Not offered, or refused: nothing changes.
  }
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Asks before the tab is closed or reloaded while a spend is running. */
function confirmLeave(e: BeforeUnloadEvent) {
  e.preventDefault();
  // Older Chromium shows the prompt only when returnValue is set.
  e.returnValue = true;
}

export class WalletController {
  private engine: ZcashEngine | null = null;
  private key: DbKey | null = null;
  /**
   * The viewing key of the secret unlock opened (or createWallet stored): later password checks
   * (revealSecret, unlockSoft) must open the same one (audit 2026-11-14, M1.2, part b). Memory only.
   */
  private boundKey: string | null = null;
  /** The vault version written (VAULT_WRITE_VERSION; injectable so tests can run the dormant version 3 path). */
  private readonly writeVersion: VaultVersion;
  /**
   * The salt of the vault `key` belongs to. A save is written only while the stored vault
   * still has it: another page may have removed the wallet, or replaced it (storage.setDb).
   */
  private vaultSalt: string | null = null;
  /**
   * The salt of the vault stored when the page booted: the wallet its lock screen is for, before
   * any is open. "Remove wallet" removes only that one (wipe(), review round 8, F-01).
   */
  private bootSalt: string | null = null;
  /** Held from opening a wallet until the page unloads (lib/tabLock.ts). */
  private tabLock: ReleaseTabLock | null = null;
  private listeners = new Set<() => void>();
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private lockAfterSpend = false;
  /** The stage of the running spend; null before its first stage and when none runs. */
  private spendStage: SendStage | null = null;
  /** Bounds a lock deferred for a spend (SPEND_LOCK_MAX_MS). */
  private spendLockTimer: ReturnType<typeof setTimeout> | null = null;
  /** Soft-locked: the page reloads once the running pass is saved (see lock()). */
  private lockAfterPass = false;
  /** Bounds a soft lock (SOFT_LOCK_MAX_MS). */
  private softLockTimer: ReturnType<typeof setTimeout> | null = null;
  /** A password is being checked during a soft lock; the reload waits for it. */
  private unlocking = false;
  /** createWallet() is under way: a second one is refused until it has ended. */
  private creating = false;
  private syncing = false;
  /** Settles when the running pass has ended (syncLoop); settled while none runs. */
  private passEnded: Promise<void> = Promise.resolve();
  /** repairWallet() is under way: the sync loop starts no pass, and no spend starts. */
  private repairBusy = false;
  /** What the last failed pass said the wallet's data needs (a RepairableWalletError); a good pass clears it. */
  private syncProblem: RepairOffer | null = null;
  /** What the last failed summary stands for as an offer; a summary that works clears it. */
  private summaryProblem: RepairOffer | null = null;
  /** The failed passes in a row that may add up to a stuck sync (lib/repair.ts); a good pass clears it. */
  private stuck: StuckStreak | null = null;
  /** The engine stopped (EngineStoppedError): nothing runs until the page is reloaded. */
  private stopped = false;
  private summaryInFlight = false;
  private networkCheck: Promise<void> | null = null;
  /** The last persist(); each waits for the one before, so an older export never lands last. */
  private persisting: Promise<unknown> = Promise.resolve();
  /** A fresh shielded address asked for ahead of the next opening of Receive, not shown to anyone yet. */
  private nextAddress: Promise<string> | null = null;
  /** The last shielded address Receive showed. */
  private shownAddress: string | null = null;
  /** One answer per opening of Receive (React may run its effect twice for the same one). */
  private receiveVisits = new WeakMap<object, Promise<ReceiveAddress>>();
  /** When each unmined send was last sent to the network, by txid (rebroadcastPending). */
  private sentAt = new Map<string, number>();
  private state: WalletState;

  constructor(settings: Settings, { vaultWriteVersion = VAULT_WRITE_VERSION }: ControllerOptions = {}) {
    this.writeVersion = vaultWriteVersion;
    this.state = {
      phase: 'booting',
      bootError: null,
      settings,
      settingsInvalid: sanitizeSettings(settings).invalid,
      engineServer: null,
      meta: null,
      accountId: null,
      summary: null,
      addresses: null,
      history: [],
      sync: { status: 'starting', error: null, catchUp: null, networkTip: null, progress: null, queue: null },
      network: { status: null, error: null },
      ironwood: false,
      spending: false,
      softLocked: false,
      upgradeRescan: false,
      unsavedSpend: false,
      reloadPending: false,
      dataProblem: null,
      vaultUpgradedFromV1: false,
      repairOffer: null,
      serverRefused: false,
      repairing: false,
      repairRescan: null,
    };
  }

  // --- store plumbing -------------------------------------------------------

  getState = (): WalletState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<WalletState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l());
  }

  private get eng(): ZcashEngine {
    if (!this.engine) throw new Error('engine not ready');
    return this.engine;
  }

  // --- boot -----------------------------------------------------------------

  async boot(): Promise<void> {
    this.set({ phase: 'booting', bootError: null });
    try {
      if (!globalThis.crossOriginIsolated) throw new Error('isolation');
      const engine = await loadEngine();
      // The settings shown may change while the engine starts (reloadSettings); the server it got is this one.
      const server = this.state.settings.serverUrl;
      await engine.init(server);
      this.set({ engineServer: server });
      // A setting of this browser, not of the wallet database: applied to every wallet the engine opens.
      engine.setHistoryEnhancement?.(this.state.settings.historyEnhancement);
      this.engine = engine;
      engine.onStopped?.((e) => this.engineStopped(e));
      // What the engine knows without a server stands until a server says more.
      const local = engine.localNetworkStatus?.() ?? null;
      this.set({ ironwood: engine.ironwood, ...(local && { network: nextCheck(this.state.network, local, 0) }) });
      // Not awaited: the lock screen shows its result when it comes.
      void this.checkNetwork();
      const meta = (await storage.getMeta()) ?? null;
      const vault = await storage.getVault();
      this.bootSalt = vault?.kdf.salt ?? null;
      // A rescan after an upgrade that has not reached the tip yet: the lock screen says so.
      const upgradeRescan = !!(vault && meta) && (await storage.hasLegacyDb());
      // A repair copy is the stored vault's, or it goes (audit 2026-11-14, REPAIR): one left by a
      // wallet that a build without this key removed is nobody's. The vault's own means a rescan
      // after a repair that has not reached the tip; the lock screen says so.
      const repairing = await storage.pruneRepairBackup().catch((e) => {
        console.warn('could not check the repair copy', e);
        return false;
      });
      this.set({
        phase: vault && meta ? 'locked' : 'welcome',
        meta,
        upgradeRescan,
        repairRescan: vault && meta && repairing ? { rescanFrom: null } : null,
      });
    } catch (e) {
      this.set({ phase: 'bootError', bootError: e instanceof Error ? e.message : String(e) });
    }
  }

  latestHeight(): Promise<number> {
    return this.eng.latestHeight();
  }

  /**
   * The birthday of a wallet created now: newWalletBirthday under the server's tip, with the tip
   * capped by the clock (chainCeiling), so a server that reports a tip far ahead cannot give the
   * wallet a birthday above the blocks it will be paid in. Only once the server has answered the
   * network check just made; otherwise ServerNotAnsweringError (audit 2026-11-14, L6).
   */
  async newWalletBirthday(): Promise<number> {
    await this.checkNetwork();
    const { status, error } = this.state.network;
    if (status === null || error !== null) throw new ServerNotAnsweringError();
    const tip = await this.eng.latestHeight();
    const now = Date.now();
    const ceiling = chainCeiling(now);
    if (tip > ceiling) console.warn(`the server reports tip ${tip}, above ${ceiling} the clock allows; the birthday is capped`);
    return newWalletBirthdayAt(tip, now);
  }

  isValidViewingKey(ufvk: string): Promise<boolean> {
    return this.eng.isValidViewingKey(ufvk);
  }

  // --- create / restore / unlock ---------------------------------------------

  /**
   * Creates (or restores) a wallet and stores it. Throws OtherTabError while another page
   * has a wallet open, and storage's WalletExistsError when another page stored one since
   * this page showed onboarding; neither writes anything.
   *
   * One at a time, and only from onboarding (CreationRefusedError; audit 2026-11-14, L10, review
   * of the fix). The engine holds one database: a second call while the first waits (for the
   * password's key, or for a server) would open an empty one under it, the first would then
   * export and store the second wallet's database with its own vault, and whichever failed
   * would give back the tab lock the other's session relies on. After one has ended, a call
   * left over from another flow would empty the open wallet's engine the same way, and the next
   * save would write that over the stored database.
   */
  async createWallet(secret: Secret, birthday: number, password: string): Promise<void> {
    // Checked and set before the first await, so two calls in the same tick cannot both pass.
    if (this.creating) throw new CreationRefusedError('another wallet is being created');
    if (this.key !== null || this.state.phase !== 'welcome') {
      throw new CreationRefusedError('a wallet is already open or stored in this browser');
    }
    this.creating = true;
    try {
      await this.storeNewWallet(secret, birthday, password);
    } finally {
      this.creating = false;
    }
  }

  /** createWallet(), once it is the only one running. */
  private async storeNewWallet(secret: Secret, birthday: number, password: string): Promise<void> {
    await this.takeTabLock();
    let record: VaultRecord;
    let key: DbKey;
    let meta: WalletMeta;
    try {
      // The birthday is sealed with the secret too: meta.birthday is plaintext, and a rebuild
      // trusts the sealed one (audit 2026-11-14, L4.4). The live build reads only kind and the key.
      ({ record, key } = await createVault(password, { ...secret, birthday }, KDF_ITERATIONS, this.writeVersion));

      await this.eng.open(null);
      const accountId = await this.addAccount(secret, birthday);
      meta = {
        kind: secret.kind === 'seed' ? 'seed' : 'view',
        birthday,
        createdAt: Date.now(),
        accountId,
      };
      const db = await encryptDb(key, await this.eng.exportDb());
      await storage.saveWallet(record, meta, db);
      void requestPersistence();
    } catch (e) {
      this.releaseTabLock();
      throw e;
    }

    this.key = key;
    this.vaultSalt = record.kdf.salt;
    this.boundKey = await this.secretViewingKey(secret);
    this.set({ meta, accountId: meta.accountId ?? null, upgradeRescan: false, vaultUpgradedFromV1: false, repairRescan: null });
    await this.enterReady();
  }

  /**
   * Opens the stored database. Only two cases rebuild it from the secret: there is
   * none, or the engine says an older engine wrote it in a format it no longer reads
   * (the engine before the port). Then the old blob is kept as db-legacy, written in the
   * same transaction as the new database, and dropped once a pass that reaches the tip
   * has been saved (syncLoop). Any other error opening it, and a database from a newer
   * Celari, change nothing stored and are thrown (WalletDataError, NewerDatabaseFormatError).
   *
   * Under a version 1 vault the rebuild waits for the user's consent (RebuildConsentError, then
   * `rebuild: true`): a version 1 vault is the one a session's database key can forge, and a
   * forged one with its database deleted would otherwise be rebuilt as the attacker's wallet
   * without a word (audit 2026-11-14, M1.3). A database that does not belong to the secret is
   * refused (WalletMismatchError, M1.2). The vault is stored upgraded only after all of that.
   *
   * A database the engine refuses to open for a reason a rescan cures (RepairableWalletError) is
   * a third case, and always asked for, under any vault (RepairConsentError, then `repair: true`;
   * audit 2026-11-14, REPAIR): the engine can only repair a database it has open, so this one is
   * rebuilt from the secret too, and the stored blob is kept as the repair copy until a pass
   * reaches the tip. `repair` changes nothing for a database that opens.
   */
  async unlock(password: string, { rebuild = false, repair = false }: { rebuild?: boolean; repair?: boolean } = {}): Promise<void> {
    const record = await storage.getVault();
    const meta = await storage.getMeta();
    if (!record || !meta) throw new Error('no wallet');
    if (this.lockAfterPass) return this.unlockSoft(record, password);
    // Before the password is derived: a server chosen in another tab since this page booted is
    // the one the wallet opens on, so the page reloads onto it first (audit 2026-11-14, L5).
    // Never during a soft lock above: its pass is still running on this page's server.
    if (await this.serverChangedElsewhere()) {
      window.location.reload();
      // The page is going away; the lock screen keeps showing "Unlocking" until it has.
      return new Promise<void>(() => {});
    }

    // Throws WrongPasswordError before anything else happens. Nothing is stored yet: the vault
    // upgrade waits until the database is checked against the secret (audit 2026-11-14, M1.3).
    const opened = await unlockVault(record, password, this.writeVersion);
    // Before anything is opened or written: another page with the wallet open would save over it.
    await this.takeTabLock();
    let key: DbKey;
    let ufvk: string | null;
    try {
      ufvk = await this.secretViewingKey(opened.secret);
      await this.openDatabase(record, meta, opened.secret, opened.key, ufvk, rebuild, repair);
      key = await this.storeVaultUpgrade(record, opened);
    } catch (e) {
      this.releaseTabLock();
      throw e;
    }

    this.key = key;
    this.vaultSalt = record.kdf.salt;
    // What every later password check in this session compares with (M1.2, part b).
    this.boundKey = ufvk;
    // A version 1 vault is upgraded now: the one-time notice (M1.3). The forgeable format is the
    // signal; an honest wallet unlocked by any build since round 8 is version 2 already, so an
    // attacker who can forge only version 1 cannot avoid it.
    this.set({ vaultUpgradedFromV1: record.v === 1 });
    void requestPersistence();
    await this.enterReady();
  }

  /** The notice of an upgraded version 1 vault was read (Main). */
  dismissVaultNotice(): void {
    this.set({ vaultUpgradedFromV1: false });
  }

  /** unlock()'s part after the password: opens the stored database, or rebuilds it (see unlock()). */
  private async openDatabase(
    record: VaultRecord,
    meta: WalletMeta,
    secret: Secret,
    key: DbKey,
    ufvk: string | null,
    rebuild: boolean,
    repair: boolean,
  ): Promise<void> {
    const blob = await storage.getDb();
    let accountId: number | null = null;
    let oldFormat = false;
    /** The engine refused the stored database as one a rescan cures, and the user asked for the repair. */
    let repairing = false;
    if (blob) {
      let bytes: Uint8Array;
      try {
        bytes = await decryptDb(key, blob);
      } catch (e) {
        // The password opened the vault, so the database blob itself is damaged.
        throw new WalletDataError(e);
      }
      try {
        accountId = await this.eng.open(bytes);
      } catch (e) {
        if (e instanceof NewerDatabaseFormatError) throw e;
        const repairable = repairableOffer(e);
        if (repairable) {
          // Never without being asked (audit 2026-11-14, REPAIR). Nothing is open in the engine,
          // so its repair() cannot run: with the consent, the database is rebuilt below.
          const reason = repairable.reason === 'conflict' ? 'conflict' : 'range';
          // The block the rebuild below will start from (the same fallback, with its residual).
          if (!repair) throw new RepairConsentError(reason, sealedBirthday(secret) ?? meta.birthday, { cause: e });
          console.warn('the engine refuses the wallet database; rebuilding it as the repair asked for', e);
          repairing = true;
        } else if (!(e instanceof OldDatabaseFormatError)) {
          throw new WalletDataError(e);
        } else {
          console.warn('wallet database in an older engine format', e);
          oldFormat = true;
        }
      }
      if (!oldFormat && !repairing) {
        // Before anything of it is used: the database must hold the secret's account.
        await this.bindDatabase(ufvk);
      }
      if (!oldFormat && !repairing && accountId === null) {
        // Read, but the engine names no account (WebZjs before a pass has set the chain
        // tip, or a summary it cannot compute): the one Celari recorded with the database.
        accountId = meta.accountId ?? null;
        if (accountId === null) throw new WalletDataError(new Error('the wallet database names no account'));
        try {
          this.set({ addresses: await this.eng.addresses(accountId) });
        } catch (e) {
          // An address that is not the account's own: the database is someone else's work (M1.2).
          if (e instanceof AddressMismatchError) throw new WalletMismatchError();
          throw new WalletDataError(e);
        }
      }
    }

    let upgradeRescan = await storage.hasLegacyDb();
    // The vault's own repair copy is still there: the rescan after a repair has not reached the tip.
    let repairRescan: RepairRescan | null =
      (await storage.getRepairBackup())?.salt === record.kdf.salt ? { rescanFrom: null } : null;
    if (accountId === null) {
      // Missing, or in an older engine's format: rebuild it from the secret (bound by construction).
      // The birthday sealed with the secret when the vault has one: meta.birthday is plaintext,
      // and a raised one would skip every payment below it (audit 2026-11-14, L4.4).
      //
      // Residual, accepted: a vault created before this build seals no birthday (lib/vault.ts
      // Secret), so its rebuild still trusts meta.birthday, which anyone who can write the
      // origin's storage can raise. What the user sees of the block it starts from:
      // - a version 1 vault, and any repair, asks first and names the block (RebuildConsentError,
      //   RepairConsentError: both carry this same value);
      // - a version 2 or 3 vault rebuilds without asking. For an older engine's database the
      //   upgrade notice shows (upgradeRescan), which does not name the block; for a missing
      //   database nothing shows. No notice Celari has reads true for these two ("repaired and
      //   scanned again from block N" is the repair's), so naming the block there needs a new
      //   one, left for a later change.
      // The scan then starts where the rebuilt database says, and a repair rescans from there
      // too: payments under a raised birthday come back only by removing the wallet and
      // restoring it from the phrase with the right month.
      const birthday = sealedBirthday(secret) ?? meta.birthday;
      // The repair's own consent stands for this one: it says what is rebuilt, and from where.
      if (record.v === 1 && !rebuild && !repairing) throw new RebuildConsentError(oldFormat ? 'oldFormat' : 'missing', birthday);
      console.warn('rebuilding the wallet database from the secret');
      await this.eng.open(null);
      if (birthday !== meta.birthday) console.warn(`rebuilding from the sealed birthday ${birthday}, not ${meta.birthday}`);
      accountId = await this.addAccount(secret, birthday);
      const db = await encryptDb(key, await this.eng.exportDb());
      // The old blob becomes db-legacy, unless a copy of this wallet's old database is
      // there already (an earlier attempt of the same upgrade): that one is the original.
      // A copy this key cannot open belongs to a wallet removed by a Celari that did not
      // know about db-legacy, and gives way.
      const existing = oldFormat ? await storage.getLegacyDb() : undefined;
      const ours = existing ? await decryptDb(key, existing).then(() => true, () => false) : false;
      const legacy = oldFormat && !ours ? blob! : null;
      const next: WalletMeta = { ...meta, accountId };
      if (repairing) {
        // The stored blob, as it is, becomes the repair copy, in the same write as the new
        // database and its metadata (saveRepair keeps an earlier copy of this vault instead).
        if (!(await storage.saveRepair(db, blob!, record.kdf.salt, accountId))) {
          throw new Error('the wallet was removed or replaced in another tab');
        }
        repairRescan = { rescanFrom: birthday };
      } else {
        await storage.replaceDb(db, next, legacy, record.kdf.salt);
      }
      upgradeRescan ||= oldFormat;
      this.set({ meta: next, accountId, upgradeRescan, repairRescan });
    } else {
      this.set({ meta, accountId, upgradeRescan, repairRescan });
    }
  }

  /**
   * Refuses an opened database whose accounts are not the secret's (audit 2026-11-14, M1.2,
   * part a): one that another wallet wrote and sealed under the session key in place of this
   * one's. Only with an engine that can list its accounts' viewing keys (accountViewingKeys);
   * without one nothing is compared, as before. A key that cannot be compared is logged, not
   * refused. Throws before anything is written.
   *
   * The accounts being the secret's is not all: a database with the right accounts whose address
   * rows were replaced would show someone else's address on Receive. The engine checks every
   * address it hands out against the account's key (AddressMismatchError), so each account's
   * addresses are read here, before anything of the database is shown or used, and a mismatch
   * refuses the unlock the same way.
   */
  private async bindDatabase(ufvk: string | null): Promise<void> {
    const engine = this.eng;
    if (typeof engine.accountViewingKeys !== 'function') return;
    let accounts: { id: number; ufvk: string }[];
    try {
      accounts = await engine.accountViewingKeys();
    } catch (e) {
      if (e instanceof EngineStoppedError) throw e;
      throw new WalletDataError(e);
    }
    if (accounts.length === 0) throw new WalletDataError(new Error('the wallet database holds no account'));
    if (ufvk === null) {
      console.warn("the secret's viewing key could not be derived; the database is not checked against it");
    } else {
      for (const account of accounts) {
        // The secret's key first: an item the account has and the secret's key lacks is a mismatch.
        const match = viewingKeysMatch(ufvk, account.ufvk);
        if (match === 'mismatch') throw new WalletMismatchError();
        if (match === 'unknown') console.warn(`account ${account.id}'s viewing key could not be compared with the secret's`);
      }
    }
    for (const account of accounts) {
      try {
        await engine.addresses(account.id);
      } catch (e) {
        if (e instanceof AddressMismatchError) throw new WalletMismatchError();
        if (e instanceof EngineStoppedError) throw e;
        // Not about whose address it is: the reads that need the addresses report it.
        console.warn(`account ${account.id}'s addresses could not be read`, e);
      }
    }
  }

  /** The viewing key of `secret`, trimmed; null (logged) when it cannot be derived. */
  private async secretViewingKey(secret: Secret): Promise<string | null> {
    try {
      return (await this.viewingKeyFor(secret)).trim();
    } catch (e) {
      console.warn("could not derive the secret's viewing key", e);
      return null;
    }
  }

  /**
   * Whether `secret`, opened by a password check after unlock, is the one unlock opened (audit
   * 2026-11-14, M1.2, part b): a vault replaced since, sealed under the session's database key,
   * opens with the same password. Without a key kept at unlock nothing can be compared.
   *
   * When this secret's key cannot be derived, SecretCheckError is thrown: neither "the same" nor
   * "another". Not the same, the way unlock goes on without a key it cannot derive: a key was
   * derived for this wallet at unlock, in this session, so a secret that now gives none is either
   * an engine that has broken since or another secret, and taking it as the same would hand out
   * (revealSecret) or sign with whatever a replaced vault holds as long as the engine cannot
   * derive a key from it; a planted text shown as the recovery phrase is one the user writes
   * down. Not another either, as it read before: a failed derivation is no evidence of a swap,
   * and "replaced" made a soft lock reload and throw away its catch-up pass for a wallet that
   * may be fine. So nothing comes out and nothing is given up; the caller's own failure
   * handling applies (unlockSoft stays locked).
   */
  private async isBoundSecret(secret: Secret): Promise<boolean> {
    if (this.boundKey === null) {
      console.warn('no viewing key was kept at unlock; the secret is not compared');
      return true;
    }
    const ufvk = await this.secretViewingKey(secret);
    if (ufvk === null) throw new SecretCheckError();
    // The same items on both sides: each is the secret's own key, so none may be missing.
    return sameViewingKey(this.boundKey, ufvk) === 'match';
  }

  /**
   * Stores what unlockVault upgraded, once the database has been checked (unlock), and returns
   * the database key the session keeps. Never throws: a failed write leaves the stored vault,
   * which still opens. A version 3 upgrade moves the database blobs to the new key with it
   * (upgradeDatabaseKey).
   */
  private async storeVaultUpgrade(
    record: VaultRecord,
    { key, upgraded, dbUpgrade }: { key: DbKey; upgraded: VaultRecord | null; dbUpgrade: DbUpgrade | null },
  ): Promise<DbKey> {
    if (!upgraded) return key;
    if (dbUpgrade) return this.upgradeDatabaseKey(record, upgraded, dbUpgrade);
    await storage.upgradeVault(upgraded).catch((e) => console.warn('could not store the upgraded vault', e));
    return key;
  }

  /**
   * Version 3 (audit 2026-11-14, M1.1), dormant while VAULT_WRITE_VERSION is 2: seals the
   * database blobs again under the version 3 key and stores them with the version 3 vault in one
   * transaction, only while nothing changed meanwhile. 'db' must open under the old key, or
   * nothing happens. A 'db-legacy' or 'db-repair-backup' it cannot open is a removed wallet's
   * leftover: left as it is (reviewer D4-R10). Returns the key the stored database opens with
   * now: `to` once written, `from` otherwise (the stored version 1 or 2 vault still opens).
   */
  private async upgradeDatabaseKey(record: VaultRecord, upgraded: VaultRecord, { from, to }: DbUpgrade): Promise<DbKey> {
    try {
      const stored = await storage.getSealedBlobs();
      const blobs: Partial<Record<SealedSlot, EncryptedBlob>> = {};
      const ivs: Partial<Record<SealedSlot, string>> = {};
      for (const slot of SEALED_SLOT_NAMES) {
        const blob = stored[slot] as EncryptedBlob | undefined;
        let bytes: Uint8Array | null = null;
        if (blob && typeof blob.iv === 'string' && typeof blob.ct === 'string') {
          bytes = await decryptDb(from, blob).catch(() => null);
        }
        if (!bytes) {
          if (slot === 'db') {
            console.warn('the wallet database does not open under the old key; the vault stays as it is');
            return from;
          }
          continue;
        }
        // Spread over the stored value: the repair copy carries its salt besides iv and ct.
        blobs[slot] = { ...blob!, ...(await encryptDb(to, bytes)) };
        ivs[slot] = blob!.iv;
        bytes.fill(0);
      }
      if (await storage.upgradeVaultAndDb(upgraded, blobs, record.kdf.salt, ivs)) return to;
      console.warn('the vault and its database changed meanwhile; they stay as they are');
    } catch (e) {
      console.warn('could not store the upgraded vault and database', e);
    }
    return from;
  }

  /** Ends a soft lock (see lock()): checks the password and returns to the pass that kept running. */
  private async unlockSoft(record: VaultRecord, password: string): Promise<void> {
    // Removed or replaced in another page meanwhile: the pass here belongs to a wallet that is gone.
    if (record.kdf.salt !== this.vaultSalt) {
      this.walletGone();
      throw new Error('the wallet was removed or replaced in another tab');
    }
    this.unlocking = true;
    try {
      // Throws WrongPasswordError; the decrypted secret is dropped at once. No upgrade is stored
      // here: only unlock() stores one, after its checks (audit 2026-11-14, M1.3). A vault
      // replaced during the soft lock keeps the salt, so it is compared with the secret this
      // session opened; another one reloads to the lock screen, where unlock() checks it in full
      // (reviewer D4-R2).
      // One whose key cannot be derived is not compared (SecretCheckError): the soft lock stays.
      const { secret } = await unlockVault(record, password, this.writeVersion);
      if (!(await this.isBoundSecret(secret))) {
        this.walletGone();
        throw new WalletMismatchError();
      }
    } catch (e) {
      // The pass ended during the attempt, and its reload waited for it. So did the reload of an
      // engine that stopped meanwhile (engineStopped): its pass is gone, though it never ends.
      if (!(e instanceof WalletMismatchError) && (!this.syncing || this.stopped)) this.reloadLocked();
      throw e;
    } finally {
      this.unlocking = false;
    }
    this.lockAfterPass = false;
    if (this.softLockTimer) clearTimeout(this.softLockTimer);
    this.softLockTimer = null;
    this.set({ phase: 'ready', softLocked: false });
    // A pass that ended during the attempt did not schedule the next one.
    if (!this.syncing) this.kickSync();
  }

  /**
   * Takes the single-page lock (lib/tabLock.ts) before this page opens a wallet; throws
   * OtherTabError while another page holds it. Without Web Locks (Safari before 15.4) it
   * goes on: the stored-vault checks of setDb, replaceDb and saveWallet still keep a stale
   * page from writing over another wallet.
   */
  private async takeTabLock(): Promise<void> {
    if (this.tabLock) return;
    const locks = (navigator as Partial<Navigator>).locks;
    if (!locks) {
      console.warn('no Web Locks: another tab is not kept from opening this wallet');
      return;
    }
    const release = await holdTabLock(locks);
    if (!release) throw new OtherTabError();
    this.tabLock = release;
  }

  /** Gives the single-page lock back: an attempt to open a wallet failed after taking it. */
  private releaseTabLock(): void {
    this.tabLock?.();
    this.tabLock = null;
  }

  /**
   * The stored wallet is not the one this page has open any more: another page removed it,
   * or removed it and stored another. Nothing more is saved from here; the page reloads, to
   * the lock screen of what is stored now, or to Welcome.
   */
  private walletGone(): void {
    console.warn('the wallet was removed or replaced in another tab');
    window.removeEventListener('beforeunload', confirmLeave);
    this.reloadLocked();
  }

  private addAccount(secret: Secret, birthday: number): Promise<number> {
    return secret.kind === 'seed'
      ? this.eng.addSeedAccount(secret.phrase, birthday)
      : this.eng.addViewAccount(secret.ufvk, birthday);
  }

  private async enterReady() {
    // What is left by the engine's scan queue, read before the summary shows (final review
    // V2-1): the engine scans the newest blocks first, so after a reload in the middle of a
    // restore the fully scanned height is still the birthday - 1, and a count from it would be
    // the whole range again until the first pass reads the queue, a network round trip later.
    // The queue is lock-free and valid as soon as the wallet is open.
    const queue = queueOf(await this.readProgress());
    this.set({
      phase: 'ready',
      sync: { ...this.state.sync, status: 'starting', error: null, catchUp: null, progress: null, queue },
    });
    try {
      await this.refresh();
    } catch (e) {
      // The wallet opens without its balances rather than not at all (audit 2026-11-14, M3);
      // refresh() has set dataProblem when the summary was what failed.
      if (e instanceof EngineStoppedError) throw e;
      console.warn('the wallet opened, but reading it failed', e);
      if (!this.state.dataProblem) this.set({ dataProblem: { reason: 'summary', message: errorText(e) } });
    }
    // Asked for before the first pass takes the database, so Receive has one at once.
    this.prepareAddress();
    void this.syncLoop();
  }

  // --- receive ------------------------------------------------------------------

  /** Asks the engine for the next fresh address, unless one is on its way or waiting. */
  private prepareAddress(): Promise<string> {
    if (this.nextAddress) return this.nextAddress;
    const account = this.requireAccount();
    const next = this.eng.nextShieldedAddress(account).then((address) => {
      // The engine checks this; a transparent receiver must never show as the private address.
      if (!isShieldedOnlyUnified(address)) throw new Error('the engine handed out an address with a transparent receiver');
      // Recorded in the database, so this address is never handed out again after a reload.
      void this.persist().catch((e) => console.warn('saving the new address failed', e));
      return address;
    });
    next.catch((e) => {
      console.warn('no fresh shielded address', e);
      // Asked again at the next opening.
      if (this.nextAddress === next) this.nextAddress = null;
    });
    this.nextAddress = next;
    return next;
  }

  /**
   * The shielded address for one opening of the Receive screen (`visit` stands for that
   * opening): a fresh one, never shown before, so payers cannot link their payments
   * through the address. Earlier addresses keep receiving. If none is ready within
   * RECEIVE_WAIT_MS (a sync pass holds the database) the last one shown comes back
   * instead, marked not fresh; the fresh one then waits for the next opening. With none shown
   * yet it rejects, and Receive offers to try again with a new `visit`.
   */
  receiveAddress(visit: object): Promise<ReceiveAddress> {
    let answer = this.receiveVisits.get(visit);
    if (!answer) {
      answer = this.claimAddress();
      this.receiveVisits.set(visit, answer);
    }
    return answer;
  }

  private async claimAddress(): Promise<ReceiveAddress> {
    const deadline = Date.now() + RECEIVE_WAIT_MS;
    for (;;) {
      let pending: Promise<string>;
      try {
        pending = this.prepareAddress();
      } catch (e) {
        console.warn('no fresh shielded address', e);
        break;
      }
      const left = deadline - Date.now();
      if (left <= 0) break;
      const got = await Promise.race([
        pending.then(
          (address) => ({ address }),
          () => null,
        ),
        sleep(left).then(() => null),
      ]);
      if (got === null) break;
      // Taken by another opening meanwhile: wait for the next one, within the same time.
      if (this.nextAddress !== pending) continue;
      this.nextAddress = null;
      this.shownAddress = got.address;
      void this.prepareAddress();
      return { address: got.address, fresh: true };
    }
    // Only a shielded-only address: the wallet's current one (addresses.unified) keeps its
    // transparent receiver, so it is not shown as the private address (audit 2026-11-14, L7).
    // Receive offers to try again instead.
    const fallback = shieldedFallback(this.shownAddress, this.state.addresses?.unified);
    if (!fallback) throw new Error('no private address is ready yet');
    return { address: fallback, fresh: false };
  }

  /** Decrypts the secret again; used to confirm sensitive actions. */
  async revealSecret(password: string): Promise<Secret> {
    // Nothing secret comes out of a locked wallet, soft-locked included, so no spend can start either.
    if (this.state.phase !== 'ready') throw new Error('the wallet is locked');
    const record = await storage.getVault();
    // Never another wallet's secret: one stored by another page since this one opened its own.
    if (record?.kdf.salt !== this.vaultSalt) {
      this.walletGone();
      throw new Error('the wallet was removed or replaced in another tab');
    }
    // Never stores an upgrade (only unlock() does, after its checks), and never hands out a
    // secret other than the one this session opened (audit 2026-11-14, M1.2, part b), nor one
    // that could not be compared with it (SecretCheckError).
    const { secret } = await unlockVault(record!, password, this.writeVersion);
    if (!(await this.isBoundSecret(secret))) throw new WalletMismatchError();
    return secret;
  }

  async viewingKeyFor(secret: Secret): Promise<string> {
    return secret.kind === 'ufvk' ? secret.ufvk : this.eng.viewingKey(secret.phrase);
  }

  lock(): void {
    // Reloading now would kill a payment half-way through; lock once it settles,
    // or after SPEND_LOCK_MAX_MS if it does not.
    if (this.state.spending) {
      this.lockAfterSpend = true;
      this.spendLockTimer ??= setTimeout(() => void this.spendLockExpired(), SPEND_LOCK_MAX_MS);
      return;
    }
    this.lockAfterSpend = false;
    // A catch-up pass keeps its progress in memory until it ends and is
    // saved, so reloading now would throw away a restore that may have run
    // for hours. Soft lock instead: the lock screen shows at once (nothing
    // else is rendered, revealSecret refuses, so no spend can start), the
    // pass goes on, and the page reloads as soon as the pass is saved, when
    // it stalls, or after SOFT_LOCK_MAX_MS. Unlocking meanwhile cancels the reload.
    if (this.syncing && this.state.sync.catchUp) {
      this.lockAfterPass = true;
      this.set({ phase: 'locked', softLocked: true });
      this.softLockTimer ??= setTimeout(() => this.softLockExpired(), SOFT_LOCK_MAX_MS);
      return;
    }
    this.reloadLocked();
  }

  /** The soft lock's time is up (SOFT_LOCK_MAX_MS): the pass is given up and the page reloads. */
  private softLockExpired(): void {
    this.softLockTimer = null;
    if (!this.lockAfterPass) return;
    // A password check under way decides first. If it fails while the pass still hangs,
    // unlockSoft does not reload (the pass would), so this tries again.
    if (this.unlocking) {
      this.softLockTimer = setTimeout(() => this.softLockExpired(), 1_000);
      return;
    }
    this.reloadLocked();
  }

  /**
   * A lock deferred for a spend waited SPEND_LOCK_MAX_MS: the spend hangs. Before 'broadcasting'
   * nothing has been stored or sent, so the page reloads at once. During it, WebZjs has stored
   * the transaction and it may be out, so it is saved first (the save is bounded too: it waits
   * for the database like everything else).
   */
  private async spendLockExpired(): Promise<void> {
    this.spendLockTimer = null;
    if (!this.state.spending || !this.lockAfterSpend) return;
    if (this.spendStage === 'broadcasting') {
      await Promise.race([this.persist().catch(() => false), sleep(SPEND_LOCK_SAVE_MS)]);
      // Settled meanwhile: the spend's own end locks.
      if (!this.state.spending) return;
    }
    console.warn(`a spend did not settle within ${SPEND_LOCK_MAX_MS / 60_000} minutes at '${this.spendStage}'; locking`);
    window.removeEventListener('beforeunload', confirmLeave);
    this.reloadLocked();
  }

  /**
   * Drops the key and, with the page, the wasm memory. Never held up: a running payment's leave
   * prompt goes first, or a reload meant to lock would wait behind a dialog with the key in
   * memory (audit 2026-11-14, L9).
   */
  private reloadLocked(): void {
    window.removeEventListener('beforeunload', confirmLeave);
    this.key = null;
    this.vaultSalt = null;
    window.location.reload();
  }

  /**
   * After the engine stopped (or while a pass stalls): reloads the page, which locks the wallet
   * and starts a fresh engine from what was saved last. During a payment it waits for the
   * payment like a lock does (lock(), at most SPEND_LOCK_MAX_MS), so the payment is saved and
   * not cut off with the key gone (audit 2026-11-14, L9). A stopped engine cannot save (every
   * call fails, exportDb included), so then it reloads at once (reviewer D4-R8).
   */
  restartEngine(): void {
    if (this.state.spending && !this.stopped) {
      this.set({ reloadPending: true });
      this.lock();
      return;
    }
    this.reloadLocked();
  }

  /**
   * The engine stopped (a WebAssembly trap: out of memory, or an internal error). Its memory may
   * be inconsistent, so nothing more is synced or saved; the app says so and offers a reload.
   * A soft lock waiting for the pass reloads now (the pass is gone).
   */
  private engineStopped(e: EngineStoppedError) {
    if (this.stopped) return;
    this.stopped = true;
    console.error('the wallet engine stopped', e);
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.setSync({ status: 'stopped', error: e.message, catchUp: null, progress: null, stalled: false });
    if (this.lockAfterPass && !this.unlocking) this.reloadLocked();
  }

  /**
   * Removes the wallet this page shows: the open one, or on the lock screen the one stored when
   * the page booted. Throws WalletChangedError, removing nothing, when the stored wallet is
   * another one: a confirmation given in a page left open must not remove a wallet stored since
   * in another tab (review round 8, F-01). A page with a wallet open then reloads instead, as
   * when a save finds its wallet replaced.
   */
  async wipe(): Promise<void> {
    const salt = this.vaultSalt ?? this.bootSalt;
    const open = this.key !== null;
    // First, so a pass that ends meanwhile cannot write the database back (see persist).
    this.key = null;
    if (!(await storage.wipeWallet(salt))) {
      if (open) {
        this.walletGone();
        return;
      }
      throw new WalletChangedError();
    }
    window.location.reload();
  }

  /**
   * Stores the settings in `patch`, and only those: each change is one read-modify-write of
   * what is stored now, so a page left open never writes back settings another tab changed
   * since (audit 2026-11-14, L5). The page then shows what is stored. A server another tab
   * stored meanwhile comes back with it, and is not the one this page uses: the engine keeps the
   * server it started on (WalletState.engineServer), Home names that one, and Main says that
   * the stored one waits for a reload. Nothing reloads by itself here: a pass or a payment may
   * be running.
   */
  async saveSettings(patch: Partial<Settings>, { restart = false } = {}): Promise<void> {
    const settings = await storage.updateSettings(patch);
    if (restart) {
      window.location.reload();
      return;
    }
    this.applySettings(settings);
  }

  /**
   * The lock screen's "Use the default server" (audit 2026-11-14, L4.2): stores the default
   * server and reloads onto it. Settings hold nothing secret, so this needs no password. During a
   * soft lock the running pass's unsaved part is given up: it runs on the server the user just
   * turned away from.
   */
  async useDefaultServer(): Promise<void> {
    await storage.updateSettings({ serverUrl: DEFAULT_SERVER });
    this.reloadLocked();
  }

  /**
   * Reads the stored settings again and shows them (the lock screen, when it becomes visible:
   * another tab may have changed them). The server takes effect on the next unlock, which
   * reloads onto it (see unlock).
   */
  async reloadSettings(): Promise<void> {
    try {
      this.applySettings(await storage.getSettings());
    } catch (e) {
      console.warn('could not read the settings', e);
    }
  }

  private applySettings(settings: Settings): void {
    // From the next pass on; requests left meanwhile wait in the wallet for it to be on again.
    if (settings.historyEnhancement !== this.state.settings.historyEnhancement) {
      this.engine?.setHistoryEnhancement?.(settings.historyEnhancement);
    }
    this.set({ settings, settingsInvalid: sanitizeSettings(settings).invalid });
  }

  /**
   * Re-reads the settings (unlock, before the password is derived) and tells whether the stored
   * server is another one than the engine runs on. Both are compared normalised, so a server
   * stored as 'https://x/' by an older build never reloads on every unlock (reviewer D4-R12).
   * Settings that cannot be read change nothing.
   */
  private async serverChangedElsewhere(): Promise<boolean> {
    let stored: Settings;
    try {
      stored = await storage.getSettings();
    } catch (e) {
      console.warn('could not read the settings', e);
      return false;
    }
    this.applySettings(stored);
    return serverAfterReload(this.state.engineServer, stored.serverUrl) !== null;
  }

  // --- sync -------------------------------------------------------------------

  private setSync(patch: Partial<SyncInfo>) {
    this.set({ sync: { ...this.state.sync, ...patch } });
  }

  private async syncLoop(): Promise<void> {
    // No pass starts while a repair has the database (repairWallet starts the next one).
    if (this.state.phase !== 'ready' || this.syncing || this.stopped || this.repairBusy) return;
    // No pass starts during a spend (review round 7, SPEND-4): it would hold the database
    // between the spend storing its transaction, the broadcast and the save after it, and
    // a pass that hangs would hold the spend up with it. The spend's end starts the next one.
    if (this.state.spending) {
      if (this.syncTimer) clearTimeout(this.syncTimer);
      this.syncTimer = setTimeout(() => void this.syncLoop(), SYNC_RETRY_MS);
      return;
    }
    this.syncing = true;
    let ended!: () => void;
    this.passEnded = new Promise<void>((resolve) => (ended = resolve));
    void this.checkNetwork();
    const tipBefore = await this.readTip();
    // What is left, from the engine's scan queue: also right after a reload, mid-restore.
    const before = queueOf(await this.readProgress());
    this.setSync({ status: 'syncing', progress: null, ...(before && { queue: before }), ...this.gapTo(tipBefore) });

    // Engines that can report progress mid-pass move the bar; WebZjs answers
    // only when the pass ends, so at most one summary call waits at a time.
    const poll = setInterval(() => void this.refreshSummary(), PROGRESS_POLL_MS);
    // WebZjs's pass counters answer at once, so its bar moves too. Only a catch-up pass
    // shows a bar, but every pass is watched for a stall (review round 7, SYNC-5): a
    // steady-state pass the server holds up would otherwise freeze the balance unseen.
    const pass = this.eng.syncProgress ? this.watchPass() : null;
    const scannedBefore = this.state.summary?.scannedHeight;
    let delay = SYNC_INTERVAL_MS;
    // Whether the engine's pass itself went through: what fails after it is not the pass's failure.
    let synced = false;
    try {
      await this.eng.sync();
      synced = true;
      // A pass that goes through takes back what failed ones said about the wallet's data.
      this.passSucceeded();
      // How the pass ended and what is left; lock-free, valid once the pass is over.
      const after = await this.readProgress();
      const queue = queueOf(after);
      if (queue) this.setSync({ queue });
      // WebZjs reads the tip once per scan iteration, so a long pass ends
      // behind blocks mined while it ran. On the tip read before the pass the
      // wallet would count as up to date and spends would start (and run that
      // catch-up inline), so the tip is read again before the new scanned
      // height shows.
      const tip = await this.readTip();
      if (tip !== null) this.setSync({ networkTip: tip });
      await this.refresh();
      // The summary was just read: persist need not read it again.
      const saved = await this.persist({ summarised: true });
      // Not awaited: resends of unmined sends, between passes, never while one runs.
      if (saved) void this.rebroadcastPending();
      // After an upgrade's rebuild: the old database goes once a pass that reached the
      // network's tip is saved (the tip read after the pass, so a server that does not
      // answer never counts as reached).
      const scanned = this.state.summary?.scannedHeight;
      const reachedTip = saved && tip !== null && scanned !== undefined && tip - scanned <= CATCH_UP_BLOCKS;
      if (reachedTip && this.state.upgradeRescan) await this.finishUpgradeRescan();
      // After a repair, by the same rule: the database from before goes, and spending is back.
      if (reachedTip && this.state.repairRescan) await this.finishRepairRescan();
      const gap = this.gapTo(tip);
      // A pass that ended at its time budget with blocks left goes on at once. The engine
      // scans the newest blocks first, so such a pass need not move the fully scanned height.
      // Otherwise: still behind after moving forward, catch up again at once; a pass that
      // made no progress (e.g. a lagging server) waits as usual.
      const moved = scannedBefore === undefined || (this.state.summary?.scannedHeight ?? 0) > scannedBefore;
      if (after?.endedEarly || (gap.catchUp && moved)) {
        this.setSync({ ...gap, progress: null, stalled: false });
        delay = 0;
      } else {
        this.setSync({ status: 'idle', error: null, catchUp: null, progress: null, stalled: false });
      }
      if (this.state.serverRefused) this.set({ serverRefused: false });
    } catch (e) {
      if (e instanceof EngineStoppedError || this.stopped) {
        // engineStopped() has said so; nothing is retried.
        if (e instanceof EngineStoppedError) this.engineStopped(e);
      } else {
        console.warn('sync failed', e);
        this.setSync({ status: 'error', error: e instanceof Error ? e.message : String(e), catchUp: null, progress: null, stalled: false });
        // A refused answer of the server is the server's fault: it says so, and it neither offers
        // a repair nor counts towards a stuck sync (a lying server must not talk the user into
        // wiping good state and scanning again against it).
        const refused = e instanceof ServerDataRefusedError;
        if (refused !== this.state.serverRefused) this.set({ serverRefused: refused });
        // What the pass's own failure means for a repair offer; the summary's has its own (readSummary).
        if (!synced && !refused) this.passFailed(e, tipBefore !== null, before, scannedBefore);
      }
      delay = SYNC_RETRY_MS;
    } finally {
      clearInterval(poll);
      pass?.stop();
      this.syncing = false;
      ended();
    }
    // Soft-locked during the pass: it is saved now, so the lock goes through.
    // After a failed pass there is nothing new to save (only a pass that
    // succeeds is persisted), so it goes through too. A password check under
    // way decides instead (unlockSoft).
    if (this.lockAfterPass) {
      if (!this.unlocking) this.reloadLocked();
      return;
    }
    // A repair waited for this pass: it starts the next one itself.
    if (this.stopped || this.repairBusy) return;
    this.syncTimer = setTimeout(() => void this.syncLoop(), delay);
  }

  // --- repair (audit 2026-11-14, REPAIR) ----------------------------------------

  /**
   * Shows the repair offer that stands now: what a failed pass said, else what a failed summary
   * said, else a stuck sync. Only with an engine that can repair; and only shown: nothing here
   * or anywhere else calls repairWallet() but the user's confirmation.
   */
  private offerRepair(): void {
    const stuck: RepairOffer | null = isStuck(this.stuck, Date.now()) ? { reason: 'stuck', detail: this.stuck!.message } : null;
    const can = typeof this.engine?.repair === 'function';
    const next = can ? (this.syncProblem ?? this.summaryProblem ?? stuck) : null;
    const shown = this.state.repairOffer;
    if (next?.reason !== shown?.reason || next?.detail !== shown?.detail) this.set({ repairOffer: next });
  }

  /** A pass of the engine went through: nothing failed passes said stands any more. */
  private passSucceeded(): void {
    this.syncProblem = null;
    this.stuck = null;
    this.offerRepair();
  }

  /**
   * A pass of the engine failed (not a stopped engine). The engine's coded error is an offer at
   * once. Any other failure only counts towards a stuck sync, and only by the rule of
   * lib/repair.ts (reviewer D4-R9): the same message, with the wallet at the same place, for at
   * least 10 passes over at least 30 minutes, while the server answered the tip read, and never a
   * transport or gRPC-status failure, which a rescan of hours would not cure.
   *
   * The wallet's place is its fully scanned height: it stays where it is while nothing gets
   * scanned, whatever the chain does meanwhile (the tip the wallet knows moves with every block
   * a failing pass still learns of). Before the first summary, the tip the scan queue knows.
   */
  private passFailed(e: unknown, tipAnswered: boolean, queue: QueueReading | null, scanned: number | undefined): void {
    const repairable = repairableOffer(e);
    if (repairable) {
      this.syncProblem = repairable;
      this.stuck = null;
    } else {
      const position = scanned !== undefined ? `scanned ${scanned}` : queue ? `tip ${queue.walletTip}` : null;
      this.stuck = nextStuckStreak(this.stuck, { message: errorText(e), position, tipAnswered, now: Date.now() });
    }
    this.offerRepair();
  }

  /**
   * The repair rescan, only ever called because the user confirmed it (audit 2026-11-14, REPAIR):
   * the engine forgets what it learned from the chain and scans again from the wallet's birthday;
   * accounts, addresses, the wallet's own sends and their memos stay (ZcashEngine.repair).
   *
   * Refused (RepairRefusedError) unless the wallet is open and idle: no payment, a key to save
   * with, an engine that can repair. The sync loop is stopped and the running pass waited for,
   * since the engine refuses while anything holds its database; a pass that has not ended after
   * REPAIR_PASS_WAIT_MS refuses the repair too, with nothing changed. Then the database is exported as
   * it is, repaired, exported again, and both are stored in one write guarded by the vault's
   * salt, with the account's id in the metadata (storage.saveRepair): the copy from before stays
   * until a saved pass reaches the tip (finishRepairRescan). Until then nothing can be spent.
   *
   * When the repair or the write fails, nothing stored has changed, the engine is given back the
   * database from before, the sync loop goes on, and the error is thrown for the screen to show.
   */
  async repairWallet(): Promise<void> {
    if (this.state.phase !== 'ready') throw new RepairRefusedError('the wallet is locked');
    if (this.stopped) throw new RepairRefusedError('the wallet engine stopped');
    if (this.state.spending) throw new RepairRefusedError('a payment is running');
    if (this.repairBusy) throw new RepairRefusedError('a repair is already running');
    const engine = this.eng;
    const key = this.key;
    const salt = this.vaultSalt;
    const account = this.state.accountId;
    if (!key || salt === null || account === null) throw new RepairRefusedError('no wallet is open');
    if (typeof engine.repair !== 'function') throw new RepairRefusedError('this engine cannot repair');

    this.repairBusy = true;
    this.set({ repairing: true });
    try {
      if (this.syncTimer) clearTimeout(this.syncTimer);
      this.syncTimer = null;
      // Bounded: the pass may hang. Nothing has been touched yet, so giving up here leaves the
      // wallet as it was; the pass schedules the next one itself when it does end (syncLoop).
      let waited: ReturnType<typeof setTimeout> | undefined;
      const ended = await Promise.race([
        this.passEnded.then(() => true),
        new Promise<false>((resolve) => (waited = setTimeout(() => resolve(false), REPAIR_PASS_WAIT_MS))),
      ]);
      clearTimeout(waited);
      if (!ended) {
        throw new RepairRefusedError(
          `the running sync pass did not end within ${REPAIR_PASS_WAIT_MS / 60_000} minutes; try again once it has ended, or reload the page if it has stalled`,
        );
      }
      // In line with the saves (persist): one under way lands first, and one asked for meanwhile
      // (a fresh address) waits, so no older export is ever written over the repaired database.
      const stored = this.persisting.then(async () => {
        // Locked, removed or stopped while waiting (a soft lock reloads once its pass has ended).
        if (this.state.phase !== 'ready' || this.key !== key || this.stopped) {
          throw new RepairRefusedError('the wallet was locked meanwhile');
        }
        const before = await engine.exportDb();
        const reset = await this.repairWhenFree(engine);
        try {
          const repaired = await engine.exportDb();
          const [db, copy] = await Promise.all([encryptDb(key, repaired), encryptDb(key, before)]);
          // Locked or removed meanwhile: like persist(), nothing is written for a wallet that is gone.
          if (this.key !== key) throw new RepairRefusedError('the wallet was locked meanwhile');
          if (!(await storage.saveRepair(db, copy, salt, account))) {
            this.walletGone();
            throw new Error('the wallet was removed or replaced in another tab');
          }
        } catch (e) {
          await this.undoRepair(engine, before);
          throw e;
        }
        return reset;
      });
      this.persisting = stored.catch(() => undefined);
      const { rescanFrom } = await stored;

      // Stored. What was said about the old data is over; the rescan starts from nothing.
      this.syncProblem = null;
      this.summaryProblem = null;
      this.stuck = null;
      const queue = queueOf(await this.readProgress());
      this.set({
        meta: this.state.meta && { ...this.state.meta, accountId: account },
        summary: null,
        dataProblem: null,
        repairOffer: null,
      serverRefused: false,
        repairRescan: { rescanFrom },
        unsavedSpend: false,
        sync: { ...this.state.sync, status: 'starting', error: null, catchUp: null, progress: null, stalled: false, queue },
      });
      // No summary until the next pass; History shows what the engine kept.
      await this.refresh().catch((e) => console.warn('reading the repaired wallet failed', e));
    } finally {
      this.repairBusy = false;
      this.set({ repairing: false });
      // Whatever happened, the loop goes on (it does nothing for a wallet that is locked or stopped).
      this.kickSync();
    }
  }

  /**
   * engine.repair(), asked again for a while when the engine says its database is in use
   * (`code` WalletBusy: nothing was changed). No pass and no payment runs by now, so what holds
   * it lets go within moments. Any other error, and one that lasts, is thrown.
   */
  private async repairWhenFree(engine: ZcashEngine): Promise<{ rescanFrom: number }> {
    const deadline = Date.now() + REPAIR_BUSY_WAIT_MS;
    for (;;) {
      try {
        return await engine.repair!();
      } catch (e) {
        if (!isWalletBusy(e) || Date.now() >= deadline) throw e;
        await sleep(REPAIR_BUSY_RETRY_MS);
      }
    }
  }

  /**
   * The engine repaired its database but the result could not be stored: the engine opens the
   * database from before again, so that what is in memory is what is stored, and no later save
   * writes a repaired database without its copy. If even that fails the page reloads, which
   * opens what is stored: the wallet as it was.
   */
  private async undoRepair(engine: ZcashEngine, before: Uint8Array): Promise<void> {
    // Being reloaded already (the wallet is gone, or was locked), or stopped (nothing of a
    // stopped engine is saved): what is stored is opened next.
    if (this.key === null || this.stopped) return;
    try {
      await engine.open(before);
    } catch (e) {
      console.error('could not reopen the wallet database after a failed repair; reloading', e);
      this.reloadLocked();
    }
  }

  /** The rescan after a repair reached the tip and is saved: the database from before is not needed any more. */
  private async finishRepairRescan() {
    try {
      if (this.vaultSalt !== null) await storage.dropRepairBackup(this.vaultSalt);
      this.set({ repairRescan: null });
    } catch (e) {
      // Kept for now; the next pass tries again.
      console.warn('could not remove the repair copy of the wallet database', e);
    }
  }

  /**
   * Reads the network tip before and after a pass, while the engine can
   * answer; null if the server did not, or not believably.
   *
   * A tip above the highest block the clock allows the chain (tipCeiling) was never the chain's
   * (audit 2026-11-14, M2): the engine does not raise the wallet's tip to it (set_tip_ceiling;
   * SyncProgress.tipDeferred counts what it left out), so the wallet can never get within
   * CATCH_UP_BLOCKS of it. The highest answer is kept for the session, so one such answer, taken,
   * left "reached the tip" false until the page reloaded: an upgrade's or a repair's copy was
   * never dropped, spending stayed refused after a repair, and the catch-up never ended. Such
   * an answer counts as none: nothing is kept of it, and a pass read against it has not reached
   * a tip anyone vouches for. A tip kept from before is capped the same way, should the clock
   * have been set back since.
   */
  private async readTip(): Promise<number | null> {
    try {
      // Bounded (the engine's requests have no timeout): a tip request the server holds open
      // would otherwise keep the loop from ever starting the pass that flags the stall.
      const height = await Promise.race([
        this.eng.latestHeight(),
        sleep(TIP_TIMEOUT_MS).then(() => Promise.reject(new Error('no answer from the server for the chain tip'))),
      ]);
      const ceiling = tipCeiling(new Date());
      if (height > ceiling) {
        console.warn(`the server reports tip ${height}, above ${ceiling} the clock allows; not taken as the network's tip`);
        return null;
      }
      // Servers behind one lightwalletd URL can be a block apart; never step back.
      return Math.min(Math.max(height, this.state.sync.networkTip ?? 0), ceiling);
    } catch {
      return null;
    }
  }

  /**
   * The engine's pass counters and scan queue; null if it has none or cannot answer (a
   * stopped engine says so through the calls around this one).
   */
  private async readProgress(): Promise<SyncProgress | null> {
    try {
      return (await this.eng.syncProgress?.()) ?? null;
    } catch (e) {
      console.warn('sync progress failed', e);
      return null;
    }
  }

  /** Compares the network tip with the wallet's scanned height. */
  private gapTo(networkTip: number | null): Partial<SyncInfo> {
    // The pass itself reports connection problems; until then the last error stands.
    if (networkTip === null) return { catchUp: null };
    // Before a pass has set its chain tip, WebZjs's wallet (like zcash_client_sqlite)
    // has no summary; it starts scanning at the birthday, so it has scanned to birthday - 1.
    // The stored birthday is plain metadata: clamped, so one raised past the tip cannot show the
    // wallet as up to date before its first pass (audit 2026-11-14, L4.1).
    const stored = this.state.meta?.birthday;
    const birthday = stored === undefined ? undefined : shownBirthday(stored);
    const scanned = this.state.summary?.scannedHeight ?? (birthday === undefined ? undefined : birthday - 1);
    return { error: null, networkTip, catchUp: scanned === undefined ? null : catchUpFor(scanned, networkTip) };
  }

  /**
   * Polls the engine's counters for the pass that is starting, until stop().
   * A reading from after the pass ended (running: false) is ignored, so the
   * bar only moves on counts of the running pass. The counts are shown only
   * for a catch-up pass; a stall is flagged for every pass.
   */
  private watchPass(): { stop(): void } {
    let stopped = false;
    let inFlight = false;
    // When the pass's counters last moved: a pass whose counters stand still for STALL_MS
    // is flagged as stalled (SyncInfo.stalled), so the app can say so.
    let last = '';
    let movedAt = Date.now();
    const read = async () => {
      if (stopped || inFlight) return;
      inFlight = true;
      try {
        const p = await this.eng.syncProgress?.();
        if (stopped || !p) return;
        // The scan queue is valid in every reading; the counts only in one of the running pass.
        const queue = queueOf(p);
        if (!p.running) {
          if (queue) this.setSync({ queue });
          return;
        }
        const now = Date.now();
        const counters = `${p.downloaded ?? ''}/${p.visited}/${p.scanned}`;
        if (counters !== last) {
          last = counters;
          movedAt = now;
        }
        const stalled = now - movedAt >= STALL_MS;
        // Soft-locked behind a pass that stalled: it may never end, and the lock screen must
        // not keep the key in memory meanwhile (VAULT-3). Its unsaved part is given up.
        if (stalled && this.lockAfterPass && !this.unlocking) {
          this.reloadLocked();
          return;
        }
        const progress = this.state.sync.catchUp ? { visited: p.visited, scanned: p.scanned } : null;
        this.setSync({ progress, stalled, ...(queue && { queue }) });
      } catch (e) {
        console.warn('sync progress failed', e);
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(() => void read(), PASS_PROGRESS_POLL_MS);
    return {
      stop() {
        stopped = true;
        clearInterval(timer);
      },
    };
  }

  /** Runs a sync now instead of waiting for the next tick (e.g. after sending). */
  private kickSync() {
    if (this.syncing) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    void this.syncLoop();
  }

  private async refreshSummary() {
    if (this.state.accountId === null || this.summaryInFlight) return;
    this.summaryInFlight = true;
    try {
      this.set({ summary: await this.readSummary(this.state.accountId) });
    } catch (e) {
      console.warn('summary failed', e);
    } finally {
      this.summaryInFlight = false;
    }
  }

  /**
   * The engine's summary of `account`. Every summary the controller reads goes through here
   * (reviewer D2-R7): one that fails for another reason than a stopped engine sets dataProblem
   * (balances unavailable; persist saves nothing meanwhile) and raises the repair offer, one
   * that works clears both.
   */
  private async readSummary(account: number): Promise<Summary | null> {
    try {
      const summary = await this.eng.summary(account);
      if (this.state.dataProblem) this.set({ dataProblem: null });
      this.summaryProblem = null;
      this.offerRepair();
      return summary;
    } catch (e) {
      if (!(e instanceof EngineStoppedError)) {
        this.set({ dataProblem: { reason: 'summary', message: errorText(e) } });
        // A repair rescan cures amounts no chain holds (the engine says so by its code), and may
        // cure a summary that fails otherwise: offered either way, never run (REPAIR).
        this.summaryProblem = repairableOffer(e) ?? { reason: 'summary', detail: errorText(e) };
        this.offerRepair();
      }
      throw e;
    }
  }

  async refresh(): Promise<void> {
    const id = this.state.accountId;
    if (id === null) return;
    const [summary, addresses, history] = await Promise.all([
      this.readSummary(id),
      this.state.addresses ? Promise.resolve(this.state.addresses) : this.eng.addresses(id),
      this.eng.history(id, HISTORY_LIMIT).catch((e) => {
        console.warn('history failed', e);
        return this.state.history;
      }),
    ]);
    this.set({ summary, addresses, history });
  }

  /**
   * Saves the database; true once it is written. Calls run one after another, in order.
   *
   * A database the engine cannot summarise is never saved (audit 2026-11-14, M3): saving a
   * fresh address, or a spend, over the stored copy would make a wallet that the build before
   * this one opens fail to open there too. So unless the caller has just read a summary
   * (`summarised`, the sync loop after its refresh), one is read first; when it fails nothing is
   * written, dataProblem says why, and the result is false.
   */
  private persist({ summarised = false }: { summarised?: boolean } = {}): Promise<boolean> {
    const run = this.persisting.then(async () => {
      const key = this.key;
      if (!key) return false;
      const salt = this.vaultSalt!;
      const account = this.state.accountId;
      if (!summarised && account !== null) {
        try {
          await this.readSummary(account);
        } catch (e) {
          if (e instanceof EngineStoppedError) throw e;
          console.warn('not saved: the engine cannot summarise the wallet', e);
          return false;
        }
      }
      const blob = await encryptDb(key, await this.eng.exportDb());
      // Wiped meanwhile (a soft lock leaves the wipe button on screen while a
      // pass runs): writing now would bring the removed database back.
      if (this.key !== key) return false;
      // The same, from another page: written only while the stored vault is still this one.
      if (!(await storage.setDb(blob, salt))) {
        this.walletGone();
        return false;
      }
      if (this.state.unsavedSpend) this.set({ unsavedSpend: false });
      return true;
    });
    this.persisting = run.catch(() => undefined);
    return run;
  }

  /** The rescan after an upgrade reached the tip and is saved: the old database is not needed any more. */
  private async finishUpgradeRescan() {
    try {
      await storage.dropLegacyDb();
      this.set({ upgradeRescan: false });
    } catch (e) {
      // Kept for now; the next pass tries again.
      console.warn('could not remove the old wallet database', e);
    }
  }

  // --- network rules ----------------------------------------------------------

  /**
   * Asks the engine whether it supports the rules the network runs. Fails
   * closed: a server that does not answer leaves spending off until one does
   * (see lib/network.ts). Concurrent callers share one request.
   */
  private checkNetwork(): Promise<void> {
    // Assigned before the request can settle, so .finally never clears a newer one.
    this.networkCheck ??= this.readNetwork().finally(() => {
      this.networkCheck = null;
    });
    return this.networkCheck;
  }

  private async readNetwork(): Promise<void> {
    try {
      const status = await this.eng.networkStatus();
      const seenTip = Math.max(this.state.network.status?.height ?? 0, this.state.sync.networkTip ?? 0);
      this.set({ network: nextCheck(this.state.network, status, seenTip) });
    } catch (e) {
      console.warn('network check failed', e);
      this.set({ network: { ...this.state.network, error: e instanceof Error ? e.message : String(e) } });
    }
  }

  /** Asks the server again and throws unless the engine supports the network. */
  private async requireSupportedNetwork(): Promise<void> {
    await this.checkNetwork();
    if (!canSpend(this.state.network)) throw new NetworkNotSupportedError();
  }

  // --- spending ---------------------------------------------------------------

  private async spendingPhrase(password: string): Promise<string> {
    const secret = await this.revealSecret(password);
    if (secret.kind !== 'seed') throw new NotASeedWalletError();
    return secret.phrase;
  }

  /**
   * `memo`: optional UTF-8 text for a shielded recipient, see ZcashEngine.send.
   *
   * `earlierPaymentsShown`: the fingerprint of the earlier payments to `to` the confirm step
   * showed (lib/earlierPayments.ts; that of none when it showed none). The wallet's history must
   * give the same right before the payment is built and again right before it is broadcast
   * (checkEarlierPayments); otherwise nothing is built or sent, and the payment is refused with
   * `earlierPaymentsChanged`. A payment to the same recipient that changed state while the user
   * confirmed (one shown as expired that the server now reports as mined) is seen before a
   * second one goes out (the residual of the M2 conflict rule, earlier_sends.rs).
   */
  async send(
    to: string,
    zats: bigint,
    password: string,
    onStage: (s: SendStage) => void,
    memo: string | undefined,
    earlierPaymentsShown: string,
  ): Promise<void> {
    await this.spend(onStage, async (stage, beforeBroadcast) => {
      const id = this.requireAccount();
      const phrase = await this.spendingPhrase(password);
      // Before the build: after the password, the last wait before it (the engine's own catch-up
      // pass inside pczt_create comes after, so the check before the broadcast is needed too).
      await this.checkEarlierPayments(id, to, earlierPaymentsShown);
      await this.eng.send(
        id,
        to,
        zats,
        {
          phrase,
          onStage: stage,
          beforeBroadcast: async () => {
            await beforeBroadcast();
            // The last thing before pczt_send stores and broadcasts the proved transaction: no
            // pass runs during a spend (syncLoop), but the build's catch-up pass and the clock
            // (pending to expired) may have changed the history since the check above.
            await this.checkEarlierPayments(id, to, earlierPaymentsShown);
          },
        },
        memo,
      );
    });
  }

  /**
   * Refuses the payment (SpendRefusedError `earlierPaymentsChanged`) unless the engine's history,
   * read now, gives the earlier payments to `to` the confirm step showed (`shown`, their
   * fingerprint): the same entries with the same statuses. History is read as refresh() reads it
   * (HISTORY_LIMIT entries), as the confirm step's list comes from it. When they differ, that
   * reading becomes the state's history, so the step shows the list as it is now. Nothing has
   * been stored or broadcast at either call, and nothing is held back: a refusal here leaves the
   * wallet as a refusal of the engine's does. A history that cannot be read fails the payment
   * there, with nothing sent either.
   */
  private async checkEarlierPayments(account: number, to: string, shown: string): Promise<void> {
    const history = await this.eng.history(account, HISTORY_LIMIT);
    if (earlierPaymentsFingerprint(earlierPayments(history, to, Date.now())) === shown) return;
    this.set({ history });
    throw new SpendRefusedError({ reason: 'earlierPaymentsChanged' });
  }

  async shield(password: string, onStage: (s: SendStage) => void): Promise<void> {
    await this.spend(onStage, async (stage, beforeBroadcast) => {
      const id = this.requireAccount();
      const phrase = await this.spendingPhrase(password);
      await this.eng.shield(id, { phrase, onStage: stage, beforeBroadcast });
    });
  }

  /**
   * Runs one spend at a time, so a second click can never pay twice. The
   * network is asked again before anything is built and once more before the
   * broadcast: a transaction the network would reject never leaves the wallet.
   */
  private async spend(
    onStage: (s: SendStage) => void,
    run: (onStage: (s: SendStage) => void, beforeBroadcast: () => Promise<void>) => Promise<void>,
  ): Promise<void> {
    if (this.state.spending) throw new Error('another payment is still in progress');
    // Not during a repair (it has the database), nor before its rescan has reached the tip: the
    // balance is not complete until then, and the engine would catch up inside the spend.
    if (this.repairBusy || this.state.repairRescan) throw new RepairRescanError();
    this.set({ spending: true });
    this.spendStage = null;
    // The unmined sends from before this one: only a send this spend adds counts as just sent.
    const pendingBefore = new Set(this.pendingSends().map((tx) => tx.txid));
    window.addEventListener('beforeunload', confirmLeave);
    let broadcasting = false;
    try {
      let failure: { cause: unknown } | null = null;
      try {
        await this.requireSupportedNetwork();
        await run(
          (s) => {
            this.spendStage = s;
            if (s === 'broadcasting') broadcasting = true;
            onStage(s);
          },
          async () => {
            // Locked or removed meanwhile (wipe() and a reload drop the key first): nothing may
            // leave a wallet that is no longer open (audit 2026-11-14, L9).
            if (!this.key) throw new WalletLockedError();
            await this.requireSupportedNetwork();
          },
        );
      } catch (cause) {
        failure = { cause };
      }
      // After a success the transaction is out. After a failed broadcast it may
      // be too: WebZjs stores it before broadcasting. Either way History must
      // show it and the saved wallet keep it, before a deferred lock reloads;
      // a failed refresh or save must not read as a failed send (it says so instead).
      if (!failure || broadcasting) await this.afterSpend(failure ? null : pendingBefore);
      if (failure) throw failure.cause;
    } finally {
      window.removeEventListener('beforeunload', confirmLeave);
      if (this.spendLockTimer) clearTimeout(this.spendLockTimer);
      this.spendLockTimer = null;
      this.spendStage = null;
      this.set({ spending: false });
      // No pass ran during the spend (syncLoop): the next one starts now.
      if (this.lockAfterSpend) this.lock();
      else this.kickSync();
    }
  }

  /**
   * Shows the spend in History and saves the wallet with it. A failed refresh does not skip the
   * save, and a failed save is not thrown, which would read as a failed send, but shown
   * (unsavedSpend, review round 8, F-03); the next pass saves again.
   *
   * `sentBefore`: after a broadcast that succeeded, the unmined sends from before the spend; the
   * new one is recorded as just sent, so its first resend waits REBROADCAST_MS. A send whose
   * broadcast failed (null) is not, so the first pass after it sends it again; nor is an
   * earlier one still waiting for its resend.
   */
  private async afterSpend(sentBefore: Set<string> | null): Promise<void> {
    await this.refresh().catch((e) => console.warn('refresh after spend failed', e));
    const saved = await this.persist().catch((e) => {
      console.warn('saving the wallet after a spend failed', e);
      return false;
    });
    // false also when the page is about to reload (the wallet was removed or replaced elsewhere).
    if (!saved) this.set({ unsavedSpend: true });
    if (!sentBefore) return;
    const now = Date.now();
    for (const tx of this.pendingSends()) if (!sentBefore.has(tx.txid)) this.sentAt.set(tx.txid, now);
  }

  /** The wallet's own unmined transactions in History: sends and shieldings (lib/resend.ts). */
  private pendingSends() {
    return resendable(this.state.history);
  }

  /**
   * Sends the wallet's own unmined transactions (sends and shieldings, lib/resend.ts) to the
   * network again, each at most every REBROADCAST_MS (review round 7, ES-1). WebZjs
   * stores a spend before its one broadcast and never sends it again, so after a failed
   * broadcast, or a node or mempool that dropped it, its notes stayed spent until it expired:
   * 40 blocks for most sends, weeks for a ZIP 318 canonical crossing from Orchard. Errors (the
   * node has it already, or can no longer take it) are logged only. Runs after a pass is saved,
   * never during one; each resend is bounded, as the engine's requests have no timeout.
   */
  private async rebroadcastPending(): Promise<void> {
    const eng = this.engine;
    if (!eng?.rebroadcast || this.stopped) return;
    const now = Date.now();
    const pending = this.pendingSends();
    // Mined or expired ones are forgotten.
    const live = new Set(pending.map((tx) => tx.txid));
    for (const txid of [...this.sentAt.keys()]) if (!live.has(txid)) this.sentAt.delete(txid);
    for (const tx of pending) {
      if (now - (this.sentAt.get(tx.txid) ?? 0) < REBROADCAST_MS) continue;
      this.sentAt.set(tx.txid, now);
      try {
        await Promise.race([
          eng.rebroadcast(tx.txid),
          sleep(REBROADCAST_TIMEOUT_MS).then(() => Promise.reject(new Error('no answer from the server'))),
        ]);
        console.info(`sent ${tx.txid} again`);
      } catch (e) {
        console.info(`sending ${tx.txid} again: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  private requireAccount(): number {
    if (this.state.accountId === null) throw new Error('no account');
    return this.state.accountId;
  }
}
