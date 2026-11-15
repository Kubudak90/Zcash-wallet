//! The wallet's transactions.
//!
//! Mirrors the `transactions` table of zcash_client_sqlite 0.23 (`wallet/db.rs`) and the
//! rules of its `put_tx_meta`, `put_tx_data`, `set_transaction_status`, `update_tx_fee`
//! and `put_zip318_classification` (`wallet.rs`). The wallet-internal transaction
//! reference (`LowLevelWalletRead::TxRef`) is the txid itself.

use std::collections::{BTreeMap, btree_map::Entry};

use time::OffsetDateTime;
use zcash_client_backend::data_api::wallet::TargetHeight;
use zcash_primitives::transaction::{Transaction, TxId, builder::default_tx_expiry_delta};
use zcash_protocol::{
    consensus::{self, BlockHeight, BranchId},
    value::Zatoshis,
    zip318::Zip318Classification,
};

use crate::error::Error;

/// A transaction the wallet tracks.
///
/// Field names and meanings follow the columns of zcash_client_sqlite's `transactions`.
#[derive(Clone, Debug, PartialEq)]
pub struct TransactionEntry {
    pub(crate) txid: TxId,
    /// When this wallet created the transaction, if it did.
    pub(crate) created: Option<OffsetDateTime>,
    /// The height of the mined block containing the transaction, set only once that block
    /// is in the wallet's `blocks` (that is, it has been scanned).
    pub(crate) block: Option<BlockHeight>,
    /// The height at which the transaction was mined, if known. Equal to `block` whenever
    /// `block` is set; may be known without the block having been scanned.
    pub(crate) mined_height: Option<BlockHeight>,
    /// The index of the transaction within its block, if known.
    pub(crate) tx_index: Option<u16>,
    /// The maximum height at which the transaction may be mined, if known (0: no expiry).
    pub(crate) expiry_height: Option<BlockHeight>,
    /// The serialized transaction, if retrieved, with the consensus branch ID it was parsed
    /// with (pre-v5 encodings do not commit to one, so it is stored next to the bytes).
    pub(crate) raw: Option<(Vec<u8>, BranchId)>,
    /// The fee paid, if known.
    pub(crate) fee: Option<Zatoshis>,
    /// The target height of a transaction this wallet built, if it did.
    pub(crate) target_height: Option<TargetHeight>,
    /// The mempool height when the wallet first saw the transaction, or its mined height,
    /// whichever is less.
    pub(crate) min_observed_height: BlockHeight,
    /// The greatest chain tip at which the wallet saw proof that the transaction was not
    /// mined. Always `None` while `mined_height` is set.
    pub(crate) confirmed_unmined_at_height: Option<BlockHeight>,
    /// Whether outputs of this transaction count as trusted for spending.
    pub(crate) trusted: bool,
    /// How the transaction classifies against ZIP 318. `Unknown` until classified, and
    /// never reported as `Nonconforming` unless that was decided.
    pub(crate) zip318: Zip318Classification,
}

impl TransactionEntry {
    fn new(txid: TxId, min_observed_height: BlockHeight) -> Self {
        Self {
            txid,
            created: None,
            block: None,
            mined_height: None,
            tx_index: None,
            expiry_height: None,
            raw: None,
            fee: None,
            target_height: None,
            min_observed_height,
            confirmed_unmined_at_height: None,
            trusted: false,
            zip318: Zip318Classification::Unknown,
        }
    }

