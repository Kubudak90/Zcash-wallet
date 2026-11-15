// ZcashEngine backed by ChainSafe's WebZjs (built from source into vendor/ by
// scripts/build-webzjs.sh).
//
// Two wasm modules are used, mirroring upstream's own wallet + snap split:
//  - webzjs-wallet: the light client (sync, balances, building and proving PCZTs)
//  - webzjs-keys:   key derivation and PCZT signing
// Objects cannot cross wasm modules, so PCZTs move between them as bytes.

import initWalletWasm, {
  initThreadPool,
  Pczt as WalletPczt,
  SeedFingerprint as WalletSeedFingerprint,
  WebWallet,
  type ProofGenerationKey,
  type WalletSummary,
} from '@chainsafe/webzjs-wallet';
import * as walletModule from '@chainsafe/webzjs-wallet';
import initKeysWasm, {
  Pczt as KeysPczt,
  SeedFingerprint,
  UnifiedFullViewingKey,
  UnifiedSpendingKey,
  pczt_sign,
} from '@chainsafe/webzjs-keys';

import { seedBytes } from '../lib/seed';
import { fetchLightdInfo } from './lightd';
import { CrashWatch } from './webzjs-crash';
import { AddressMismatchError, EngineStoppedError } from './types';
import type {
  Addresses,
  HistoryItem,
  NetworkStatus,
  SpendAuthority,
  Summary,
  SyncProgress,
  ZcashEngine,
} from './types';
import { balancesFrom, type RawBalance } from './webzjs-balances';
import { buildError, openError, sendError, walletError } from './webzjs-errors';
import { historyFrom, type RawHistoryEntry } from './webzjs-history';
import { addSeedAccount } from './webzjs-spendkeys';
import { accountFromSummary } from './webzjs-open';
import { chainFloor, tipCeiling, webzjsLocalStatus, webzjsNetworkStatus } from './webzjs-upgrades';

const NETWORK = 'main';
const ACCOUNT_HD_INDEX = 0;
// Notes are spendable after one confirmation, as in upstream's web wallet.
const MIN_CONFIRMATIONS_TRUSTED = 1;
const MIN_CONFIRMATIONS_UNTRUSTED = 1;
/**
 * How often a sync pass may ask the server about one transaction the wallet waits for
 * (GetStatus), in seconds; the engine's default, set explicitly (docs/engine-port.md, Decision 22).
 */
const STATUS_CHECK_SECONDS = 300;

/**
 * Builds the spending key and seed fingerprint for one signing operation.
 * The raw seed is wiped as soon as wasm has its own copies.
 */
function spendingKeys(phrase: string): { usk: UnifiedSpendingKey; fingerprint: SeedFingerprint } {
  const seed = seedBytes(phrase);
  try {
    return {
      // wasm-bindgen copies the bytes into wasm memory on each call.
      usk: new UnifiedSpendingKey(NETWORK, seed, ACCOUNT_HD_INDEX),
      fingerprint: new SeedFingerprint(seed),
    };
  } finally {
    seed.fill(0);
  }
}

/**
 * The Sapling proof generation key, needed only when Sapling notes are spent.
 * It has to come from the wallet module's own key classes; if this build does
 * not export them, proving falls back to Orchard/transparent-only spends.
 */
type WalletUskConstructor = new (
  network: string,
  seed: Uint8Array,
  hdIndex: number,
) => { to_sapling_proof_generation_key(): ProofGenerationKey; free(): void };

function saplingProofKey(phrase: string): ProofGenerationKey | undefined {
  // Feature-detected: the generated typings do not promise this export.
  const WalletUsk = (walletModule as unknown as { UnifiedSpendingKey?: WalletUskConstructor }).UnifiedSpendingKey;
  if (!WalletUsk) return undefined;
  const seed = seedBytes(phrase);
  try {
    const usk = new WalletUsk(NETWORK, seed, ACCOUNT_HD_INDEX);
    const key = usk.to_sapling_proof_generation_key();
    usk.free();
    return key;
  } finally {
    seed.fill(0);
  }
}

export class WebzjsEngine implements ZcashEngine {
  // The vendored WebZjs (zcash_client_backend 0.25, patches/webzjs/0003-0004) scans,
  // reports and spends the NU6.3 Ironwood pool; summary() refuses a build that does
  // not report it (see ./webzjs-upgrades.ts for the network upgrades it knows).
  readonly ironwood = true;
  private serverUrl = '';
  /** Notices a trap of the engine's WebAssembly (./webzjs-crash.ts); every call fails from then on. */
  private crash = new CrashWatch(typeof window === 'undefined' ? null : window);
  private wallet: WebWallet | null = null;
  // A throwaway wallet for chain queries before the real one is unlocked.
  private probe: WebWallet | null = null;
  /** setHistoryEnhancement(): not saved by WebZjs, so given to every WebWallet this adapter makes. */
  private historyEnhancement = true;

