// The UI talks to the Zcash light client only through this interface. The real
// implementation wraps WebZjs (./webzjs.ts); a scripted fake (./fake.ts) backs
// UI tests in dev builds and is never bundled into production.

export interface Balances {
  orchard: bigint;
  sapling: bigint;
  /** The NU6.3 pool where new shielded value lands; 0 for an engine without it (ZcashEngine.ironwood). */
  ironwood: bigint;
  transparent: bigint;
  /**
   * Received notes and change still waiting for confirmations, transparent funds
   * included, and value held back for a transaction being built (WebZjs's
   * `locked`), in every pool.
   */
  pending: bigint;
}

export interface Summary {
  tipHeight: number;
  scannedHeight: number;
  balances: Balances;
}

export type TxType = 'received' | 'sent' | 'shielded';
export type TxStatus = 'confirmed' | 'pending' | 'expired';

export interface HistoryItem {
  txid: string;
  type: TxType;
  /** Net change for the account; negative when funds left it. */
  valueZats: bigint;
  feeZats: bigint | null;
  height: number | null;
  confirmations: number;
  status: TxStatus;
  memo: string | null;
  /** Seconds since the Unix epoch, estimated from the block height. */
  timestamp: number | null;
  /**
   * Where the wallet's own outputs went: 'sapling', 'orchard', 'ironwood',
   * 'transparent', 'mixed' (more than one) or 'unknown', as WebZjs reports it.
   * See lib/privacy.ts.
   */
  pool: string;
  /**
   * The recipient addresses the wallet recorded for the transaction's outputs to others, as tags
   * (lib/earlierPayments.ts recipientTag): what the confirm step compares a new payment's address
   * with. Empty for an entry the engine reports none for (not a payment, or a payment whose
   * outputs it does not know); absent when the engine does not report recipients at all (a WebZjs
   * build before patches/webzjs/0009; ./webzjs-history.ts).
   */
  recipientTags?: string[];
}

export interface Addresses {
  unified: string;
  transparent: string | null;
}

export type SendStage = 'building' | 'signing' | 'proving' | 'broadcasting';

export interface SpendAuthority {
  /** The wallet's seed phrase; used to sign, then dropped by the caller. */
  phrase: string;
  onStage?: (stage: SendStage) => void;
  /**
   * Awaited once the transaction is proved, before the 'broadcasting' stage
   * starts. Throwing stops the spend there: nothing has left the wallet.
   * Required, so no engine can leave out the last network check.
   */
  beforeBroadcast: () => Promise<void>;
}

/** A network upgrade the lightwalletd server announces but the chain has not reached. */
export interface UpcomingUpgrade {
  /** As the server names it, e.g. 'NU7'. */
  name: string;
  /** Its activation height. */
  height: number;
  /** Whether this engine will still build transactions the network accepts after it. */
  supported: boolean;
}

/** The consensus rules the network runs, as the engine's lightwalletd server reports them. */
export interface NetworkStatus {
  /** Consensus branch id at the server's chain tip, 8 lowercase hex digits (e.g. '37a5165b'). */
  branchId: string;
  /** The server's chain tip. */
  height: number;
  /** Whether this engine builds transactions the network accepts under these rules. */
  supported: boolean;
  /**
   * Why not, when not supported: the network runs rules the engine lacks
   * ('engine'), or the server runs older rules than the network or lags behind
   * it ('server'), so another server may do.
   */
  behind?: 'engine' | 'server';
  /** For 'engine': the upgrades the engine lacks, by name, oldest first (e.g. ['NU6.2', 'NU6.3']), when known. */
  lacks?: string[];
  /**
   * For 'server': its tip is under the height the device's clock says the chain has surely
   * reached. Either the server lags, or this device's clock is ahead (review round 8, A-2);
   * spending stays off either way.
   */
  tipBelowClock?: boolean;
  /**
   * For 'server': its tip is above the highest block the chain can have reached by the device's
   * clock (`ceiling`). Either the server reports blocks that do not exist yet, or this device's
   * clock is far behind (audit 2026-11-14, M2); spending stays off either way, and the engine
   * does not sync past the ceiling.
   */
  tipAboveClock?: boolean;
  /** The highest height the device's clock allowed the chain when this answer was judged, if the engine has one. */
  ceiling?: number;
  upcoming?: UpcomingUpgrade;
}

