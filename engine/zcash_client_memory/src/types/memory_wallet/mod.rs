//! The in-memory wallet database.
//!
//! The data model follows the tables of zcash_client_sqlite 0.23 (see each type's module
//! for the table it mirrors), because zcash_client_backend 0.25's low-level traits
//! (`data_api::ll`) are shaped around those tables and their upsert rules. Upstream logic
//! (`data_api::ll::wallet::{put_blocks, store_decrypted_tx, ..}`) drives every write; this
//! module only stores rows.

use std::collections::BTreeMap;
use std::sync::Arc;

use shardtree::{ShardTree, store::memory::MemoryShardStore};
use zcash_client_backend::data_api::{
    AccountBirthday, AccountSource, SAPLING_SHARD_HEIGHT,
    anchor_retention::AnchorRetentionInterval,
};
use zcash_keys::keys::UnifiedFullViewingKey;
use zcash_protocol::{
    ShieldedPool,
    consensus::{self, BlockHeight},
    value::Zatoshis,
};

#[cfg(feature = "orchard")]
use zcash_client_backend::data_api::ORCHARD_SHARD_HEIGHT;

#[cfg(feature = "transparent-inputs")]
use zcash_keys::keys::transparent::gap_limits::GapLimits;

use crate::error::Error;
use crate::types::{
    address::AddressTable,
    data_requests::TxRetrievalQueue,
    locks::OutputLocks,
    nullifier::SpendMaps,
    scanning::ScanQueue,
    transparent::TransparentOutputs,
    *,
};

#[cfg(feature = "transparent-inputs")]
use crate::types::data_requests::TransparentSpendSearchQueue;

/// The Sapling note commitment tree.
pub(crate) type SaplingTree = ShardTree<
    MemoryShardStore<sapling::Node, BlockHeight>,
    { sapling::NOTE_COMMITMENT_TREE_DEPTH },
    SAPLING_SHARD_HEIGHT,
>;

/// The Orchard note commitment tree; the Ironwood tree has the same shape.
#[cfg(feature = "orchard")]
pub(crate) type OrchardTree = ShardTree<
    MemoryShardStore<orchard::tree::MerkleHashOrchard, BlockHeight>,
    { ORCHARD_SHARD_HEIGHT * 2 },
    ORCHARD_SHARD_HEIGHT,
>;

/// A completed subtree of a note commitment tree, as reported by the light wallet server
/// (`GetSubtreeRoots`): its root and the height of the block that completed it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct SubtreeInfo<H> {
    pub(crate) root: H,
    pub(crate) end_height: BlockHeight,
}

/// The note commitment tree of one pool, with the subtree roots the server reported.
#[derive(Debug)]
pub(crate) struct PoolTree<T, H> {
    pub(crate) tree: T,
    /// `{pool}_tree_shards.(subtree_end_height, root_hash)`, keyed by shard index.
    pub(crate) subtrees: BTreeMap<u64, SubtreeInfo<H>>,
}

impl<T, H> PoolTree<T, H> {
    pub(crate) fn new(tree: T) -> Self {
        Self {
            tree,
            subtrees: BTreeMap::new(),
        }
    }

    /// The height of the block that completed the subtree with the given index, if known.
    pub(crate) fn subtree_end_height(&self, index: u64) -> Option<BlockHeight> {
        self.subtrees.get(&index).map(|s| s.end_height)
    }
}

/// What the scan queue holds for scanning ([`MemoryWalletDb::scan_queue_size`]).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ScanQueueSize {
    /// Blocks still to scan: the lengths of the ranges `WalletRead::suggest_scan_ranges`
    /// returns, summed, up to `chain_tip` (no range ends above it: the chain tip is the end of
    /// the highest queued range).
    pub unscanned_blocks: u32,
    /// The wallet's view of the chain tip (`WalletRead::chain_height`), which bounds
    /// `unscanned_blocks`: the tip the last `update_chain_tip` set; for an account no sync has
    /// reached yet, its birthday - 1 (the end of the ignored range below it). `None` while no
    /// range is queued (no account).
    pub chain_tip: Option<BlockHeight>,
    /// Blocks of the server's chain tip that the last `update_chain_tip` did not take, because
    /// they lie above the wallet's tip ceiling ([`MemoryWalletDb::set_tip_ceiling`]); 0 without
    /// a ceiling or with a tip at or below it. They are neither queued nor in
    /// `unscanned_blocks`. Not wallet data: 0 in a decoded wallet until its next tip update.
    pub tip_deferred: u32,
}

/// Told [`ScanQueueSize`] after every write that may change the scan queue
/// ([`MemoryWalletDb::set_scan_queue_observer`]).
pub type ScanQueueObserver = Arc<dyn Fn(ScanQueueSize) + Send + Sync>;

/// The wallet's [`ScanQueueObserver`], if any. Not wallet data: neither encoded nor copied
/// into a decoded wallet.
#[derive(Clone, Default)]
pub(crate) struct ObserverSlot(pub(crate) Option<ScanQueueObserver>);

impl std::fmt::Debug for ObserverSlot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(if self.0.is_some() { "ScanQueueObserver(set)" } else { "ScanQueueObserver(none)" })
    }
}

/// The wall clock a wallet reads for the expiry rule of the transactions it built
/// ([`MemoryWalletDb::set_wall_clock`]).
pub type WallClock = Arc<dyn Fn() -> time::OffsetDateTime + Send + Sync>;

/// The wallet's [`WallClock`], if any. Not wallet data: neither encoded nor copied into a
/// decoded wallet.
#[derive(Clone, Default)]
pub(crate) struct ClockSlot(pub(crate) Option<WallClock>);

impl std::fmt::Debug for ClockSlot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(if self.0.is_some() { "WallClock(set)" } else { "WallClock(none)" })
    }
}

/// Why [`MemoryWalletDb::implausible_tip_time`] does not believe the wallet's highest scanned
/// blocks: no transaction should be built on them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ImplausibleTipTime {
    /// The highest scanned block.
    pub tip: BlockHeight,
    /// Its time (seconds since the Unix epoch), as the server gave it.
    pub tip_time: u32,
    /// The clock's time, in the same unit.
    pub now: u64,
    /// The heights from a scanned block up to `tip` that came too fast (the blocks between
    /// the two scanned or not), and the seconds between the first and the last of them; both
    /// 0 when the tip's time alone is too far ahead of `now`.
    pub blocks: u32,
    pub span_secs: u32,
}

/// Why no transaction should be built on the wallet's chain tip
/// ([`MemoryWalletDb::unbuildable_tip`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnbuildableTip {
    /// The wallet has not scanned up to its chain tip: `scanned_to` is its highest scanned
    /// block (`None`: it has scanned nothing), below `chain_tip`. The tip is then only a
    /// height a server named (`update_chain_tip` takes it before any block of it arrives),
    /// and nothing the wallet holds says anything about it. An honest wallet is in this state
    /// while it syncs, and leaves it by scanning.
    NotScanned {
        chain_tip: BlockHeight,
        scanned_to: Option<BlockHeight>,
    },
    /// The wallet has scanned up to its chain tip, and the block times it holds cannot be a
    /// real chain's ([`MemoryWalletDb::implausible_tip_time`]).
    ImplausibleTime(ImplausibleTipTime),
}

/// A chain tip whose block time is more than this many seconds after the clock's is not
/// built on ([`MemoryWalletDb::implausible_tip_time`]): the consensus rule for a block's time
/// (zcashd and zebrad refuse one more than two hours ahead of their clock).
pub const TIP_TIME_AHEAD_SECS: u64 = 2 * 60 * 60;