    pub fn txid(&self) -> TxId {
        self.txid
    }
    pub fn mined_height(&self) -> Option<BlockHeight> {
        self.mined_height
    }
    pub fn block(&self) -> Option<BlockHeight> {
        self.block
    }
    pub fn tx_index(&self) -> Option<u16> {
        self.tx_index
    }
    pub fn expiry_height(&self) -> Option<BlockHeight> {
        self.expiry_height
    }
    pub fn fee(&self) -> Option<Zatoshis> {
        self.fee
    }
    pub fn created(&self) -> Option<OffsetDateTime> {
        self.created
    }
    pub fn target_height(&self) -> Option<TargetHeight> {
        self.target_height
    }
    pub fn min_observed_height(&self) -> BlockHeight {
        self.min_observed_height
    }
    pub fn confirmed_unmined_at_height(&self) -> Option<BlockHeight> {
        self.confirmed_unmined_at_height
    }
    pub fn is_trusted(&self) -> bool {
        self.trusted
    }
    pub fn zip318_classification(&self) -> Zip318Classification {
        self.zip318
    }
    pub fn raw(&self) -> Option<&[u8]> {
        self.raw.as_ref().map(|(bytes, _)| &bytes[..])
    }

    /// Parses the stored transaction, if its data has been retrieved.
    pub fn parse(&self) -> Result<Option<Transaction>, Error> {
        self.raw
            .as_ref()
            .map(|(bytes, branch_id)| Transaction::read(&bytes[..], *branch_id))
            .transpose()
            .map_err(Error::from)
    }

    /// Whether, for a transaction to be mined at `target_height`, this transaction counts
    /// as mined or as still minable: zcash_client_sqlite's `tx_unexpired_condition`
    /// (`wallet/common.rs`), which decides whether a note it spends is spent.
    ///
    /// - mined below the target height, or
    /// - expiry height 0 (never expires), or
    /// - expiry height at or above the target height, or
    /// - expiry height unknown, and the target height within the default expiry delta of
    ///   the height at which the wallet first observed the transaction (guessing that the
    ///   wallet that created it used the default delta).
    pub fn is_mined_or_unexpired_for<P: consensus::Parameters>(
        &self,
        params: &P,
        target_height: BlockHeight,
    ) -> bool {
        if self.mined_height.is_some_and(|h| h < target_height) {
            return true;
        }
        match self.expiry_height {
            Some(e) if u32::from(e) == 0 => true,
            Some(e) => e >= target_height,
            None => {
                let delta = default_tx_expiry_delta(BranchId::for_height(
                    params,
                    self.min_observed_height,
                ));
                self.min_observed_height + delta >= target_height
            }
        }
    }

    /// [`Self::is_mined_or_unexpired_for`], except that a transaction this wallet built does
    /// not expire by height alone (audit 2026-11-14, M2): it still counts until
    /// [`Self::expiry_wait`], the time the height rule takes on a chain at its target spacing
    /// (about 50 minutes after NU7), has also passed on the clock (`now`) since the wallet
    /// built it.
    ///
    /// The heights come from the server. One that takes a payment without relaying it can
    /// report a tip above its expiry height, with empty blocks chained from a real one, at any
    /// time after the build; the wallet then shows the payment as expired and offers its
    /// inputs again, the user may pay a second time, and the server can relay the first
    /// payment too, which the real chain may still mine. What keeps the two from both being
    /// mined is the conflict rule (`earlier_sends.rs`): every payment after a send the wallet
    /// no longer counts spends something of it. The wait is the switch of that rule: a send
    /// is followed once its wait is over, and counts, whatever the tip, until then
    /// ([`Self::held_by_wall_clock`]). The switch must be the clock, which the server cannot
    /// move. Were it the tip, the server could move the tip back below the expiry height after
    /// the wallet has shown the send as expired (review of the conflict rule, F2): the send
    /// would count again, its inputs locked, and not be followed, and a payment the user makes
    /// again just then would be built from other notes and could be mined with it. With no
    /// wait at all (the height rule alone) the server could do that at any moment after the
    /// build.
    ///
    /// So a send the server withholds counts at least that long, and the server cannot have it
    /// shown as expired sooner. From then on it can, however far the real chain is from the
    /// expiry height (it inflated the tip before the build, or after it); the user may pay
    /// again, and the conflict rule guarantees that at most one of the two is mined, the server
    /// choosing which. Until the conflict rule this wait was the only protection, about 6.8
    /// hours long so as to outlast the real chain; it is now only as long as the height rule's
    /// own time, so that a send the network dropped gives its funds back about when the height
    /// rule alone would.
    ///
    /// Today's height rule alone decides, as before, for
    /// - a transaction the wallet did not build (`created` is `None`: one found by scanning
    ///   or fetched from the server), which a rescan finds again if it is mined;
    /// - an expiry height of 0 (never expires) or unknown;
    /// - a wallet without a clock (`now` is `None`), which is every wallet until
    ///   `MemoryWalletDb::set_wall_clock` gives it one;
    /// - a creation time more than a day after `now` (the device clock was wrong then or is
    ///   wrong now), so that a clock set back never holds a payment's inputs for good.
    ///
    /// Nothing is stored for this: `created`, the target height and the expiry height are
    /// what every build since format version 1 has stored for a transaction it built.
    pub fn is_mined_or_unexpired_at<P: consensus::Parameters>(
        &self,
        params: &P,
        target_height: BlockHeight,
        now: Option<OffsetDateTime>,
    ) -> bool {
        self.is_mined_or_unexpired_for(params, target_height) || self.held_by_wall_clock(params, now)
    }