  async init(serverUrl: string): Promise<void> {
    this.serverUrl = serverUrl;
    await initWalletWasm();
    await initKeysWasm();
    await initThreadPool(Math.max(2, navigator.hardwareConcurrency || 4));
    this.probe = this.newWallet(null);
  }

  private newWallet(db: Uint8Array | null): WebWallet {
    const wallet = new WebWallet(
      NETWORK,
      this.serverUrl,
      MIN_CONFIRMATIONS_TRUSTED,
      MIN_CONFIRMATIONS_UNTRUSTED,
      db ?? undefined,
    );
    // Neither is saved with the wallet (patches/webzjs/0004, round 6): set after every new WebWallet.
    wallet.set_history_enhancement(this.historyEnhancement);
    wallet.set_status_check_seconds(STATUS_CHECK_SECONDS);
    return wallet;
  }

  setHistoryEnhancement(enabled: boolean): void {
    this.historyEnhancement = enabled;
    this.wallet?.set_history_enhancement(enabled);
    this.probe?.set_history_enhancement(enabled);
  }

  private get chain(): WebWallet {
    this.crash.check();
    const wallet = this.wallet ?? this.probe;
    if (!wallet) throw new Error('engine not initialized');
    return wallet;
  }

  private get open_(): WebWallet {
    this.crash.check();
    if (!this.wallet) throw new Error('wallet not open');
    return this.wallet;
  }