/// The fewest heights between a scanned block and the highest one for their times to be
/// compared with the target spacing ([`MemoryWalletDb::implausible_tip_time`]). Block times
/// scatter (each block is found at random, on average at the target spacing): two honest
/// blocks are less than half the target apart four times in ten, 100 in a row about once in
/// ten thousand million.
pub const TIP_SPAN_MIN_BLOCKS: u32 = 100;

/// The main in-memory wallet database. Implements all the traits needed to be used as a
/// zcash_client_backend wallet backend.
#[derive(Debug)]
pub struct MemoryWalletDb<P: consensus::Parameters> {
    /// Zcash network parameters.
    pub(crate) params: P,
    /// The maximum number of checkpoints each note commitment tree keeps.
    pub(crate) max_checkpoints: usize,
    /// `accounts`.
    pub(crate) accounts: Accounts,
    /// `addresses`.
    pub(crate) addresses: AddressTable,
    /// `blocks`: scanned block metadata.
    pub(crate) blocks: BTreeMap<BlockHeight, MemoryWalletBlock>,
    /// `transactions`.
    pub(crate) tx_table: TransactionTable,
    /// `{sapling,orchard,ironwood}_received_notes` and `_received_note_spends`.
    pub(crate) received_notes: ReceivedNoteTable,
    /// `sent_notes`.
    pub(crate) sent_notes: SentNoteTable,
    /// `tx_locator_map`, `nullifier_map`, `transparent_spend_locator_map`.
    pub(crate) spend_maps: SpendMaps,
    /// `transparent_received_outputs`, `_output_spends`, `transparent_spend_map`.
    pub(crate) transparent: TransparentOutputs,
    /// `tx_retrieval_queue`.
    pub(crate) tx_retrieval_queue: TxRetrievalQueue,
    /// `transparent_spend_search_queue`.
    #[cfg(feature = "transparent-inputs")]
    pub(crate) transparent_spend_search_queue: TransparentSpendSearchQueue,
    /// `scan_queue`.
    pub(crate) scan_queue: ScanQueue,
    /// The `lock_expiry_height` / `lock_owner` columns of the received-output tables.
    pub(crate) output_locks: OutputLocks,
    /// Sapling note commitment tree.
    pub(crate) sapling: PoolTree<SaplingTree, sapling::Node>,
    /// Orchard note commitment tree.
    #[cfg(feature = "orchard")]
    pub(crate) orchard: PoolTree<OrchardTree, orchard::tree::MerkleHashOrchard>,
    /// Ironwood (NU6.3) note commitment tree: Orchard-shaped, separate from Orchard's.
    #[cfg(feature = "orchard")]
    pub(crate) ironwood: PoolTree<OrchardTree, orchard::tree::MerkleHashOrchard>,
    /// Transparent address gap limits.
    #[cfg(feature = "transparent-inputs")]
    pub(crate) gap_limits: GapLimits,
    /// The grid of anchor checkpoints retained from NU6.3 activation (ZIP 318).
    pub(crate) anchor_retention_interval: AnchorRetentionInterval,
    /// Told the scan queue's size after each write ([`Self::set_scan_queue_observer`]).
    pub(crate) scan_queue_observer: ObserverSlot,
    /// The value of the new transparent outputs each account received in the current UTXO
    /// query response (`put_received_transparent_utxo` since the last `update_chain_tip`,
    /// which `sync::run` calls right before each `refresh_utxos`). One response is the
    /// account's UTXO set at one height, so it cannot exceed MAX_MONEY; a response that
    /// does is refused (audit 2026-11-14, M3). Per response, not over the stored outputs,
    /// so that phantom outputs an older build stored never block an honest one (reviewer
    /// R1). Not wallet data: neither encoded nor copied into a decoded wallet.
    pub(crate) utxo_response_totals: BTreeMap<AccountId, Zatoshis>,
    /// The clock for the expiry rule of the wallet's own transactions
    /// ([`Self::set_wall_clock`]). Not wallet data: neither encoded nor copied into a decoded
    /// wallet.
    pub(crate) wall_clock: ClockSlot,
    /// The height the chain tip is not raised above ([`Self::set_tip_ceiling`]), and how many
    /// blocks of the server's tip the last tip update left out for it. Not wallet data either.
    pub(crate) tip_ceiling: Option<BlockHeight>,
    pub(crate) tip_deferred: u32,
    /// A height the real chain has surely reached ([`Self::set_chain_floor`], in
    /// `earlier_sends.rs`). Not wallet data either.
    pub(crate) chain_floor: Option<BlockHeight>,
}

impl<P: consensus::Parameters> MemoryWalletDb<P> {
    /// Creates an empty wallet. `max_checkpoints` bounds the number of (non-retained)
    /// checkpoints each note commitment tree keeps; use at least the pruning depth (100).
    pub fn new(params: P, max_checkpoints: usize) -> Self {
        Self {
            params,
            max_checkpoints,
            accounts: Accounts::new(),
            addresses: AddressTable::new(),
            blocks: BTreeMap::new(),
            tx_table: TransactionTable::new(),
            received_notes: ReceivedNoteTable::new(),
            sent_notes: SentNoteTable::new(),
            spend_maps: SpendMaps::new(),
            transparent: TransparentOutputs::new(),
            tx_retrieval_queue: TxRetrievalQueue::new(),
            #[cfg(feature = "transparent-inputs")]
            transparent_spend_search_queue: TransparentSpendSearchQueue::new(),
            scan_queue: ScanQueue::new(),
            output_locks: OutputLocks::new(),
            sapling: PoolTree::new(ShardTree::new(MemoryShardStore::empty(), max_checkpoints)),
            #[cfg(feature = "orchard")]
            orchard: PoolTree::new(ShardTree::new(MemoryShardStore::empty(), max_checkpoints)),
            #[cfg(feature = "orchard")]
            ironwood: PoolTree::new(ShardTree::new(MemoryShardStore::empty(), max_checkpoints)),
            #[cfg(feature = "transparent-inputs")]
            gap_limits: GapLimits::default(),
            anchor_retention_interval: AnchorRetentionInterval::ZIP_318,
            scan_queue_observer: ObserverSlot::default(),
            utxo_response_totals: BTreeMap::new(),
            wall_clock: ClockSlot::default(),
            tip_ceiling: None,
            tip_deferred: 0,
            chain_floor: None,
        }
    }

    /// Sets the interval of the anchor checkpoints the note commitment trees retain from
    /// NU6.3 activation. The default is the ZIP 318 interval; a wallet should only change it
    /// before its first scan, since checkpoints already pruned cannot be recovered.
    pub fn with_anchor_retention_interval(mut self, interval: AnchorRetentionInterval) -> Self {
        self.anchor_retention_interval = interval;
        self
    }

    /// Sets the transparent address gap limits. These are not persisted by
    /// [`Self::encode`]; a decoded wallet uses the defaults.
    #[cfg(feature = "transparent-inputs")]
    pub fn with_gap_limits(mut self, gap_limits: GapLimits) -> Self {
        self.gap_limits = gap_limits;
        self
    }

    pub fn params(&self) -> &P {
        &self.params
    }

    /// What the scan queue holds for scanning, up to the wallet's chain tip: what
    /// `WalletRead::suggest_scan_ranges` would hand to a sync pass, in blocks.
    pub fn scan_queue_size(&self) -> ScanQueueSize {
        let chain_tip = self.chain_tip_height();
        ScanQueueSize {
            unscanned_blocks: chain_tip.map_or(0, |tip| self.scan_queue.unscanned_blocks(tip)),
            chain_tip,
            tip_deferred: self.tip_deferred,
        }
    }