/**
 * Counters for the running sync pass, in blocks of that pass. Engines that keep
 * their database locked for a whole pass (WebZjs) cannot report progress
 * through summary(); these counters answer mid-pass.
 */
export interface SyncProgress {
  /** False once the pass has ended; the counts then describe that pass. */
  running: boolean;
  /** Blocks the scanner has reached (trial decryption under way or done). */
  visited: number;
  /** Blocks whose batch is scanned and committed to the wallet database. */
  scanned: number;
  /** Blocks downloaded so far (a batch counts once it has arrived in full); optional. */
  downloaded?: number;
  /**
   * What is left to scan, from the engine's scan queue: valid at any time, between passes and
   * before the first one too (unlike the counts above, which describe one pass). Optional:
   * engines that cannot tell leave it out. See ScanQueue.
   */
  queue?: ScanQueue;
  /**
   * The last pass ended at its time budget with blocks still to scan (WebZjs `ended_early`);
   * the next one can start at once.
   */
  endedEarly?: boolean;
  /**
   * Blocks of the server's chain tip the engine did not take because they lie above the height
   * the device's clock allows (WebZjs `tip_deferred`, patches/webzjs/0006; audit 2026-11-14,
   * M2). 0 with an honest server and a right clock.
   */
  tipDeferred?: number;
}

/**
 * The engine's scan queue as its database reported it at its last write (WebZjs
 * sync_progress(): `unscanned_blocks`, `wallet_tip`, `unscanned_visited`, patches/webzjs/0004).
 * The engine does not scan from the birthday upwards: it scans the newest blocks first, so
 * the fully scanned height (Summary.scannedHeight) stays near the birthday until the last
 * batch, and only the queue says how much is left.
 */
export interface ScanQueue {
  /** Blocks of the ranges still to scan, up to `walletTip`. */
  unscanned: number;
  /** The chain tip the wallet knows (set at the start of each pass); blocks above it are not in `unscanned`. */
  walletTip: number;
  /** The running pass's `visited` count when `unscanned` was reported, so blocks reached since can count. */
  visitedAtReport: number;
}

/** A memo holds at most this many bytes of UTF-8 text (ZIP 302). */
export const MEMO_MAX_BYTES = 512;

/**
 * open() refused the stored database because it is in a format this engine no
 * longer reads: written by the engine Celari shipped before (WebZjs's own
 * format). Rebuilding it from the wallet's secret and rescanning is the way on.
 */
export class OldDatabaseFormatError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('the wallet database was written by an older engine, in a format this one does not read', options);
    this.name = 'OldDatabaseFormatError';
  }
}

/**
 * open() refused the stored database because a newer engine (a later Celari)
 * wrote it, in a format version this one does not know. It must be kept as it is.
 */
export class NewerDatabaseFormatError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('the wallet database was written by a newer engine than this one', options);
    this.name = 'NewerDatabaseFormatError';
  }
}

/**
 * The engine stopped and cannot be used in this page any more: its WebAssembly trapped (it ran
 * out of memory, or hit an internal error such as a Rust panic). Calls fail with this error,
 * including one that was waiting when it happened; nothing more is saved. Reloading the page
 * starts a fresh engine from what was saved last.
 */
export class EngineStoppedError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('the wallet engine stopped (out of memory or an internal error); reload the page', options);
    this.name = 'EngineStoppedError';
  }
}