    /// Whether the wall-clock part of [`Self::is_mined_or_unexpired_at`] can apply at all: the
    /// wallet built the transaction, it is not mined and it has an expiry height. (Lets the
    /// wallet read its clock only for these.)
    pub(crate) fn waits_for_wall_clock(&self) -> bool {
        self.created.is_some()
            && self.mined_height.is_none()
            && self.expiry_height.is_some_and(|e| u32::from(e) != 0)
    }

    /// Whether a transaction this wallet built is still within [`Self::expiry_wait`] of its
    /// creation at `now`. `false` wherever [`Self::is_mined_or_unexpired_at`] says the height
    /// rule alone decides.
    ///
    /// The one switch between counting a send and following it: in a wallet with a clock, the
    /// conflict rule follows a send it applies to exactly where this is `false`
    /// (`MemoryWalletDb::unresolved_sends`), and the send counts wherever it is `true`, so no
    /// tip and no reading of the clock leaves such a send neither counted nor followed. Both
    /// can hold at once (the wait over, the tip below the expiry height): the send counts by
    /// height, its inputs locked, and payments that pay out are refused until the tip passes
    /// it. A wallet without a clock applies neither (the height rule alone, as every build
    /// before the audit).
    pub(crate) fn held_by_wall_clock<P: consensus::Parameters>(
        &self,
        params: &P,
        now: Option<OffsetDateTime>,
    ) -> bool {
        if !self.waits_for_wall_clock() {
            return false;
        }
        let (Some(now), Some(created), Some(wait)) = (now, self.created, self.expiry_wait(params))
        else {
            return false;
        };
        if created - now > CREATED_AHEAD_LIMIT {
            return false;
        }
        // (A creation time a little after `now` counts as no time passed.)
        now - created < wait
    }