    /// Gives the wallet a clock (audit 2026-11-14, M2). With one, a transaction this wallet
    /// built counts as expired (its inputs spendable again, its change gone, its status
    /// request dropped, [`Self::is_expired_for_history`]) only once the chain tip has passed
    /// its expiry height **and** the time that takes on a chain at its target spacing (about
    /// 50 minutes after NU7, [`TransactionEntry::expiry_wait`]) has passed on the clock since
    /// the wallet built it ([`TransactionEntry::is_mined_or_unexpired_at`]); and the conflict
    /// rule follows the earlier sends whose wait is over (`earlier_sends.rs`). Without one
    /// (`None`, the state of a new or decoded wallet) the height alone decides and no rule
    /// applies, as in every build before.
    ///
    /// The clock is read only for an unmined transaction the wallet built whose expiry height
    /// the tip has passed. It runs while the wallet is borrowed: it must not block or reach the
    /// wallet. Not persisted.
    pub fn set_wall_clock(&mut self, clock: Option<WallClock>) {
        self.wall_clock = ClockSlot(clock);
    }

    /// The wallet clock's time, if the wallet has a clock.
    pub(crate) fn wall_now(&self) -> Option<time::OffsetDateTime> {
        self.wall_clock.0.as_ref().map(|clock| clock())
    }

    /// Whether `tx` counts as mined or still minable for a transaction to be mined at
    /// `target_height`: [`TransactionEntry::is_mined_or_unexpired_at`] with the wallet's clock.
    pub(crate) fn tx_mined_or_unexpired(&self, tx: &TransactionEntry, target_height: BlockHeight) -> bool {
        tx.is_mined_or_unexpired_for(&self.params, target_height)
            || (tx.waits_for_wall_clock() && tx.held_by_wall_clock(&self.params, self.wall_now()))
    }

    /// Whether the history should show the transaction as expired at chain tip `tip`: it is
    /// not mined, it has an expiry height that `tip` has reached, and, for one this wallet
    /// built, the wall-clock wait is over too ([`Self::set_wall_clock`]; audit 2026-11-14,
    /// M2). The same rule that releases its inputs, so "expired" and "its funds are back"
    /// change together. `false` for a transaction the wallet does not know and for one
    /// without an expiry height (which the history has always shown as pending).
    pub fn is_expired_for_history(&self, txid: &zcash_primitives::transaction::TxId, tip: BlockHeight) -> bool {
        self.tx_table.get(txid).is_some_and(|tx| {
            tx.mined_height().is_none()
                && tx.expiry_height().is_some_and(|e| u32::from(e) != 0 && tip >= e)
                && !self.tx_mined_or_unexpired(tx, tip + 1)
        })
    }

    /// Sets the height the wallet's chain tip is not raised above: a height the device's
    /// clock says the chain cannot have reached yet (audit 2026-11-14, M2; the app computes
    /// it from a known block and the fastest the chain can run). `None` removes it.
    ///
    /// `update_chain_tip` takes a tip above the ceiling as the ceiling and counts the rest
    /// in [`ScanQueueSize::tip_deferred`]; the range a scan extends for a subtree
    /// (`extend_range`, where the server's completing height comes in) ends at the ceiling at
    /// most. No scanned block is dropped for it: a wallet that has scanned above the ceiling
    /// already (a device clock that is behind now) keeps its blocks and its tip, and queues
    /// nothing more until the ceiling has passed them; blocks that were only queued above the
    /// ceiling leave the queue at the next tip update, as above any tip lower than the
    /// wallet's (SYNC-1), and are queued again once the ceiling allows. With an honest server
    /// and a right clock the ceiling is never reached. Not persisted.
    pub fn set_tip_ceiling(&mut self, ceiling: Option<BlockHeight>) {
        self.tip_ceiling = ceiling;
        if ceiling.is_none() {
            self.tip_deferred = 0;
        }
        self.publish_scan_queue();
    }

    /// The wallet's tip ceiling ([`Self::set_tip_ceiling`]).
    pub fn tip_ceiling(&self) -> Option<BlockHeight> {
        self.tip_ceiling
    }

    /// Whether a transaction should not be built on the wallet's chain tip now, and why
    /// (audit 2026-11-14, M2, and the review of its fix). A new transaction's target height
    /// is the chain tip + 1 and its expiry height follows from that, so a tip above the real
    /// chain's gives it an expiry the real chain reaches much later than the wallet stops
    /// counting it ([`TransactionEntry::expiry_wait`]; the conflict rule, `earlier_sends.rs`,
    /// keeps that from paying twice). The caller checks this before it builds, after any
    /// catch-up sync, and builds only on `None`:
    ///
    /// - [`UnbuildableTip::NotScanned`]: the highest scanned block is below the chain tip.
    ///   `update_chain_tip` takes the server's `GetLatestBlock` answer before a single block
    ///   of it arrives, and keeps it when the pass then fails: a server that answers the real
    ///   tip + 3,000 and serves no blocks left the wallet with that tip, every time check
    ///   below satisfied (the scanned blocks are real), and a note in a completed subtree
    ///   spendable against the last real checkpoint. Built on it, a transaction expires 3,121
    ///   blocks above the real chain (21.7 hours), and the wallet released its inputs after
    ///   6.8 hours (the wait then; about 50 minutes now). The times below say something about
    ///   a tip only if the tip is a scanned block.
    /// - [`UnbuildableTip::ImplausibleTime`]: [`Self::implausible_tip_time`].
    ///
    /// `None` also for a wallet without a chain tip (no account, or no pass yet): the caller
    /// has nothing to build on, and says so itself.
    pub fn unbuildable_tip(&self, now: time::OffsetDateTime) -> Option<UnbuildableTip> {
        let chain_tip = self.chain_tip_height()?;
        let scanned_to = self.max_scanned_height();
        if scanned_to.is_none_or(|scanned| scanned < chain_tip) {
            return Some(UnbuildableTip::NotScanned { chain_tip, scanned_to });
        }
        self.implausible_tip_time(now).map(UnbuildableTip::ImplausibleTime)
    }