/**
 * The wallet database holds what no valid chain can give it, and the engine can repair that
 * with a rescan (audit 2026-11-14, ERR-CODES, REPAIR): `TreeConflict`, a note commitment tree
 * that conflicts with what the server reports, which fails every sync pass; `ValueOutOfRange`,
 * amounts above the money supply, which fails the summary. Thrown by sync(), summary() and
 * open(). The cure is ZcashEngine.repair(), a full rescan from the wallet's birthday: offered to
 * the user, never run on its own. `height` is the block height the engine names for the
 * problem, null when it names none (WebZjs names none today).
 *
 * The two codes do not say the same about the stored wallet (review of the audit fixes, item 3):
 * - `ValueOutOfRange` is raised by the summary of the STORED notes and outputs only. The stored
 *   wallet is the problem, whichever server is asked: a repair is the cure.
 * - `TreeConflict` is a conflict between a tree node the wallet holds and one that came in (a
 *   subtree root the server reports, or the commitments of scanned blocks). Either side can be
 *   the wrong one, and the engine's error is the same for both: a wallet an earlier server
 *   poisoned fails like this against every server until it is repaired, and a healthy wallet
 *   fails like this against a server that sends it a wrong root, with nothing stored. What
 *   tells them apart is whether the conflict stays with another server, which only the app
 *   knows: suggest another server first, and offer the repair once the same conflict has shown
 *   with a different server (or on the user's explicit choice).
 *
 * What a server merely sent and the engine refused is not this error: see ServerDataRefusedError.
 */
export class RepairableWalletError extends Error {
  readonly code: 'TreeConflict' | 'ValueOutOfRange';
  readonly height: number | null;
  constructor(code: 'TreeConflict' | 'ValueOutOfRange', height: number | null, options?: { cause?: unknown }) {
    const message = options?.cause instanceof Error ? options.cause.message : `the wallet database needs a repair rescan: ${code}`;
    super(message, options);
    this.name = 'RepairableWalletError';
    this.code = code;
    this.height = height;
  }
}

/**
 * The server sent, in this sync pass, something no valid chain contains (a note or a sum of
 * outputs above the money supply), and the engine refused it instead of storing it (the
 * engine's code `ServerDataRefused`; review of the audit fixes, item 3). Thrown by sync().
 *
 * Nothing impossible entered the stored wallet: its summary works as before. This is NOT a
 * RepairableWalletError and must never lead to a repair offer: a server can send such an answer
 * to a healthy wallet whenever it likes, and an offer to repair would let it talk the user into
 * wiping good data and rescanning against that same server. It is a failed pass; passes go on
 * failing while this server keeps sending it, and the cure is another server (the i18n key
 * `sync.serverDataRefused` says so).
 *
 * The message starts with a sentence of Celari's own that names the lightwalletd server, in
 * front of the engine's text: lib/repair.ts isServerSideError reads a failed pass's message,
 * and a failure it takes for the server's never adds up to the "stuck sync" repair offer.
 */
export class ServerDataRefusedError extends Error {
  constructor(options?: { cause?: unknown }) {
    const detail = options?.cause instanceof Error ? ` (${options.cause.message})` : '';
    super(
      `the lightwalletd server sent data that no valid Zcash chain contains; it was refused, not stored${detail}`,
      options,
    );
    this.name = 'ServerDataRefusedError';
  }
}

/**
 * The engine refused to hand out a receive address: the one the wallet database holds is not an
 * address of the account's own viewing key (audit 2026-11-14, M1). Something other than this
 * wallet wrote the stored data; funds sent to that address would not be the wallet's. Thrown by
 * addresses() and nextShieldedAddress(). The controller refuses to unlock such a database
 * (WalletMismatchError).
 */
export class AddressMismatchError extends Error {
  constructor(options?: { cause?: unknown }) {
    const message =
      options?.cause instanceof Error ? options.cause.message : "the wallet database holds an address that is not the wallet's own";
    super(message, options);
    this.name = 'AddressMismatchError';
  }
}