    /// How long after a transaction this wallet built was created it counts whatever chain tip
    /// the server reports ([`Self::is_mined_or_unexpired_at`]): the target time of the blocks
    /// from the chain tip it was built on (its target height - 1) up to its expiry height, the
    /// time the height rule takes on a chain that keeps its target spacing. `None` without an
    /// expiry height.
    ///
    /// After NU7 (25 s blocks, expiry 120 blocks above the target) that is 121 x 25 s =
    /// 3,025 s, about 50 minutes; before it (75 s blocks, expiry 40 above the target) 41 x 75 s
    /// = 3,075 s; across the activation each block at its own height's spacing. For a ZIP 318
    /// canonical crossing, whose expiry is 30 to 60 days away, those 30 to 60 days; a crossing
    /// pays only the wallet, so the conflict rule never follows it and the wait only holds its
    /// inputs as long as the height rule would on such a chain.
    ///
    /// With an honest server the tip passes the expiry height about when the wait ends: the
    /// chain is as likely to be a few minutes early as late. Early, the send counts until the
    /// wait is over (shown pending a few minutes longer than the height rule alone would);
    /// late, the wait is over while the send still counts by height, and payments that pay
    /// out are refused for those minutes (`ResolutionOptions::waiting`: try again soon).
    ///
    /// # What the wait does not cover (the conflict rule does)
    ///
    /// It is counted from the tip the transaction was built on, which the server chose. A
    /// transaction built on a tip K blocks above the real chain's can be mined for K blocks
    /// longer than the wallet counts it: K x 25 s after NU7. The build checks bound K for a
    /// wallet that was synced a moment before (`MemoryWalletDb::unbuildable_tip`, under
    /// [`EXPIRY_TIP_SPAN_BLOCKS`]); for a wallet that was offline, or a server that gave false
    /// block times, only the tip ceiling does (`MemoryWalletDb::implausible_tip_time`, "What it
    /// does not bound"): after ten hours offline K is about 2,000, and such a transaction can
    /// be mined for about 14.8 hours after it was built. A server can also report the tip past
    /// the expiry height as soon as the wait is over, whatever K. In all of these the wallet
    /// shows the payment as expired and offers its inputs again while the real chain can
    /// still mine it. That makes no double payment: every payment after it must spend
    /// something of it (`earlier_sends.rs`, `MemoryWalletDb::unresolved_sends`), so the chain
    /// mines at most one of the two. (Until the conflict rule the wait was the only
    /// protection: counted from `EXPIRY_TIP_SPAN_BLOCKS` below the tip, with a quarter more
    /// and half an hour, 24,332 s or about 6.8 hours after NU7, so as to outlast the real
    /// chain for any K up to about 850.)
    pub fn expiry_wait<P: consensus::Parameters>(&self, params: &P) -> Option<time::Duration> {
        let expiry = self.expiry_height.filter(|e| u32::from(*e) != 0)?;
        // A transaction the wallet built has its target height; the height it was first
        // observed at is the same (`store_transaction_to_be_sent`).
        let target = self.target_height.map_or(self.min_observed_height, BlockHeight::from);
        let built_on = target.saturating_sub(1);
        let secs = consensus::target_time_between(params, built_on, expiry).as_secs();
        Some(time::Duration::seconds(i64::try_from(secs).unwrap_or(i64::MAX)))
    }
}

/// The most blocks a server can put a wallet's chain tip above the real chain's before the
/// wallet builds a transaction on it, where the times of the blocks the wallet held before are
/// true and the last of them is not older than a few minutes: `MemoryWalletDb::unbuildable_tip`
/// refuses a tip the wallet has not scanned, one that is less than half the target spacing per
/// block later than any block scanned below it, and one whose time is more than two hours
/// ahead of the clock, and 600 blocks at half of NU7's 25 s are a little over two hours.
///
/// The bound the build checks give, which they keep. The expiry rule's wait no longer counts
/// from this far below the tip (it did while the wait had to outlast the real chain): a
/// transaction built on a tip above the real chain's can be mined after the wallet stops
/// counting it, which the conflict rule (`earlier_sends.rs`) keeps from becoming a double
/// payment ([`TransactionEntry::expiry_wait`]). Not a bound for a wallet whose last real block
/// is older (it was offline), or whose block times are a server's inventions.
pub const EXPIRY_TIP_SPAN_BLOCKS: u32 = 600;

/// A creation time further than this after the clock's "now" is not believed (see
/// [`TransactionEntry::is_mined_or_unexpired_at`]).
const CREATED_AHEAD_LIMIT: time::Duration = time::Duration::days(1);

/// The wallet's transactions, keyed by txid.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TransactionTable(pub(crate) BTreeMap<TxId, TransactionEntry>);