    /// Whether the times of the wallet's highest scanned blocks cannot be a real chain's at
    /// `now`, checked before a transaction is built on them (audit 2026-11-14, M2, reviewer
    /// R1; through [`Self::unbuildable_tip`], which first makes sure that the highest scanned
    /// block is the chain tip). The wallet's chain tip sets a new transaction's target and
    /// expiry heights, and a tip above the real one's gives the real chain that many blocks
    /// more to mine the transaction after the wallet stops counting it
    /// ([`TransactionEntry::expiry_wait`]); with these checks a wallet that was synced a
    /// moment before builds on a tip at most [`EXPIRY_TIP_SPAN_BLOCKS`] above the real one.
    /// Refused:
    ///
    /// - a highest scanned block whose time is more than [`TIP_TIME_AHEAD_SECS`] after `now`
    ///   (no node accepts such a block; with a right clock this is a made-up tip, with a
    ///   clock more than two hours behind an honest one: the app says to check the clock);
    /// - a highest scanned block that is at least [`TIP_SPAN_MIN_BLOCKS`] heights above any
    ///   other scanned block and less than half the target spacing per height later than it
    ///   (12.5 s from NU7, 37.5 s before). A real chain keeps its target spacing on average:
    ///   the difficulty follows within a few dozen blocks.
    ///
    /// The second rule holds the tip against every scanned block, not only against those in
    /// a row with it (review of the fix). Which blocks a pass scans first is the server's
    /// choice too: `update_chain_tip` starts the newest range at the least completing height
    /// the server reports for the pools' last subtrees, so a server can have the wallet scan
    /// a handful of blocks far above the real chain and nothing between them and the real
    /// blocks below. In a row there are then too few to judge, and their own times can be the
    /// clock's; against the real blocks below the gap they are that many heights in no time.
    ///
    /// A block's time here is the median of its own and the ten blocks' below it (as the
    /// consensus rules' median time past), not the single value: a miner may stamp a block up
    /// to two hours ahead of its clock, and one such block on the real chain must not stop
    /// every wallet from building for hours. Made-up blocks gain nothing by it: their median
    /// is made up too, five blocks back. Where fewer than eleven scanned blocks are in a row,
    /// the highest scanned block counts with its own time (which the first rule bounds), and
    /// lower ones are not compared (an honest wallet has no such short runs: a pass scans a
    /// range from its start, in batches of hundreds of blocks).
    ///
    /// Together: blocks above a real block (whose time is about `now`) must each add half
    /// the target spacing to the time, and may reach two hours past `now` at most, so there
    /// are fewer than 600 of them after NU7.
    ///
    /// # What it does not bound (the residual of M2; the conflict rule keeps it from paying twice)
    ///
    /// Both rules measure from scanned blocks whose times are true, and from the last of
    /// them, which is as old as the wallet's last sync:
    ///
    /// - **A wallet that was offline.** Its last real block is D seconds old, so made-up
    ///   blocks from there may span D + 2 hours: (D + 7,200) / 12.5 of them, while the real
    ///   chain made D / 25. The tip can be K = D / 25 + 576 blocks above the real one, past
    ///   the 600 a synced wallet is held to once D is about ten minutes. After ten hours
    ///   offline K is about 2,000: such a transaction can be mined for 14.8 hours, and the
    ///   wallet releases its inputs after about 50 minutes (the expiry rule's wait). The
    ///   made-up blocks here are in a row with the real ones and 13 s apart; nothing in this
    ///   function refuses them. (`webzjs-wallet`'s test
    ///   `residual_ten_hours_offline_no_longer_double_pays` builds such a transaction, and
    ///   shows that the payment after it conflicts with it: `earlier_sends.rs`.)
    /// - **False times.** The block times are the server's word too. A server that gave
    ///   false, earlier times for the real blocks the wallet scanned from it (a wallet that
    ///   has only ever used this server, or the blocks of the hours it was offline) gains
    ///   one more block for each such block.
    ///
    /// For both, only the tip ceiling ([`Self::set_tip_ceiling`]) bounds the tip: at the
    /// height the device's clock allows the chain, which is some thousands of blocks above
    /// the real one, more as the app's reference block ages. `None` for a wallet that has
    /// scanned nothing.
    pub fn implausible_tip_time(&self, now: time::OffsetDateTime) -> Option<ImplausibleTipTime> {
        /// The blocks a block's time is the median of.
        const MEDIAN_SPAN: usize = 11;
        fn median(window: &std::collections::VecDeque<(u32, u64)>) -> u32 {
            let mut sorted = [0u32; MEDIAN_SPAN];
            for (slot, (time, _)) in sorted.iter_mut().zip(window) {
                *slot = *time;
            }
            sorted.sort_unstable();
            sorted[MEDIAN_SPAN / 2]
        }

        let (&tip, tip_block) = self.blocks.iter().next_back()?;
        let tip_time = tip_block.block_time;
        let now = u64::try_from(now.unix_timestamp()).unwrap_or(0);
        let refusal = |blocks: u32, span_secs: u32| ImplausibleTipTime { tip, tip_time, now, blocks, span_secs };
        let ahead_of_clock = |time: u32| u64::from(time) > now.saturating_add(TIP_TIME_AHEAD_SECS);

        // Walking down from the tip over every scanned block. `window` holds the last blocks
        // visited while they are in a row (at most MEDIAN_SPAN, the lowest in front): the time
        // of each and twice the least seconds the heights above it up to the tip must span
        // (twice: half of 25 s is not a whole number; every height counts, scanned or not).
        let mut window = std::collections::VecDeque::with_capacity(MEDIAN_SPAN);
        let mut least_doubled = 0u64;
        let mut above = tip + 1;
        // The tip's time for the comparisons, once the walk knows it: the median of the eleven
        // blocks ending at the tip, or the tip's own where fewer than eleven are in a row.
        let mut tip_reference = None;
        for (&height, block) in self.blocks.range(..=tip).rev() {
            if height + 1 != above {
                // A gap: the medians start over below it.
                if tip_reference.is_none() {
                    if ahead_of_clock(tip_time) {
                        return Some(refusal(0, 0));
                    }
                    tip_reference = Some(tip_time);
                }
                window.clear();
                least_doubled += consensus::target_time_between(&self.params, height, above).as_secs();
            } else if height != tip {
                least_doubled += consensus::pow_target_spacing(&self.params, above).as_secs();
            }
            above = height;
            if window.len() == MEDIAN_SPAN {
                window.pop_back();
            }
            window.push_front((block.block_time, least_doubled));
            if window.len() < MEDIAN_SPAN {
                continue;
            }
            // The median of `height ..= height + 10` is the time of the block at `height + 10`.
            let median = median(&window);
            let Some(tip_reference) = tip_reference else {
                if ahead_of_clock(median) {
                    return Some(refusal(0, 0));
                }
                tip_reference = Some(median);
                continue;
            };
            // The heights from `height + 10` to the tip.
            let blocks = u32::from(tip) - u32::from(height) - (MEDIAN_SPAN as u32 - 1) + 1;
            if blocks >= TIP_SPAN_MIN_BLOCKS {
                let span = u64::from(tip_reference.saturating_sub(median));
                let (_, least) = window.back().expect("MEDIAN_SPAN blocks");
                if 2 * span < *least {
                    return Some(refusal(blocks, u32::try_from(span).unwrap_or(u32::MAX)));
                }
            }
        }
        // Fewer than eleven blocks in all: the tip's own time is all there is to hold against
        // the clock.
        if tip_reference.is_none() && ahead_of_clock(tip_time) {
            return Some(refusal(0, 0));
        }
        None
    }

    /// Has `observer` told [`Self::scan_queue_size`] now, and again after every write that
    /// may change the scan queue: each write that runs through `transactionally` (among them
    /// `update_chain_tip`, the `put_blocks` of every batch a sync pass scans, truncations and
    /// account imports), whether it succeeds or is rolled back, `rewind_to_chain_state`,
    /// `queue_rescan` and `prune_scan_queue_below`.
    ///
    /// A sync pass (`zcash_client_backend::sync::run`) holds the wallet for its whole length,
    /// behind whatever lock its caller keeps it in; the observer lets a reader follow what is
    /// left to scan at every batch boundary without that lock (Celari's progress counters).
    /// It runs while the wallet is borrowed mutably: it must not block or reach the wallet.
    /// Not persisted: a decoded wallet has none. `None` removes it.
    pub fn set_scan_queue_observer(&mut self, observer: Option<ScanQueueObserver>) {
        self.scan_queue_observer = ObserverSlot(observer);
        self.publish_scan_queue();
    }

    /// Tells the observer (if any) the scan queue's size.
    pub(crate) fn publish_scan_queue(&self) {
        if let Some(observer) = &self.scan_queue_observer.0 {
            observer(self.scan_queue_size());
        }
    }

    /// The wallet's view of the chain tip: the end of the highest scan range, minus one
    /// (zcash_client_sqlite `chain_tip_height`).
    pub(crate) fn chain_tip_height(&self) -> Option<BlockHeight> {
        self.scan_queue.iter().map(|(_, end, _)| *end).max().map(|end| end - 1)
    }

    /// Whether the block at `height` has been scanned.
    pub(crate) fn block_known(&self, height: BlockHeight) -> bool {
        self.blocks.contains_key(&height)
    }

    /// The highest scanned block.
    pub(crate) fn max_scanned_height(&self) -> Option<BlockHeight> {
        self.blocks.keys().next_back().copied()
    }

    /// Records a new account row (zcash_client_sqlite `add_account`, the `INSERT INTO
    /// accounts` part). The rest of sqlite's `add_account` (rewind to the birthday's prior
    /// chain state, the ignored range below the birthday, addresses) is in
    /// `MemoryWalletDb::add_account_full` (`wallet_write.rs`).
    pub(crate) fn add_account_row(
        &mut self,
        account_name: &str,
        kind: AccountSource,
        viewing_key: UnifiedFullViewingKey,
        birthday: AccountBirthday,
    ) -> Result<(AccountId, Account), Error> {
        self.accounts
            .new_account(account_name, kind, viewing_key, birthday)
    }