/** Why the engine refused a spend (SpendRefusedError). */
export type SpendRefusal =
  /** The spendable balance does not cover the payment: `requiredZats` (fee included) against `availableZats`. */
  | { reason: 'insufficientFunds'; requiredZats: bigint; availableZats: bigint }
  /**
   * Paying this amount takes so many notes that the transaction would be larger than nodes relay
   * (320,000 bytes since NU8, ZIP 273: about 100 notes). The same amount is refused every time; a
   * smaller one needs fewer notes.
   */
  | { reason: 'tooLarge' }
  /**
   * The address carries an expiry (ZIP 316 Revision 2, `zu1…` and `tu1…`) that has passed, or
   * that comes before this payment itself would expire. Only a new address helps.
   */
  | { reason: 'addressExpired' }
  /**
   * A network upgrade (`upgrade`, e.g. 'NU7') activates at `activationHeight` (null where the
   * engine did not say). `blocksLeft` is the engine's `activation_height - target`, where the
   * target is the height the refused transaction was for, the wallet's tip + 1: the activation
   * block is `blocksLeft + 1` blocks above the tip (0: it is the next block). No
   * transaction is built or sent from 10 blocks before it until its first block is mined
   * (11 blocks, about 14 minutes), so that none is made for rules that end before it is mined.
   */
  | { reason: 'upgradePending'; activationHeight: number | null; blocksLeft: number | null; upgrade: string | null }
  /** Built under the rules of the network before an upgrade that has activated since; build it again. */
  | { reason: 'wrongBranch' }
  /** It would expire before it could be mined; build it again. */
  | { reason: 'expired' }
  // The refusals of audit 2026-11-14, M2 (patches/webzjs/0006). A wallet's chain tip is what a
  // server says, and a transaction built on a tip far above the real chain's looks expired to
  // the wallet while the network can still mine it.
  /** The wallet holds blocks the server does not have: its tip stays above the server's. Another server, or a repair. */
  | { reason: 'walletTipAhead' }
  /**
   * The wallet has not scanned up to its chain tip, also after the catch-up pass the engine runs
   * before a build (the engine's `TipNotScanned`, patches/webzjs/0007). Nothing is built on a tip
   * that is only a height the server named. An honest wallet meets this while it syncs (a long
   * restore, a pass that ended at its time budget) and can spend once the sync has caught up: so
   * it is said as "still syncing", not as a fault. A wallet that stays here is being named blocks
   * its server does not deliver: another server.
   */
  | { reason: 'stillSyncing' }
  /** A chain tip above what the device's clock allows: the clock is behind, or the server reports blocks that do not exist yet. */
  | { reason: 'tipAboveClock' }
  /** The newest blocks' times cannot be a real chain's by the device's clock: the clock is wrong, or the server made them up. */
  | { reason: 'tipTimeImplausible' }
  /** It was built on a chain tip far above the network's (its expiry height says so); build it again. */
  | { reason: 'expiryTooFar' }
  /** The server did not answer the last question before the send (audit 2026-11-14, INFO-1); try again or another server. */
  | { reason: 'serverNotAnswering' }
  /**
   * An earlier payment that was not confirmed may still be mined (its wait is over: it shows as
   * expired, or as pending while the chain is below its expiry height), and this payment cannot
   * spend any of its funds right now (patches/webzjs/0008, the engine's `EarlierSendUnresolved`):
   * every payment after it must, so that the two can never both be mined. Not `blocked`: its
   * funds are taken by a payment that is not confirmed yet, or still by the earlier payment
   * itself until the chain passes its expiry height (try again in a few minutes), or too few for
   * this amount (a smaller amount). `blocked`: none of its funds can be spent and none will be
   * (another device or the server spent them), and payments are refused until about `resumesAt`
   * (ms; an estimate from the clock floor's inverse for `expiryHeight`, the height up to which
   * the earlier payment can be mined).
   */
  | { reason: 'earlierSendUnresolved'; blocked: boolean; expiryHeight: number | null; resumesAt: number | null }
  /**
   * Not the engine's: the wallet's core refuses the payment because its earlier payments to the
   * same recipient are no longer what the confirm step showed (an entry came or went, or one
   * changed state, e.g. from expired to confirmed), checked right before the payment is built
   * and again right before it is broadcast (lib/earlierPayments.ts). The user looks at them
   * again and confirms again.
   */
  | { reason: 'earlierPaymentsChanged' };