impl TransactionTable {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, txid: &TxId) -> Option<&TransactionEntry> {
        self.0.get(txid)
    }

    /// Test-only: lets a test reproduce sqlite's direct SQL updates of a transaction row.
    #[cfg(test)]
    pub(crate) fn get_mut(&mut self, txid: &TxId) -> Option<&mut TransactionEntry> {
        self.0.get_mut(txid)
    }

    pub fn iter(&self) -> impl Iterator<Item = (&TxId, &TransactionEntry)> {
        self.0.iter()
    }

    pub(crate) fn contains(&self, txid: &TxId) -> bool {
        self.0.contains_key(txid)
    }

    /// `put_tx_meta`: records a transaction observed in a scanned block at `height`.
    ///
    /// `block_known` says whether `height` is in the wallet's `blocks` (it is during
    /// `put_blocks`, which inserts the block first).
    pub(crate) fn put_tx_meta(
        &mut self,
        txid: TxId,
        tx_index: u16,
        height: BlockHeight,
        block_known: bool,
    ) -> TxId {
        let entry = self
            .0
            .entry(txid)
            .or_insert_with(|| TransactionEntry::new(txid, height));
        entry.block = block_known.then_some(height);
        entry.mined_height = Some(height);
        entry.tx_index = Some(tx_index);
        entry.min_observed_height = entry.min_observed_height.min(height);
        entry.confirmed_unmined_at_height = None;
        txid
    }

    /// `put_tx_data`: records the full data of a transaction.
    pub(crate) fn put_tx_data(
        &mut self,
        tx: &Transaction,
        fee: Option<Zatoshis>,
        created_at: Option<OffsetDateTime>,
        target_height: Option<TargetHeight>,
        observed_height: BlockHeight,
    ) -> Result<TxId, Error> {
        let txid = tx.txid();
        let mut raw = vec![];
        tx.write(&mut raw)?;
        let raw = (raw, tx.consensus_branch_id());
        // A coinbase transaction is always at index 0 of its block.
        let coinbase_index = tx
            .transparent_bundle()
            .and_then(|b| b.is_coinbase().then_some(0u16));

        match self.0.entry(txid) {
            Entry::Vacant(e) => {
                let mut entry = TransactionEntry::new(txid, observed_height);
                entry.tx_index = coinbase_index;
                entry.created = created_at;
                entry.expiry_height = Some(tx.expiry_height());
                entry.raw = Some(raw);
                entry.fee = fee;
                entry.target_height = target_height;
                e.insert(entry);
            }
            Entry::Occupied(mut e) => {
                // ON CONFLICT: created and target_height are only set on insert.
                let entry = e.get_mut();
                entry.expiry_height = Some(tx.expiry_height());
                entry.raw = Some(raw);
                entry.fee = fee.or(entry.fee);
                entry.tx_index = entry.tx_index.or(coinbase_index);
                entry.min_observed_height = entry.min_observed_height.min(observed_height);
            }
        }
        Ok(txid)
    }

    /// The transaction row written by `put_transparent_output`: inserted if absent; on
    /// conflict the block is kept if set, a known mined height replaces the stored one (an
    /// unknown one does not erase it: un-mining is truncation's job), the minimum observed
    /// height decreases, and a known mined height clears `confirmed_unmined_at_height`.
    #[cfg(feature = "transparent-inputs")]
    pub(crate) fn upsert_for_transparent_output(
        &mut self,
        txid: TxId,
        mined_height: Option<BlockHeight>,
        block_known: bool,
        observation_height: BlockHeight,
    ) {
        let block = mined_height.filter(|_| block_known);
        let entry = self
            .0
            .entry(txid)
            .or_insert_with(|| TransactionEntry::new(txid, observation_height));
        entry.block = entry.block.or(block);
        entry.mined_height = mined_height.or(entry.mined_height);
        entry.min_observed_height = entry.min_observed_height.min(observation_height);
        if mined_height.is_some() {
            entry.confirmed_unmined_at_height = None;
        }
    }

    /// Records a mined height learned from a status query or a decrypted transaction
    /// (`set_transaction_status(Mined)`). `block_known` as for [`Self::put_tx_meta`].
    pub(crate) fn set_mined(&mut self, txid: &TxId, height: BlockHeight, block_known: bool) {
        if let Some(entry) = self.0.get_mut(txid) {
            entry.min_observed_height = entry
                .min_observed_height
                .min(entry.mined_height.unwrap_or(height))
                .min(height);
            entry.mined_height = Some(height);
            entry.confirmed_unmined_at_height = None;
            if block_known {
                entry.block = Some(height);
            }
        }
    }

    /// Records that the transaction was observed as not mined as of `chain_tip`
    /// (`set_transaction_status(NotInMainChain | TxidNotRecognized)`).
    pub(crate) fn set_unmined_at(&mut self, txid: &TxId, chain_tip: BlockHeight) {
        if let Some(entry) = self.0.get_mut(txid) {
            if entry.mined_height.is_none() {
                entry.confirmed_unmined_at_height = Some(chain_tip);
            }
        }
    }

    /// `update_tx_fee`.
    pub(crate) fn update_fee(&mut self, txid: &TxId, fee: Zatoshis) -> Result<(), Error> {
        self.0
            .get_mut(txid)
            .map(|entry| entry.fee = Some(fee))
            .ok_or(Error::TransactionNotFound(*txid))
    }

    /// `put_zip318_classification`.
    pub(crate) fn put_zip318_classification(
        &mut self,
        txid: &TxId,
        classification: Zip318Classification,
    ) -> Result<(), Error> {
        self.0
            .get_mut(txid)
            .map(|entry| entry.zip318 = classification)
            .ok_or_else(|| {
                Error::CorruptedData(format!(
                    "ZIP 318 classification names transaction {txid}, which does not exist"
                ))
            })
    }

    /// `set_tx_trust`.
    pub(crate) fn set_trusted(&mut self, txid: &TxId, trusted: bool) -> Result<(), Error> {
        self.0
            .get_mut(txid)
            .map(|entry| entry.trusted = trusted)
            .ok_or(Error::TransactionNotFound(*txid))
    }

    /// Un-mines one transaction, as [`Self::unmine_above`] does: its block, mined height and
    /// index are cleared. Used when a spend seen in a scanned block contradicts a mined status
    /// the server claimed for it (audit 2026-11-14, INFO-mark_spent).
    pub(crate) fn unmine(&mut self, txid: &TxId) {
        if let Some(entry) = self.0.get_mut(txid) {
            entry.block = None;
            entry.mined_height = None;
            entry.tx_index = None;
        }
    }

    /// The transaction part of the repair rescan (audit 2026-11-14, REPAIR).
    ///
    /// Every transaction is un-mined, whatever its height: a mined height comes from a
    /// scanned block (all discarded) or from the server's word, which can also name a height
    /// below the birthday that no rescan would ever check.
    ///
    /// A transaction this wallet did not create also forgets when it may still be mined
    /// (reviewer R3). Its expiry height came from raw data the server supplied (0: never
    /// expires), and its first observation from the height the server reported it at (an
    /// inflated tip puts that far above the real chain). Either would keep the notes of a
    /// transaction that does not exist counted, and the notes it claims to spend hidden,
    /// after the repair: so the expiry becomes unknown and the first observation height 0,
    /// which together read as "expired" (`is_mined_or_unexpired_for`) until the rescan finds
    /// the transaction in a block again (`put_tx_meta`); raw data fetched again restores the
    /// expiry (`put_tx_data`). Transactions the wallet created keep both: it built them, and
    /// one still in the mempool must keep its inputs spent.
    ///
    /// A kept transaction that no block scan finds again (one that only funds or spends a
    /// transparent output of the wallet) would stay like this, and its history row pending,
    /// for good: `MemoryWalletDb::reset_for_rescan` queues a status request for each.
    pub(crate) fn reset_for_rescan(&mut self) {
        for entry in self.0.values_mut() {
            entry.block = None;
            entry.mined_height = None;
            entry.tx_index = None;
            if entry.created.is_none() {
                entry.expiry_height = None;
                entry.min_observed_height = BlockHeight::from_u32(0);
            }
        }
    }

    /// Un-mines every transaction mined above `height` (chain truncation): their block,
    /// mined height and index are cleared, as zcash_client_sqlite's `truncate_to_height`
    /// does, and the transactions stay in the wallet as unmined.
    pub(crate) fn unmine_above(&mut self, height: BlockHeight) {
        for entry in self.0.values_mut() {
            if entry.mined_height.is_some_and(|h| h > height) {
                entry.block = None;
                entry.mined_height = None;
                entry.tx_index = None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use time::{Duration, OffsetDateTime};
    use zcash_protocol::consensus::{BlockHeight, Network};

    use super::*;

    const NET: Network = Network::MainNetwork;
    /// Mainnet's NU7 activation height: 25 s blocks and a default expiry delta of 120 from it.
    const NU7: u32 = 3_543_405;

    fn h(n: u32) -> BlockHeight {
        BlockHeight::from_u32(n)
    }

    fn t0() -> OffsetDateTime {
        OffsetDateTime::from_unix_timestamp(1_800_000_000).unwrap()
    }

    /// A transaction the wallet built at `t0()` for `target`, expiring `delta` blocks above it.
    fn built(target: u32, delta: u32) -> TransactionEntry {
        let mut tx = TransactionEntry::new(TxId::from_bytes([1; 32]), h(target));
        tx.created = Some(t0());
        tx.target_height = Some(TargetHeight::from(h(target)));
        tx.expiry_height = Some(h(target + delta));
        tx
    }

    /// Audit 2026-11-14, M2: once the chain tip has passed the expiry height, a transaction
    /// the wallet built still counts (its inputs spent) until the wall-clock wait is over.
    #[test]
    fn wall_clock_keeps_a_built_send_unexpired_until_its_time() {
        let target = NU7 + 50_000;
        let tx = built(target, 120);
        let past_expiry = h(target + 122);
        assert!(!tx.is_mined_or_unexpired_for(&NET, past_expiry), "the height rule: expired");
        let wait = tx.expiry_wait(&NET).unwrap();

        let at = |after: Duration| tx.is_mined_or_unexpired_at(&NET, past_expiry, Some(t0() + after));
        assert!(at(Duration::minutes(10)), "ten minutes after the build it still counts");
        assert!(at(wait - Duration::seconds(1)));
        assert!(!at(wait), "released once the wait is over");
        assert!(!at(wait + Duration::seconds(1)));
        // Below its expiry height the height rule says unexpired, whatever the clock.
        assert!(tx.is_mined_or_unexpired_at(&NET, h(target + 120), Some(t0() + wait * 10)));
        assert!(tx.is_mined_or_unexpired_at(&NET, h(target + 120), None));
    }

    /// The lock length (review of M2, after the conflict rule): the wait is the height rule's
    /// own time, the target time of the blocks from the tip the wallet built on up to the
    /// expiry height; no longer 600 blocks more, a quarter and half an hour (24,332 s, about
    /// 6.8 hours, after NU7).
    #[test]
    fn wait_is_the_height_rules_time_from_the_tip_built_on() {
        // After NU7: 121 blocks of 25 s (the tip built on is the target - 1, the expiry 120
        // above the target), about 50 minutes.
        let tx = built(NU7 + 50_000, 120);
        assert_eq!(tx.expiry_wait(&NET), Some(Duration::seconds(121 * 25)));
        assert_eq!(tx.expiry_wait(&NET), Some(Duration::seconds(3_025)));
        // Ten minutes after the build the server's tip is past the expiry height: still
        // counted. Once the wait is over it no longer is, whatever the tip.
        let past = h(NU7 + 50_000 + 500);
        assert!(tx.is_mined_or_unexpired_at(&NET, past, Some(t0() + Duration::minutes(10))));
        assert!(tx.is_mined_or_unexpired_at(&NET, past, Some(t0() + Duration::seconds(3_024))));
        assert!(!tx.is_mined_or_unexpired_at(&NET, past, Some(t0() + Duration::seconds(3_025))));
        // Before the expiry height, the height rule holds it whatever the clock, as before.
        assert!(tx.is_mined_or_unexpired_at(&NET, h(NU7 + 50_000 + 120), Some(t0() + Duration::hours(7))));

        // Before NU7: 75 s blocks, expiry 40 above the target: 41 x 75 s.
        let tx = built(NU7 - 5_000, 40);
        assert_eq!(tx.expiry_wait(&NET), Some(Duration::seconds(3_075)));
        // Across the activation each block counts at its own height's spacing: built on
        // NU7 - 11 with the post-NU7 delta (the heights NU7 - 10 ..= NU7 - 1 at 75 s, NU7 ..=
        // NU7 + 110 at 25 s).
        let tx = built(NU7 - 10, 120);
        assert_eq!(tx.expiry_wait(&NET), Some(Duration::seconds(10 * 75 + 111 * 25)));
        // A ZIP 318 crossing's expiry, 30 to 60 days away: those days on a chain at its target
        // spacing (here 150,001 blocks of 25 s, 43.4 days; before: a quarter more and 600
        // blocks, 54.5 days).
        let tx = built(NU7 + 50_000, 150_000);
        assert_eq!(tx.expiry_wait(&NET), Some(Duration::seconds(150_001 * 25)));
        let past = h(NU7 + 50_000 + 150_000 + 1);
        assert!(tx.is_mined_or_unexpired_at(&NET, past, Some(t0() + Duration::days(43))), "held while the wait runs");
        assert!(!tx.is_mined_or_unexpired_at(&NET, past, Some(t0() + Duration::seconds(150_001 * 25))));
        // An expiry height at or below the tip it was built on: no wait, the height rule alone.
        let mut late = built(NU7 + 50_000, 0);
        late.expiry_height = Some(h(NU7 + 50_000 - 1));
        assert_eq!(late.expiry_wait(&NET), Some(Duration::ZERO));
        assert!(!late.is_mined_or_unexpired_at(&NET, h(NU7 + 50_000), Some(t0())));
    }

    /// Where today's height rule alone decides, clock or not: a transaction the wallet did not
    /// build, one without an expiry height or that never expires, a wallet without a clock,
    /// and a creation time the clock cannot have seen.
    #[test]
    fn height_rule_alone_decides_without_creation_time_clock_or_expiry() {
        let target = NU7 + 50_000;
        let past_expiry = h(target + 122);
        let soon = Some(t0() + Duration::minutes(10));

        // Observed, not built: `created` is None.
        let mut observed = built(target, 120);
        observed.created = None;
        assert!(!observed.is_mined_or_unexpired_at(&NET, past_expiry, soon));
        assert!(observed.is_mined_or_unexpired_at(&NET, h(target + 120), soon));

        // No clock.
        let tx = built(target, 120);
        assert!(!tx.is_mined_or_unexpired_at(&NET, past_expiry, None));

        // Created "in the future" by more than a day: the clock was or is wrong.
        assert!(tx.is_mined_or_unexpired_at(&NET, past_expiry, Some(t0() - Duration::hours(23))));
        assert!(!tx.is_mined_or_unexpired_at(&NET, past_expiry, Some(t0() - Duration::hours(25))));

        // Expiry unknown: the default-delta guess from the first observation, as before.
        let mut unknown = built(target, 120);
        unknown.expiry_height = None;
        assert_eq!(unknown.expiry_wait(&NET), None);
        assert!(unknown.is_mined_or_unexpired_at(&NET, h(target + 120), soon));
        assert!(!unknown.is_mined_or_unexpired_at(&NET, h(target + 121), soon));
        // Expiry 0: never expires.
        let mut never = built(target, 120);
        never.expiry_height = Some(h(0));
        assert_eq!(never.expiry_wait(&NET), None);
        assert!(never.is_mined_or_unexpired_at(&NET, h(target + 1_000_000), None));

        // Mined: counted by its height, as before.
        let mut mined = built(target, 120);
        mined.mined_height = Some(h(target + 3));
        assert!(mined.is_mined_or_unexpired_at(&NET, past_expiry, None));
        assert!(!mined.waits_for_wall_clock());

        // A target height that was not stored: the first observation stands in.
        let mut no_target = built(target, 120);
        no_target.target_height = None;
        assert_eq!(no_target.expiry_wait(&NET), built(target, 120).expiry_wait(&NET));
    }
}