    // ---- public read-only views (transaction history in webzjs-wallet) ----

    /// The received notes of every pool.
    pub fn received_notes(&self) -> &ReceivedNoteTable {
        &self.received_notes
    }

    /// The sent outputs of every pool.
    pub fn sent_notes(&self) -> &SentNoteTable {
        &self.sent_notes
    }

    /// The wallet's transactions.
    pub fn tx_table(&self) -> &TransactionTable {
        &self.tx_table
    }

    /// The transparent outputs received by the wallet, with their spends.
    pub fn transparent_outputs(&self) -> &TransparentOutputs {
        &self.transparent
    }

    /// The time of the block at `height`, if the block has been scanned.
    pub fn get_block_time(&self, height: BlockHeight) -> Option<u32> {
        self.blocks.get(&height).map(|block| block.block_time)
    }

    /// The pools this build tracks.
    pub(crate) fn shielded_pools() -> &'static [ShieldedPool] {
        #[cfg(feature = "orchard")]
        {
            &[
                ShieldedPool::Sapling,
                ShieldedPool::Orchard,
                ShieldedPool::Ironwood,
            ]
        }
        #[cfg(not(feature = "orchard"))]
        {
            &[ShieldedPool::Sapling]
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use secrecy::SecretVec;
    use zcash_client_backend::data_api::{AccountBirthday, WalletRead, WalletWrite, chain::ChainState};
    use zcash_primitives::block::BlockHash;
    use zcash_protocol::consensus::{BlockHeight, Network};

    use super::{MemoryWalletDb, ScanQueueSize};

    /// The scan queue observer is told the queue's size when it is set and after the writes
    /// that change the queue (an account import, a chain tip update, a rescan, a prune), and
    /// the size is the one `suggest_scan_ranges` describes; a decoded copy of the wallet has
    /// no observer.
    #[test]
    fn scan_queue_observer_follows_the_writes() {
        let h = BlockHeight::from_u32;
        let mut db = MemoryWalletDb::new(Network::MainNetwork, 100);
        let seen = Arc::new(Mutex::new(vec![]));
        let s = seen.clone();
        db.set_scan_queue_observer(Some(Arc::new(move |q| s.lock().unwrap().push(q))));
        let birthday = AccountBirthday::from_parts(ChainState::empty(h(2_999_999), BlockHash([0; 32])), None);
        db.create_account("a", &SecretVec::new(vec![7; 32]), &birthday, None).unwrap();
        let after_import = *seen.lock().unwrap().last().unwrap();
        db.update_chain_tip(h(3_000_099)).unwrap();
        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen[0], ScanQueueSize { unscanned_blocks: 0, chain_tip: None, tip_deferred: 0 }, "{seen:?}");
        // Only the ignored range below the birthday: the tip is the birthday - 1.
        assert_eq!(after_import, ScanQueueSize { unscanned_blocks: 0, chain_tip: Some(h(2_999_999)), tip_deferred: 0 }, "{seen:?}");
        let last = *seen.last().unwrap();
        assert_eq!(last, ScanQueueSize { unscanned_blocks: 100, chain_tip: Some(h(3_000_099)), tip_deferred: 0 }, "{seen:?}");
        assert_eq!(db.scan_queue_size(), last);
        let suggested: usize = db.suggest_scan_ranges().unwrap().iter().map(|r| r.len()).sum();
        assert_eq!(suggested, 100);

        // queue_rescan and prune_scan_queue_below change the queue outside `transactionally`:
        // the observer hears of both. A rescan of 50 blocks of the ignored range below the
        // birthday queues them (150 left); pruning below 3_000_050 ignores 3_000_000..3_000_050
        // again, among them, as no range is retained (50 left).
        let seen = Arc::new(Mutex::new(vec![]));
        let s = seen.clone();
        db.set_scan_queue_observer(Some(Arc::new(move |q| s.lock().unwrap().push(q))));
        db.queue_rescan(h(2_999_950)..h(3_000_000)).unwrap();
        let after_rescan = ScanQueueSize { unscanned_blocks: 150, chain_tip: Some(h(3_000_099)), tip_deferred: 0 };
        assert_eq!(db.scan_queue_size(), after_rescan);
        let told = seen.lock().unwrap().clone();
        assert_eq!(told.last(), Some(&after_rescan), "queue_rescan: {told:?}");
        assert!(db.prune_scan_queue_below(h(3_000_050), None).unwrap() > 0);
        let after_prune = ScanQueueSize { unscanned_blocks: 50, chain_tip: Some(h(3_000_099)), tip_deferred: 0 };
        assert_eq!(db.scan_queue_size(), after_prune);
        let told = seen.lock().unwrap().clone();
        assert_eq!(told.last(), Some(&after_prune), "prune_scan_queue_below: {told:?}");
        let last = after_prune;

        let mut bytes = vec![];
        db.encode(&mut bytes).unwrap();
        let copy = MemoryWalletDb::decode_new(&bytes, Network::MainNetwork, 100).unwrap();
        assert!(copy.scan_queue_observer.0.is_none());
        assert_eq!(copy.scan_queue_size(), last);
    }

    /// A wallet with an account born at `birthday`, nothing scanned yet.
    fn new_wallet(birthday: u32) -> MemoryWalletDb<Network> {
        let mut db = MemoryWalletDb::new(Network::MainNetwork, 100);
        let birthday = AccountBirthday::from_parts(
            ChainState::empty(BlockHeight::from_u32(birthday - 1), BlockHash([0; 32])),
            None,
        );
        db.create_account("a", &SecretVec::new(vec![7; 32]), &birthday, None).unwrap();
        db
    }

    /// Review round 7, SYNC-2: a tip below the birthday of a wallet that has scanned nothing
    /// (a server behind the one the birthday came from) leaves the queue as it is instead of
    /// panicking, and a later tip queues from the birthday as usual.
    #[test]
    fn a_tip_below_the_birthday_queues_nothing() {
        let h = BlockHeight::from_u32;
        let b = 3_535_990;
        let mut db = new_wallet(b);
        let before = db.scan_queue_size();
        for lag in [2, 3, 50] {
            db.update_chain_tip(h(b - lag)).unwrap();
            assert_eq!(db.scan_queue_size(), before, "tip {lag} below the birthday");
        }
        db.update_chain_tip(h(b + 10)).unwrap();
        assert_eq!(db.scan_queue_size(), ScanQueueSize { unscanned_blocks: 11, chain_tip: Some(h(b + 10)), tip_deferred: 0 });
        let suggested: Vec<_> = db.suggest_scan_ranges().unwrap().into_iter().map(|r| r.block_range().clone()).collect();
        assert_eq!(suggested, vec![h(b)..h(b + 11)]);
    }