/**
 * The engine refused a spend before storing or broadcasting anything: nothing left the
 * wallet and none of its funds is spent or held back, whichever stage the spend had reached
 * (WebZjs checks the branch and the expiry in pczt_send, before it stores the transaction).
 * Trying again builds a new transaction. The wallet's core raises it too, with the same
 * guarantee, for `earlierPaymentsChanged`.
 */
export class SpendRefusedError extends Error {
  readonly refusal: SpendRefusal;
  constructor(refusal: SpendRefusal, options?: { cause?: unknown }) {
    const message = options?.cause instanceof Error ? options.cause.message : `the engine refused the spend: ${refusal.reason}`;
    super(message, options);
    this.name = 'SpendRefusedError';
    this.refusal = refusal;
  }
}

export interface ZcashEngine {
  /** Loads the wasm runtime and connects to the lightwalletd proxy. Call once per page. */
  init(serverUrl: string): Promise<void>;
  latestHeight(): Promise<number>;
  /**
   * Asks the server which consensus rules the network runs and says whether
   * this engine supports them; only the engine knows which it supports.
   * Throws if the server does not answer.
   */
  networkStatus(): Promise<NetworkStatus>;
  /**
   * What the engine knows about the network without a server, e.g. that an
   * upgrade it lacks is surely active by now. Optional; null if it cannot tell.
   */
  localNetworkStatus?(): NetworkStatus | null;
  /** Whether the engine sees and spends the NU6.3 Ironwood pool. */
  readonly ironwood: boolean;
  isValidViewingKey(ufvk: string): Promise<boolean>;
  viewingKey(phrase: string): Promise<string>;

  /**
   * Opens the wallet database (or a fresh one) and returns the first account id,
   * or null if the engine cannot name one yet (WebZjs gives no summary, and so no
   * account list, before a pass has set the chain tip). Also null when the database opened
   * but its summary failed (audit 2026-11-14, M3): summary() will fail again, and the caller
   * takes the account from its own records. Throws
   * OldDatabaseFormatError or NewerDatabaseFormatError for a database in another
   * format; any other error means the database could not be read.
   */
  open(db: Uint8Array | null): Promise<number | null>;
  /**
   * The repair rescan for a RepairableWalletError (audit 2026-11-14, REPAIR): the open wallet
   * forgets what it learned from the chain (and the amounts no chain holds) and queues every
   * block from `rescanFrom`, its birthday, for scanning again; accounts, addresses, memos and
   * the wallet's own sends stay. Only ever called because the user accepted it; open() and
   * sync() never call it. It does not sync: the next sync() pass does the scanning, and until
   * then summary() answers null. Rejects, changing nothing, while a pass or a spend is using
   * the database. Optional: engines that cannot repair leave it out.
   */
  repair?(): Promise<{ rescanFrom: number }>;
  /**
   * Every account of the open wallet database with its unified full viewing key, encoded for the
   * wallet's network. Unlocking compares them with the viewing key of the secret the vault
   * opened, so a database another wallet wrote is refused (audit 2026-11-14, M1.2). Optional:
   * with an engine that leaves it out nothing is compared. WebZjs answers (patches/webzjs/0005),
   * also for a database that has not synced yet.
   */
  accountViewingKeys?(): Promise<{ id: number; ufvk: string }[]>;
  addSeedAccount(phrase: string, birthday: number): Promise<number>;
  addViewAccount(ufvk: string, birthday: number): Promise<number>;
  exportDb(): Promise<Uint8Array>;

