// Declarations for the subset of the WebZjs API that Celari uses, so the app
// type-checks before the wasm packages are built. They mirror the typings that
// wasm-bindgen generates into vendor/; `npm run typecheck:vendor` checks the
// adapter against the real ones and fails on any drift.

declare module '@chainsafe/webzjs-wallet' {
  export default function init(moduleOrPath?: unknown): Promise<unknown>;
  export function initThreadPool(numThreads: number): Promise<unknown>;

  export class Pczt {
    free(): void;
    serialize(): Uint8Array;
    static from_bytes(bytes: Uint8Array): Pczt;
  }

  export class ProofGenerationKey {
    free(): void;
  }

  /** The wallet module's own copy of the class (objects do not cross wasm modules). */
  export class SeedFingerprint {
    free(): void;
    static from_bytes(bytes: Uint8Array): SeedFingerprint;
  }

  export class WalletSummary {
    free(): void;
    readonly account_balances: any;
    chain_tip_height: number;
    fully_scanned_height: number;
  }

  /** From patches/webzjs/0001-sync-progress.patch; the per-pool counts and the rest from 0004. */
  export class SyncProgress {
    free(): void;
    running: boolean;
    downloaded: number;
    visited: number;
    revisited: number;
    scanned: number;
    scanned_to: number;
    sapling_outputs: number;
    orchard_actions: number;
    ironwood_actions: number;
    ironwood_tree_start: number;
    ironwood_tree_end: number;
    /** The pass ended at its time budget with blocks left (round 3; exactly then since round 6). */
    ended_early: boolean;
    /** Round 6: blocks of the scan queue up to `wallet_tip`, at the database's last write. */
    unscanned_blocks: number;
    /** Round 6: the wallet's chain tip; birthday - 1 before a new account's first pass. */
    wallet_tip: number;
    /** Round 6: the pass's `visited` when `unscanned_blocks` was reported. */
    unscanned_visited: number;
    data_requests: number;
    data_requests_served: number;
    data_requests_failed: number;
    data_requests_skipped: number;
    batch_blocks: number;
    /** patches/webzjs/0006 (audit 2026-11-14, M2): blocks of the server's tip left out above the tip ceiling. */
    tip_deferred: number;
  }

  export class TransactionHistoryResponse {
    free(): void;
    readonly transactions: any;
    readonly total_count: number;
    readonly has_more: boolean;
  }

  export class WebWallet {
    free(): void;
    constructor(
      network: string,
      lightwalletd_url: string,
      min_confirmations_trusted: number,
      min_confirmations_untrusted: number,
      db_bytes?: Uint8Array | null,
    );
    /**
     * A seed's account from its viewing key and the seed's fingerprint (audit 2026-11-14, L11.1):
     * what `create_account(name, seed_phrase, …)` stores, without the phrase entering this
     * module. Takes the fingerprint object over.
     */
    create_account_ufvk(
      account_name: string,
      encoded_ufvk: string,
      seed_fingerprint: SeedFingerprint,
      account_hd_index: number,
      birthday_height?: number | null,
    ): Promise<number>;
    create_account_view_ufvk(
      account_name: string,
      encoded_ufvk: string,
      birthday_height?: number | null,
    ): Promise<number>;
    sync(): Promise<void>;
    // Optional here: the adapter feature-detects it (patches/webzjs/0001-sync-progress.patch).
    sync_progress?(): SyncProgress;
    /** patches/webzjs/0004 (round 6): whether passes fetch the wallet's own transactions (default true). Not saved. */
    set_history_enhancement(enabled: boolean): void;
    /** patches/webzjs/0004 (round 6): seconds between status checks of one pending transaction (default 300). Not saved. */
    set_status_check_seconds(seconds: number): void;
    /**
     * patches/webzjs/0006 (audit 2026-11-14, M2): the height the wallet's chain tip is not raised
     * above (what the device's clock allows); nothing is built or sent while a tip is above it
     * (`code` "TipAboveClock"). undefined, null or 0 removes it. Not saved.
     */
    set_tip_ceiling(height?: number | null): void;
    /**
     * patches/webzjs/0008 (audit 2026-11-14, M2): a height the real chain has surely reached by
     * the device's clock. While an earlier payment shown as expired has its expiry height above
     * it, every new payment spends something of that payment (or is refused with `code`
     * "EarlierSendUnresolved"). undefined, null or 0 removes it. Not saved.
     */
    set_chain_floor(height?: number | null): void;
    get_wallet_summary(): Promise<WalletSummary | undefined>;
    /**
     * patches/webzjs/0005 (audit 2026-11-14, M1.2): every account id with its UFVK, encoded for
     * the wallet's network; answers for a database that has not synced yet.
     */
    get_account_ufvks(): Promise<Array<[number, string]>>;
    /**
     * patches/webzjs/0005 (audit 2026-11-14, REPAIR): the opt-in repair rescan. Does not sync;
     * rejects with `code` "WalletBusy" while a pass or a payment holds the database.
     */
    reset_for_rescan(): Promise<{
      rescanFrom: number;
      droppedNotes: number;
      droppedTransparentOutputs: number;
      droppedTransactions: number;
    }>;
    db_to_bytes(): Promise<Uint8Array>;
    get_current_address(account_id: number): Promise<string>;
    get_current_address_transparent(account_id: number): Promise<string>;
    /** patches/webzjs/0004: a fresh unified address with shielded receivers only. */
    get_next_shielded_address(account_id: number): Promise<string>;
    get_transaction_history(
      account_id: number,
      limit?: number | null,
      offset?: number | null,
    ): Promise<TransactionHistoryResponse>;
    get_latest_block(): Promise<bigint>;
    // `memo` comes from patches/webzjs/0002-memo.patch.
    pczt_create(account_id: number, to_address: string, value: bigint, memo?: string | null): Promise<Pczt>;
    pczt_shield(account_id: number): Promise<Pczt>;
    pczt_prove(pczt: Pczt, sapling_proof_gen_key?: ProofGenerationKey | null): Promise<Pczt>;
    pczt_send(pczt: Pczt): Promise<void>;
    /** Sends stored transactions again; `txids` is their 32-byte ids in internal order, concatenated. */
    send_authorized_transactions(txids: Uint8Array): Promise<void>;
  }
}

declare module '@chainsafe/webzjs-keys' {
  export default function init(moduleOrPath?: unknown): Promise<unknown>;

  export class Pczt {
    free(): void;
    serialize(): Uint8Array;
    static from_bytes(bytes: Uint8Array): Pczt;
  }

  export class ProofGenerationKey {
    free(): void;
  }

  export class SeedFingerprint {
    free(): void;
    constructor(seed: Uint8Array);
    to_bytes(): Uint8Array;
  }

  export class UnifiedFullViewingKey {
    free(): void;
    constructor(network: string, encoding: string);
    encode(network: string): string;
    get_transparent_address(network: string): string | undefined;
  }

  export class UnifiedSpendingKey {
    free(): void;
    constructor(network: string, seed: Uint8Array, hd_index: number);
    to_unified_full_viewing_key(): UnifiedFullViewingKey;
    to_sapling_proof_generation_key(): ProofGenerationKey;
  }

  export function pczt_sign(
    network: string,
    pczt: Pczt,
    usk: UnifiedSpendingKey,
    seed_fp: SeedFingerprint,
  ): Promise<Pczt>;
}