    /// Review round 7, SYNC-1: one inflated tip (a server that lies or is broken) no longer
    /// stays the wallet's chain tip: the next lower tip, as long as it is not below a scanned
    /// block, drops the queue above it, also in a wallet saved and reopened with the inflated tip.
    #[test]
    fn an_inflated_tip_is_dropped_by_the_next_lower_one() {
        let h = BlockHeight::from_u32;
        let b = 3_535_990;
        let mut db = new_wallet(b);
        db.update_chain_tip(h(499_000_000)).unwrap();
        assert_eq!(db.chain_tip_height(), Some(h(499_000_000)));

        let mut bytes = vec![];
        db.encode(&mut bytes).unwrap();
        let mut db = MemoryWalletDb::decode_new(&bytes, Network::MainNetwork, 100).unwrap();
        assert_eq!(db.chain_tip_height(), Some(h(499_000_000)), "saved with the inflated tip");

        db.update_chain_tip(h(b + 20)).unwrap();
        assert_eq!(db.chain_tip_height(), Some(h(b + 20)));
        assert_eq!(db.scan_queue_size(), ScanQueueSize { unscanned_blocks: 21, chain_tip: Some(h(b + 20)), tip_deferred: 0 });
        let suggested: Vec<_> = db.suggest_scan_ranges().unwrap().into_iter().map(|r| r.block_range().clone()).collect();
        assert_eq!(suggested, vec![h(b)..h(b + 21)]);
        // Servers behind one URL can be a block apart: a tip one lower and one higher again.
        db.update_chain_tip(h(b + 19)).unwrap();
        db.update_chain_tip(h(b + 21)).unwrap();
        assert_eq!(db.scan_queue_size(), ScanQueueSize { unscanned_blocks: 22, chain_tip: Some(h(b + 21)), tip_deferred: 0 });
    }

    /// A scanned block row at `height` with the given time.
    fn block_row(height: u32, time: u32) -> crate::types::block::MemoryWalletBlock {
        crate::types::block::MemoryWalletBlock {
            height: BlockHeight::from_u32(height),
            hash: BlockHash([0; 32]),
            block_time: time,
            sapling_commitment_tree_size: 0,
            sapling_output_count: 0,
            #[cfg(feature = "orchard")]
            orchard_commitment_tree_size: 0,
            #[cfg(feature = "orchard")]
            orchard_action_count: 0,
            #[cfg(feature = "orchard")]
            ironwood_commitment_tree_size: 0,
            #[cfg(feature = "orchard")]
            ironwood_action_count: 0,
        }
    }

    /// Audit 2026-11-14, M2: with a tip ceiling, a tip the server reports above it is taken as
    /// the ceiling; what was left out is counted, and queued once the ceiling allows it.
    #[test]
    fn tip_ceiling_clamps_update_chain_tip() {
        let h = BlockHeight::from_u32;
        let b = 3_535_990;
        let mut db = new_wallet(b);
        let seen = Arc::new(Mutex::new(vec![]));
        let s = seen.clone();
        db.set_scan_queue_observer(Some(Arc::new(move |q| s.lock().unwrap().push(q))));

        db.set_tip_ceiling(Some(h(b + 500)));
        assert_eq!(db.tip_ceiling(), Some(h(b + 500)));
        // An honest tip, below the ceiling: as without one.
        db.update_chain_tip(h(b + 100)).unwrap();
        assert_eq!(db.scan_queue_size(), ScanQueueSize { unscanned_blocks: 101, chain_tip: Some(h(b + 100)), tip_deferred: 0 });

        // A tip far above it.
        db.update_chain_tip(h(499_000_000)).unwrap();
        let clamped = ScanQueueSize { unscanned_blocks: 501, chain_tip: Some(h(b + 500)), tip_deferred: 499_000_000 - (b + 500) };
        assert_eq!(db.scan_queue_size(), clamped);
        assert_eq!(db.chain_height().unwrap(), Some(h(b + 500)));
        assert_eq!(seen.lock().unwrap().last(), Some(&clamped), "the observer is told");
        let suggested: Vec<_> = db.suggest_scan_ranges().unwrap().into_iter().map(|r| r.block_range().clone()).collect();
        assert_eq!(suggested, vec![h(b)..h(b + 501)], "nothing above the ceiling is handed to a pass");

        // The ceiling moves on with the clock; the next update takes what it allows.
        db.set_tip_ceiling(Some(h(b + 600)));
        db.update_chain_tip(h(b + 550)).unwrap();
        assert_eq!(db.scan_queue_size(), ScanQueueSize { unscanned_blocks: 551, chain_tip: Some(h(b + 550)), tip_deferred: 0 });

        // The ceiling and the count are not wallet data: the bytes are those of a wallet
        // without one at the same tip, and a decoded wallet has neither.
        db.update_chain_tip(h(499_000_000)).unwrap();
        assert_eq!(db.scan_queue_size().tip_deferred, 499_000_000 - (b + 600));
        let mut bytes = vec![];
        db.encode(&mut bytes).unwrap();
        let mut plain = new_wallet(b);
        plain.update_chain_tip(h(b + 600)).unwrap();
        let mut plain_bytes = vec![];
        plain.encode(&mut plain_bytes).unwrap();
        assert!(bytes == plain_bytes, "a clamped wallet is stored as one synced to the ceiling");
        let mut copy = MemoryWalletDb::decode_new(&bytes, Network::MainNetwork, 100).unwrap();
        assert_eq!((copy.tip_ceiling(), copy.scan_queue_size().tip_deferred), (None, 0));
        assert!(copy.wall_clock.0.is_none());
        // Without a ceiling the tip is the server's, as before (what the live build does with
        // the same bytes).
        copy.update_chain_tip(h(b + 5_000)).unwrap();
        assert_eq!(copy.chain_height().unwrap(), Some(h(b + 5_000)));

        // Removing the ceiling clears the count.
        db.set_tip_ceiling(None);
        assert_eq!(db.scan_queue_size().tip_deferred, 0);
    }

    /// A ceiling below what the wallet has scanned (a device clock that is behind now) drops
    /// nothing: the blocks and the tip stay, nothing more is queued, and the server's blocks
    /// above the wallet's tip are counted as deferred.
    #[test]
    fn a_ceiling_below_the_scanned_blocks_drops_nothing() {
        let h = BlockHeight::from_u32;
        let b = 3_535_990;
        let mut db = new_wallet(b);
        db.update_chain_tip(h(b + 100)).unwrap();
        for height in b..=b + 100 {
            db.blocks.insert(h(height), block_row(height, 0));
        }
        db.scan_queue.replace_queue_entries(
            &(h(b)..h(b + 101)),
            Some(zcash_client_backend::data_api::scanning::ScanRange::from_parts(
                h(b)..h(b + 101),
                zcash_client_backend::data_api::scanning::ScanPriority::Scanned,
            ))
            .into_iter(),
            false,
        )
        .unwrap();
        let before = db.scan_queue.clone();

        db.set_tip_ceiling(Some(h(b + 40)));
        db.update_chain_tip(h(b + 130)).unwrap();
        assert_eq!(db.scan_queue, before, "the queue is as it was");
        assert_eq!(db.blocks.len(), 101);
        assert_eq!(db.scan_queue_size(), ScanQueueSize { unscanned_blocks: 0, chain_tip: Some(h(b + 100)), tip_deferred: 30 });

        // Queued but not scanned above the ceiling (a wallet saved with an inflated tip by a
        // build without a ceiling): the queue above the ceiling goes, as above any lower tip.
        let mut db = new_wallet(b);
        db.update_chain_tip(h(499_000_000)).unwrap();
        db.set_tip_ceiling(Some(h(b + 40)));
        db.update_chain_tip(h(499_000_000)).unwrap();
        assert_eq!(db.chain_height().unwrap(), Some(h(b + 40)));
    }