  /**
   * One sync pass. Throws RepairableWalletError when the wallet's data needs a repair (see
   * repair()), and ServerDataRefusedError when the server's answer was refused with nothing
   * stored (another server, never a repair).
   */
  sync(): Promise<void>;
  /**
   * Whether sync passes fetch the wallet's own transactions in full from the server
   * ("history enhancement"): memos, and after a restore the recipients and fees of past sends.
   * The server then learns which transactions are the wallet's. Applies to the open wallet
   * and to every wallet opened later in this page; nothing is lost while it is off (the
   * requests wait and are served once it is on again). Optional: an engine that always
   * fetches them leaves it out. Default on.
   */
  setHistoryEnhancement?(enabled: boolean): void;
  /**
   * Calls `listener` once if the engine stops (EngineStoppedError), whether or not a call was
   * running then. Optional: engines that cannot stop leave it out.
   */
  onStopped?(listener: (error: EngineStoppedError) => void): void;
  /**
   * Progress of the running pass, readable while sync() runs, and of the last one after it
   * ended (`running` false); the scan queue (SyncProgress.queue) at any time. Optional:
   * engines that cannot tell leave it out.
   */
  syncProgress?(): Promise<SyncProgress | null>;
  /** Null before a pass has set the chain tip (also after repair()). Throws RepairableWalletError for amounts no chain holds. */
  summary(account: number): Promise<Summary | null>;
  /**
   * The account's current addresses. Throws AddressMismatchError when the stored address is not
   * one the account's viewing key derives (audit 2026-11-14, M1); nextShieldedAddress() too.
   */
  addresses(account: number): Promise<Addresses>;
  /**
   * A unified address with shielded receivers only (Orchard, which also receives
   * Ironwood funds, and Sapling), never handed out before. The engine records it, so
   * funds sent to it, and to every earlier one, are the account's; `addresses()` is
   * unaffected. WebZjs answers once a running sync pass lets go of the database.
   */
  nextShieldedAddress(account: number): Promise<string>;
  history(account: number, limit: number): Promise<HistoryItem[]>;

  /**
   * Builds, signs, proves and broadcasts a payment. `memo` is UTF-8 text for
   * the recipient, at most MEMO_MAX_BYTES bytes; only shielded recipients can
   * receive one, so a memo to a transparent or TEX address is rejected before
   * anything is built. An empty or missing memo sends none.
   */
  send(account: number, to: string, zats: bigint, auth: SpendAuthority, memo?: string): Promise<void>;
  shield(account: number, auth: SpendAuthority): Promise<void>;
  /**
   * Sends a transaction the wallet stored (`txid` as History shows it) to the network again,
   * byte for byte. WebZjs stores a spend before it broadcasts it once, and nothing sends it
   * again: after a failed broadcast or a mempool drop its notes stay spent until it expires,
   * which for a ZIP 318 canonical crossing from Orchard is weeks (review round 7, ES-1). The
   * node's answer for one it already has, or can no longer accept, is an error, and is only
   * logged by the caller. Optional: engines without it never resend.
   */
  rebroadcast?(txid: string): Promise<void>;
}

/** Spendable shielded value: Sapling + Orchard + Ironwood. */
export const shieldedTotal = (b: Balances) => b.sapling + b.orchard + b.ironwood;
export const grandTotal = (b: Balances) => shieldedTotal(b) + b.transparent + b.pending;

/** WebZjs refuses to shield less than this (see SHIELDING_THRESHOLD upstream). */
export const SHIELDING_THRESHOLD_ZATS = 100_000n;
/** What ZIP 317 charges per logical action: 1,000 zats since mainnet height 3,590,000 (ZIP 2009), 5,000 before. */
export const MARGINAL_FEE_ZATS = 1_000n;
/** ZIP-317 fee for the common two-action transaction; the real fee can be higher. */
export const TYPICAL_FEE_ZATS = 2n * MARGINAL_FEE_ZATS;
/**
 * The least transparent balance Celari offers to shield: WebZjs's threshold, which it compares
 * with the inputs and pays the fee from. Before, Celari asked for the fee on top (0.0011 ZEC), and
 * a balance of exactly 0.001 ZEC, which the engine shields, showed no Shield button.
 */
export const SHIELD_MIN_ZATS = SHIELDING_THRESHOLD_ZATS;
/**
 * The least fee a shielding costs (ZIP 317): one transparent input and the Ironwood bundle's two
 * actions, 3 logical actions; one more for each further input.
 */
export const SHIELD_FEE_MIN_ZATS = 3n * MARGINAL_FEE_ZATS;