  /** `call()`, failing with EngineStoppedError instead of never settling if the engine traps meanwhile. */
  private guarded<T>(call: () => Promise<T>): Promise<T> {
    try {
      return this.crash.guard(call());
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /**
   * guarded(), for the calls that read or write the wallet's data: an error the engine marks
   * with a code is thrown as what it means for Celari (./webzjs-errors.ts walletError: a wallet
   * that needs a repair rescan, an address that is not the wallet's own).
   */
  private data<T>(call: () => Promise<T>): Promise<T> {
    return this.guarded(call).catch((e) => {
      throw walletError(e);
    });
  }

  onStopped(listener: (error: EngineStoppedError) => void): void {
    this.crash.onStopped(listener);
  }

  async latestHeight(): Promise<number> {
    return Number(await this.guarded(() => this.chain.get_latest_block()));
  }

  /** WebZjs has no call for this, so it goes to the server directly (./lightd.ts). */
  async networkStatus(): Promise<NetworkStatus> {
    if (!this.serverUrl) throw new Error('engine not initialized');
    return webzjsNetworkStatus(await fetchLightdInfo(this.serverUrl), new Date());
  }

  localNetworkStatus(): NetworkStatus | null {
    return webzjsLocalStatus(new Date());
  }

  async isValidViewingKey(ufvk: string): Promise<boolean> {
    try {
      new UnifiedFullViewingKey(NETWORK, ufvk.trim()).free();
      return true;
    } catch {
      return false;
    }
  }

  async viewingKey(phrase: string): Promise<string> {
    const { usk, fingerprint } = spendingKeys(phrase);
    fingerprint.free();
    const ufvk = usk.to_unified_full_viewing_key();
    usk.free();
    const encoded = ufvk.encode(NETWORK);
    ufvk.free();
    return encoded;
  }

  async open(db: Uint8Array | null): Promise<number | null> {
    try {
      this.wallet = this.newWallet(db);
    } catch (e) {
      throw walletError(openError(e));
    }
    // No summary before a pass has set the chain tip (zcash_client_sqlite's rule), so
    // a database saved before its first pass ended names no account here; nor does one whose
    // summary fails (audit 2026-11-14, M3: the controller then takes the account from the
    // metadata). Guarded, like every other call: a trap while it runs fails it at once.
    const wallet = this.wallet;
    return accountFromSummary(() => this.guarded(() => wallet.get_wallet_summary()));
  }

  /**
   * The open wallet's accounts with their viewing keys (ZcashEngine.accountViewingKeys), from the
   * glue's get_account_ufvks (patches/webzjs/0005), which reads the account table only: it
   * answers before the first pass too. Not feature-detected: a vendor/ built without it must
   * fail the unlock, not skip the comparison (audit 2026-11-14, M1.2).
   */
  async accountViewingKeys(): Promise<{ id: number; ufvk: string }[]> {
    const accounts = await this.guarded(() => this.open_.get_account_ufvks());
    return accounts.map(([id, ufvk]) => ({ id, ufvk }));
  }

  /**
   * The repair rescan (ZcashEngine.repair), the glue's reset_for_rescan (patches/webzjs/0005).
   * The glue never waits for the database: while a pass or a spend holds it the call rejects
   * (`code` "WalletBusy") and nothing is changed.
   */
  async repair(): Promise<{ rescanFrom: number }> {
    const reset = await this.guarded(() => this.open_.reset_for_rescan());
    return { rescanFrom: reset.rescanFrom };
  }

  /**
   * The account of the seed phrase, added from its viewing key and the seed's fingerprint,
   * which the keys module derives (./webzjs-spendkeys.ts; audit 2026-11-14, L11.1): the phrase
   * does not enter the wallet module, the one that talks to the server. The account stored is
   * the one `create_account(…, phrase, …)` stored, byte for byte (patches/webzjs/0006).
   */
  async addSeedAccount(phrase: string, birthday: number): Promise<number> {
    const wallet = this.open_;
    return addSeedAccount(
      { UnifiedSpendingKey, SeedFingerprint },
      {
        fingerprintFromBytes: (bytes) => WalletSeedFingerprint.from_bytes(bytes),
        // create_account_ufvk takes the fingerprint object over and frees it.
        createAccountUfvk: (name, ufvk, fingerprint, hdIndex, height) =>
          wallet.create_account_ufvk(name, ufvk, fingerprint, hdIndex, height),
      },
      { name: 'Celari', network: NETWORK, seed: seedBytes(phrase), hdIndex: ACCOUNT_HD_INDEX, birthday },
    );
  }

  addViewAccount(ufvk: string, birthday: number): Promise<number> {
    return this.open_.create_account_view_ufvk('Celari (izleme)', ufvk.trim(), birthday);
  }

  async exportDb(): Promise<Uint8Array> {
    return new Uint8Array(await this.guarded(() => this.open_.db_to_bytes()));
  }

  /**
   * Tells the engine the highest block the device's clock allows the chain right now
   * (./webzjs-upgrades.ts tipCeiling; audit 2026-11-14, M2), before every pass and every spend:
   * the engine does not raise the wallet's tip above it, and builds and sends nothing while a
   * tip is above it. Not saved by WebZjs, and it moves with the clock.
   *
   * With it the chain floor (chainFloor, the lowest the chain can be at by the clock): an earlier
   * payment shown as expired whose expiry height is above the floor may still be mined, and the
   * engine has every new payment spend something of it so that at most one of the two is mined
   * (patches/webzjs/0008; code "EarlierSendUnresolved" where it cannot).
   */
  private setTipCeiling(wallet: WebWallet): void {
    const now = new Date();
    wallet.set_tip_ceiling(tipCeiling(now));
    wallet.set_chain_floor(chainFloor(now));
  }

  sync(): Promise<void> {
    return this.data(() => {
      const wallet = this.open_;
      this.setTipCeiling(wallet);
      return wallet.sync();
    });
  }

  /**
   * WebZjs holds its database write lock for a whole pass, so
   * get_wallet_summary() only answers once the pass ends. sync_progress()
   * (patches/webzjs/0001-sync-progress.patch) reads counters the pass updates
   * and answers at once. Feature-detected, so a vendor/ built without the
   * patch still works, just without a percentage.
   */
  async syncProgress(): Promise<SyncProgress | null> {
    const wallet: { sync_progress?: WebWallet['sync_progress'] } = this.open_;
    if (typeof wallet.sync_progress !== 'function') return null;
    const p = wallet.sync_progress();
    const progress: SyncProgress = {
      running: p.running,
      visited: p.visited,
      scanned: p.scanned,
      downloaded: p.downloaded,
      // patches/webzjs/0004 (round 6): the scan queue as the wallet database reported it at
      // its last write, also between passes and right after opening, and whether the last
      // pass ended at its time budget with blocks left (docs/engine-port.md, Decision 21).
      queue: { unscanned: p.unscanned_blocks, walletTip: p.wallet_tip, visitedAtReport: p.unscanned_visited },
      endedEarly: p.ended_early,
      // patches/webzjs/0006: blocks of the server's tip above what the device's clock allows.
      tipDeferred: p.tip_deferred,
    };
    p.free();
    return progress;
  }

  async summary(account: number): Promise<Summary | null> {
    const summary: WalletSummary | undefined = await this.data(() => this.open_.get_wallet_summary());
    if (!summary) return null;
    const entry = (summary.account_balances as [number, RawBalance][]).find(([id]) => id === account);
    const b = entry?.[1];
    const { chain_tip_height: tipHeight, fully_scanned_height: scannedHeight } = summary;
    summary.free();
    return { tipHeight, scannedHeight, balances: balancesFrom(b) };
  }

  async addresses(account: number): Promise<Addresses> {
    // The engine hands out an address only if the account's viewing key derives it
    // (AddressMismatchError otherwise: audit 2026-11-14, M1).
    const unified = await this.data(() => this.open_.get_current_address(account));
    let transparent: string | null = null;
    try {
      transparent = await this.data(() => this.open_.get_current_address_transparent(account));
    } catch (e) {
      if (e instanceof AddressMismatchError || e instanceof EngineStoppedError) throw e;
      // Viewing keys without a transparent component have no t-address.
    }
    return { unified, transparent };
  }

  nextShieldedAddress(account: number): Promise<string> {
    // Waits for the database write lock, which a sync pass holds until it ends.
    return this.data(() => this.open_.get_next_shielded_address(account));
  }

  async history(account: number, limit: number): Promise<HistoryItem[]> {
    const response = await this.guarded(() => this.open_.get_transaction_history(account, limit, 0));
    const entries = (response.transactions ?? []) as RawHistoryEntry[];
    response.free();
    return historyFrom(entries);
  }

  async send(account: number, to: string, zats: bigint, auth: SpendAuthority, memo?: string): Promise<void> {
    auth.onStage?.('building');
    // pczt_create takes the memo as a 4th argument only with
    // patches/webzjs/0002-memo.patch; an unpatched build would silently drop it.
    if (memo && this.open_.pczt_create.length < 4) throw new Error('this WebZjs build cannot attach a memo');
    // ZIP 302 reads trailing NULs as padding, so the recipient would see the memo cut short.
    if (memo?.includes('\u0000')) throw new Error('a memo cannot contain NUL characters');
    // WebZjs encodes the memo and rejects one that is too long or goes to a
    // transparent or TEX address, before it touches the network.
    // A refusal (UpgradePending, a balance that does not cover the payment) means nothing was built.
    this.setTipCeiling(this.open_);
    const pczt = await this.guarded(() => this.open_.pczt_create(account, to.trim(), zats, memo || undefined)).catch((e) => {
      throw buildError(e);
    });
    await this.signProveSend(pczt, auth);
  }

  async rebroadcast(txid: string): Promise<void> {
    // History shows a txid in display order (TxId::to_string); TxId::from_bytes takes the
    // internal order, the reverse.
    if (!/^[0-9a-f]{64}$/i.test(txid)) throw new Error(`not a txid: ${txid}`);
    const bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) bytes[31 - i] = parseInt(txid.slice(2 * i, 2 * i + 2), 16);
    await this.guarded(() => this.open_.send_authorized_transactions(bytes));
  }

  async shield(account: number, auth: SpendAuthority): Promise<void> {
    auth.onStage?.('building');
    this.setTipCeiling(this.open_);
    const pczt = await this.guarded(() => this.open_.pczt_shield(account)).catch((e) => {
      throw buildError(e);
    });
    await this.signProveSend(pczt, auth);
  }

  private async signProveSend(pczt: WalletPczt, auth: SpendAuthority): Promise<void> {
    auth.onStage?.('signing');
    const { usk, fingerprint } = spendingKeys(auth.phrase);
    // pczt_sign takes ownership of the key objects and frees them.
    const signed = await this.guarded(() => pczt_sign(NETWORK, KeysPczt.from_bytes(pczt.serialize()), usk, fingerprint));
    pczt.free();

    auth.onStage?.('proving');
    const proved = await this.guarded(() =>
      this.open_.pczt_prove(WalletPczt.from_bytes(signed.serialize()), saplingProofKey(auth.phrase)),
    );
    signed.free();

    try {
      await auth.beforeBroadcast();
    } catch (e) {
      proved.free();
      throw e;
    }
    auth.onStage?.('broadcasting');
    // The refusals (UpgradePending, PcztWrongBranch, PcztExpired, PcztExpiryTooFar, TipAboveClock)
    // are raised before the transaction is stored or broadcast (SpendRefusedError: nothing was
    // sent); after any other error it may be out.
    this.setTipCeiling(this.open_);
    await this.guarded(() => this.open_.pczt_send(proved)).catch((e) => {
      throw sendError(e);
    });
  }
}