    /// Audit 2026-11-14, M2 (reviewer R1): the times of the highest scanned blocks, checked
    /// before a transaction is built on them.
    #[test]
    fn implausible_tip_time_refuses_a_tip_ahead_of_the_clock_or_blocks_too_close() {
        use super::{ImplausibleTipTime, TIP_SPAN_MIN_BLOCKS, TIP_TIME_AHEAD_SECS};
        use time::OffsetDateTime;

        let h = BlockHeight::from_u32;
        // Above NU7's activation (3,543,405): 25 s blocks, at least 12.5 s apart on average.
        let first = 3_600_000u32;
        let t0 = 1_800_000_000u32;
        let at = |secs: u64| OffsetDateTime::from_unix_timestamp(secs as i64).unwrap();
        let wallet = |times: &dyn Fn(u32) -> u32, count: u32| {
            let mut db = MemoryWalletDb::new(Network::MainNetwork, 100);
            for i in 0..count {
                db.blocks.insert(h(first + i), block_row(first + i, times(i)));
            }
            db
        };
        assert_eq!(MemoryWalletDb::new(Network::MainNetwork, 100).implausible_tip_time(at(0)), None, "nothing scanned");

        // An honest chain: 25 s apart, the clock a few minutes after the last block.
        let honest = wallet(&|i| t0 + 25 * i, 2_000);
        let tip_time = t0 + 25 * 1_999;
        assert_eq!(honest.implausible_tip_time(at(u64::from(tip_time) + 300)), None);
        // A clock up to two hours behind the tip's time (the median of the last eleven blocks,
        // which is the sixth from the top's here) is still fine; further behind is not.
        let median = u64::from(tip_time) - 5 * 25;
        assert_eq!(honest.implausible_tip_time(at(median - TIP_TIME_AHEAD_SECS)), None);
        assert_eq!(
            honest.implausible_tip_time(at(median - TIP_TIME_AHEAD_SECS - 1)),
            Some(ImplausibleTipTime {
                tip: h(first + 1_999),
                tip_time,
                now: median - TIP_TIME_AHEAD_SECS - 1,
                blocks: 0,
                span_secs: 0
            })
        );
        // Blocks stamped far off the real time, as a miner may (up to two hours ahead of its
        // clock, or back to just after the median of the eleven before): single ones do not
        // stop a wallet from building on a real chain.
        for (at_block, off) in [(1_999u32, 7_000i64), (1_999, -150), (1_900, 7_000), (1_700, 7_000), (1_500, -7_000), (1_994, 7_000)] {
            let stamped = wallet(&|i| (i64::from(t0 + 25 * i) + if i == at_block { off } else { 0 }) as u32, 2_000);
            assert_eq!(
                stamped.implausible_tip_time(at(u64::from(tip_time) + 30)),
                None,
                "one block at {at_block} stamped {off} s off"
            );
        }

        // 500 blocks one second apart appended to an honest chain: refused for the shortest
        // run that is too fast, however long the honest chain below.
        let inflated = wallet(&|i| if i < 1_500 { t0 + 25 * i } else { t0 + 25 * 1_499 + (i - 1_499) }, 2_000);
        let refused = inflated.implausible_tip_time(at(u64::from(t0) + 25 * 1_499 + 600)).expect("refused");
        assert_eq!((refused.blocks, refused.span_secs), (TIP_SPAN_MIN_BLOCKS, TIP_SPAN_MIN_BLOCKS - 1));

        // Blocks appended at 13 s each, just over half the target spacing, reach past the
        // clock's two hours after 558 (13 s x 553 for the median, five blocks under the top):
        // the bound on what a server can append to a chain whose times were true. At exactly
        // half the spacing it is 581, under the 600 the expiry rule's wait counts from.
        let appended = |n: u32| {
            let db = wallet(&|i| if i < 1_000 { t0 + 25 * i } else { t0 + 25 * 999 + 13 * (i - 999) }, 1_000 + n);
            db.implausible_tip_time(at(u64::from(t0) + 25 * 999))
        };
        assert_eq!(appended(558), None);
        assert!(appended(559).is_some_and(|r| r.blocks == 0), "{:?}", appended(559));
        assert!(TIP_TIME_AHEAD_SECS * 2 / 25 + 5 < u64::from(crate::EXPIRY_TIP_SPAN_BLOCKS));
        // The same blocks packed closer to stay under the clock's limit: too fast.
        let packed = wallet(&|i| if i < 1_000 { t0 + 25 * i } else { t0 + 25 * 999 + 10 * (i - 999) }, 1_700);
        assert!(packed.implausible_tip_time(at(u64::from(t0) + 25 * 999)).is_some_and(|r| r.blocks > 0));
        // A window of all-fast blocks is refused even where an older, slower stretch below
        // would bring the average of a longer run back up.
        let hidden = wallet(&|i| if i < 100 { t0 + 100_000 * i } else { t0 + 100_000 * 99 + (i - 99) }, 800);
        assert!(hidden.implausible_tip_time(at(u64::from(t0) + 100_000 * 99 + 700)).is_some());

        // Fewer than TIP_SPAN_MIN_BLOCKS in all, counted where the medians can be taken (a
        // new wallet): too few to judge, whatever their times.
        let few = wallet(&|i| t0 + i, TIP_SPAN_MIN_BLOCKS - 1 + 10);
        assert_eq!(few.implausible_tip_time(at(u64::from(t0) + 1_000)), None);
        let enough = wallet(&|i| t0 + i, TIP_SPAN_MIN_BLOCKS + 10);
        assert!(enough.implausible_tip_time(at(u64::from(t0) + 1_000)).is_some());
        // A handful of blocks: only the tip's own time can be held against the clock.
        let handful = wallet(&|i| t0 + i, 5);
        assert_eq!(handful.implausible_tip_time(at(u64::from(t0))), None);
        assert!(handful.implausible_tip_time(at(u64::from(t0) - TIP_TIME_AHEAD_SECS)).is_some_and(|r| r.blocks == 0));
        // The same blocks with one missing 50 below the top: the 50 above the gap are too few
        // on their own, and are held against the blocks below it (the test after this one).
        let mut gap = wallet(&|i| t0 + i, 500);
        gap.blocks.remove(&h(first + 499 - 50));
        assert!(gap.implausible_tip_time(at(u64::from(t0) + 1_000)).is_some_and(|r| r.blocks >= TIP_SPAN_MIN_BLOCKS));
        // Nothing but a few blocks at all (a wallet born a moment ago): too few to judge.
        let lone = wallet(&|i| t0 + i, 50);
        assert_eq!(lone.implausible_tip_time(at(u64::from(t0) + 1_000)), None);

        // Before NU7 blocks are 75 s apart: 37.5 s on average is the least.
        let mut pre = MemoryWalletDb::new(Network::MainNetwork, 100);
        for i in 0..300u32 {
            pre.blocks.insert(h(3_400_000 + i), block_row(3_400_000 + i, t0 + 38 * i));
        }
        assert_eq!(pre.implausible_tip_time(at(u64::from(t0) + 38 * 299)), None);
        for i in 0..300u32 {
            pre.blocks.insert(h(3_400_000 + i), block_row(3_400_000 + i, t0 + 37 * i));
        }
        assert!(pre.implausible_tip_time(at(u64::from(t0) + 37 * 299)).is_some());
    }

    /// Review of the M2 fix: the highest scanned blocks are held against every block the
    /// wallet has scanned, not only against those in a row with them. A server chooses where
    /// the newest scan range starts (the completing height it reports for a subtree,
    /// `update_chain_tip`), so it can have a wallet scan a handful of made-up blocks far above
    /// the real chain with nothing scanned between them and the real blocks below: too few
    /// in a row for the spacing rule, and their own times can be the clock's. Before, that
    /// passed for any height.
    #[test]
    fn implausible_tip_time_holds_the_tip_against_the_blocks_below_a_gap() {
        use super::{TIP_SPAN_MIN_BLOCKS, TIP_TIME_AHEAD_SECS};
        use time::OffsetDateTime;

        let h = BlockHeight::from_u32;
        // Above NU7's activation: 25 s blocks, at least 12.5 s apart on average.
        let first = 3_600_000u32;
        let t0 = 1_800_000_000u32;
        let at = |secs: u32| OffsetDateTime::from_unix_timestamp(i64::from(secs)).unwrap();
        // The real chain the wallet scanned: 1_010 blocks 25 s apart (the last ten are the
        // range a pass verifies first), the clock half a minute after the last one.
        let real = 1_010u32;
        let real_time = |i: u32| t0 + 25 * i;
        let now = real_time(real - 1) + 30;
        // `top` blocks ending `above` blocks over the real tip, the last at `tip_time`, 25 s apart.
        let wallet = |above: u32, top: u32, tip_time: u32| {
            let mut db = MemoryWalletDb::new(Network::MainNetwork, 100);
            for i in 0..real {
                db.blocks.insert(h(first + i), block_row(first + i, real_time(i)));
            }
            let tip = first + real - 1 + above;
            for j in 0..top {
                db.blocks.insert(h(tip - j), block_row(tip - j, tip_time - 25 * j));
            }
            db
        };

        // The server's blocks 3_000 above the real tip, stamped with the clock's time: refused,
        // whether there are eleven of them (enough for a median) or three.
        for top in [11, 3, 1] {
            let refused = wallet(3_000, top, now).implausible_tip_time(at(now)).unwrap_or_else(|| panic!("{top} blocks at the top"));
            assert!(refused.blocks >= 3_000 && refused.span_secs < 200, "{top}: {refused:?}");
            assert_eq!(u32::from(refused.tip), first + real - 1 + 3_000);
        }
        // Stamped as far ahead as the clock allows: 7_200 s cover 576 blocks at 12.5 s each,
        // the same bound as for blocks in a row (EXPIRY_TIP_SPAN_BLOCKS covers it).
        let ahead = now + TIP_TIME_AHEAD_SECS as u32;
        assert!(wallet(3_000, 11, ahead).implausible_tip_time(at(now)).is_some());
        assert!(wallet(700, 11, ahead).implausible_tip_time(at(now)).is_some());
        assert_eq!(wallet(560, 11, ahead).implausible_tip_time(at(now)), None, "what the wait counts on");
        assert!(wallet(560, 11, ahead + 200).implausible_tip_time(at(now)).is_some_and(|r| r.blocks == 0), "past the clock's two hours");
        assert!(560 < crate::EXPIRY_TIP_SPAN_BLOCKS);
        // Forty blocks above the real tip at the clock's time: what blocks in a row may do too
        // (a hundred blocks ending at the tip still span half their target time).
        assert_eq!(wallet(40, 11, now).implausible_tip_time(at(now)), None);
        assert!(40 < TIP_SPAN_MIN_BLOCKS);

        // An honest wallet with a gap: it was away for 3_000 blocks (about 21 hours), and has
        // scanned the newest range first. The times fit, and nothing is refused.
        let later = now + 25 * 3_000;
        assert_eq!(wallet(3_000, 11, later).implausible_tip_time(at(later + 30)), None);
        assert_eq!(wallet(3_000, 400, later).implausible_tip_time(at(later + 30)), None);
        // A restore in progress: the newest range, and a batch from the birthday years below.
        let mut restore = MemoryWalletDb::new(Network::MainNetwork, 100);
        for i in 0..200u32 {
            restore.blocks.insert(h(first + i), block_row(first + i, t0 + 25 * i));
            restore.blocks.insert(h(first + 2_000_000 + i), block_row(first + 2_000_000 + i, t0 + 25 * (2_000_000 + i)));
        }
        assert_eq!(restore.implausible_tip_time(at(t0 + 25 * 2_000_199 + 30)), None);

        // Blocks below a gap count only where eleven are in a row (a block's time is the
        // median of eleven, so that one block a miner stamped off does not refuse a wallet):
        // ten lone blocks under made-up ones are not held against them.
        let mut few_below = MemoryWalletDb::new(Network::MainNetwork, 100);
        for i in 0..10u32 {
            few_below.blocks.insert(h(first + i), block_row(first + i, t0 + 25 * i));
            few_below.blocks.insert(h(first + 5_000 + i), block_row(first + 5_000 + i, t0 + 250 + i));
        }
        assert_eq!(few_below.implausible_tip_time(at(t0 + 300)), None);
        few_below.blocks.insert(h(first + 10), block_row(first + 10, t0 + 250));
        assert!(few_below.implausible_tip_time(at(t0 + 300)).is_some(), "eleven are");
    }

    /// Review of the M2 fix ("tip lie, no blocks"): the chain tip is the height the server
    /// named, taken before any of its blocks arrive. A wallet that has not scanned up to it
    /// holds nothing about it, and `implausible_tip_time`, which reads scanned blocks, has
    /// nothing to refuse: `unbuildable_tip` says so first.
    #[test]
    fn unbuildable_tip_is_a_tip_the_wallet_has_not_scanned() {
        use super::UnbuildableTip;
        use time::OffsetDateTime;

        let h = BlockHeight::from_u32;
        let b = 3_600_000u32;
        let t0 = 1_800_000_000u32;
        let now = OffsetDateTime::from_unix_timestamp(i64::from(t0) + 25 * 200 + 30).unwrap();
        assert_eq!(MemoryWalletDb::new(Network::MainNetwork, 100).unbuildable_tip(now), None, "no account, no tip");

        // A new wallet: a tip, nothing scanned.
        let mut db = new_wallet(b);
        db.update_chain_tip(h(b + 200)).unwrap();
        assert_eq!(db.unbuildable_tip(now), Some(UnbuildableTip::NotScanned { chain_tip: h(b + 200), scanned_to: None }));

        // Scanned to the tip, at a chain's pace: built on.
        let scanned = |db: &mut MemoryWalletDb<Network>, to: u32| {
            for height in b..=to {
                db.blocks.insert(h(height), block_row(height, t0 + 25 * (height - b)));
            }
            db.scan_queue
                .replace_queue_entries(
                    &(h(b)..h(to + 1)),
                    Some(zcash_client_backend::data_api::scanning::ScanRange::from_parts(
                        h(b)..h(to + 1),
                        zcash_client_backend::data_api::scanning::ScanPriority::Scanned,
                    ))
                    .into_iter(),
                    false,
                )
                .unwrap();
        };
        scanned(&mut db, b + 200);
        assert_eq!(db.unbuildable_tip(now), None);

        // The server names a tip 3_000 blocks on and serves none of them: every time check
        // passes (the scanned blocks are real), and the tip is not one to build on.
        db.update_chain_tip(h(b + 3_200)).unwrap();
        assert_eq!(db.chain_height().unwrap(), Some(h(b + 3_200)));
        assert_eq!(db.implausible_tip_time(now), None, "the scanned blocks are fine");
        assert_eq!(
            db.unbuildable_tip(now),
            Some(UnbuildableTip::NotScanned { chain_tip: h(b + 3_200), scanned_to: Some(h(b + 200)) })
        );
        // One block behind is behind too (an honest wallet between two passes): the caller
        // scans it and asks again.
        let mut one = new_wallet(b);
        one.update_chain_tip(h(b + 200)).unwrap();
        scanned(&mut one, b + 200);
        one.update_chain_tip(h(b + 201)).unwrap();
        assert_eq!(one.unbuildable_tip(now), Some(UnbuildableTip::NotScanned { chain_tip: h(b + 201), scanned_to: Some(h(b + 200)) }));
        // An honest server's lower tip drops the queued one (SYNC-1), and the wallet builds again.
        db.update_chain_tip(h(b + 200)).unwrap();
        assert_eq!(db.unbuildable_tip(now), None);

        // Scanned to the tip with times that cannot be a chain's: the time check's answer.
        let early = OffsetDateTime::from_unix_timestamp(i64::from(t0) - 10_000).unwrap();
        assert!(matches!(db.unbuildable_tip(early), Some(UnbuildableTip::ImplausibleTime(t)) if t.blocks == 0));
        // Not wallet data: nothing of this is stored.
        let mut bytes = vec![];
        db.encode(&mut bytes).unwrap();
        let copy = MemoryWalletDb::decode_new(&bytes, Network::MainNetwork, 100).unwrap();
        assert_eq!(copy.unbuildable_tip(now), None);
    }
}
