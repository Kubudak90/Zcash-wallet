//! Earlier sends the wallet no longer counts but the chain may still mine, and the rule that a
//! new payment conflicts with each of them (audit 2026-11-14, M2, the conflict rule).
//!
//! A transaction this wallet built stops counting once the wallet's chain tip has passed its
//! expiry height and the wall-clock wait of the expiry rule is over
//! ([`TransactionEntry::is_mined_or_unexpired_at`]): its history row says "Expired", its inputs
//! are offered again. Both the tip and the blocks are the server's word. A server that withheld
//! the send and inflated the tip before the build (by more than the wait covers: a wallet that
//! was offline for hours), or that had it mined and hides that from the wallet, can still get it
//! mined after the user has paid again; then both payments are.
//!
//! The rule takes the server out of that outcome: once the wall-clock wait of such an earlier
//! send is over, and until it is mined or the chain floor reaches its expiry height
//! ([`MemoryWalletDb::unresolved_sends`]), a new payment must spend something whose spending
//! rules the earlier send out ([`UnresolvedSend`]'s conflict set): one of its inputs (the two
//! reveal the same nullifier, and the chain accepts a nullifier once), or an output of a
//! transaction this wallet built that spent one of them (spending that output needs that
//! transaction in the chain, which then holds the input's nullifier). Every link is proven from
//! the bytes the wallet built, never from what scanning recorded: which transaction a server's
//! compact block says spent a nullifier, and which transaction it says carried a note, are its
//! labels, and a server can attach both to a real payment to the wallet. While the earlier send
//! is followed, at most one of the two is mined, whatever the server does.
//!
//! The wallet stores no transaction that breaks the rule
//! ([`MemoryWalletDb::check_resolves_earlier_sends`], from `store_transactions_to_be_sent`, the
//! one place every built transaction goes through before it can be broadcast), and note
//! selection puts the notes that meet it first ([`MemoryWalletDb::required_conflict_notes`]).
//!
//! What it costs: when an input of an earlier send was spent by a transaction the wallet did not
//! build (another device with the same seed, or only a server's claim) and nothing the wallet
//! built leads on from it, no payment can rule that send out, and every payment that pays out is
//! refused until the chain floor reaches its expiry height (days: the floor trails the chain).
//! That is the price of not taking the server's word. The same holds while the tip a server
//! reports puts the earlier send back under its expiry height (its inputs are then locked
//! again): the switch is the clock, which a server cannot move.
//!
//! What it does not cover: a send the server had mined and hides from the wallet until the floor
//! passes its expiry height, after which the user pays the same recipient again; a send this
//! wallet has no record of (one made by another copy of the wallet, or before a restore from the
//! phrase); and a send the server reports as mined (reviewer, second pass). "Mined" is the
//! server's word too and ends the rule, because the wallet then shows the send as confirmed, not
//! as expired, and a user who sees that does not pay again. A server that shows it as expired,
//! and serves a reorg that has it mined just as the user pays again (who has not looked at the
//! history since), gets both mined. Nothing stored tells such a send from one that was mined on
//! time, so the engine cannot keep following it; what would cover it is in the app (showing, on
//! the confirmation step, a payment to the same recipient that changed state).
//!
//! Nothing here is stored: the set is derived from what every build since format version 1
//! keeps (the transactions the wallet built with their raw bytes, creation time and expiry, its
//! sent outputs, its notes and their spends), the wall clock and the chain floor (neither is
//! wallet data). A wallet without a clock (a decoded one, the backend test suite) applies none
//! of it, as it applies only the height rule for expiry.

use std::collections::BTreeSet;

use ::transparent::bundle::OutPoint;
use zcash_client_backend::{
    data_api::{
        SentTransaction,
        locking::{LockFilter, LockedInputPolicy},
        wallet::{ConfirmationsPolicy, TargetHeight},
    },
    wallet::{NoteId, Recipient},
};
use zcash_primitives::transaction::{Transaction, TxId};
use zcash_protocol::{
    ShieldedPool,
    consensus::{self, BlockHeight},
};

use crate::{AccountId, MemoryWalletDb, TransactionEntry, error::Error, types::nullifier::Nullifier};

/// What a transaction spends, as the chain's double-spend rule sees it: the nullifiers it
/// reveals and the transparent outputs it spends.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Spends {
    pub(crate) nullifiers: BTreeSet<Nullifier>,
    pub(crate) outpoints: BTreeSet<OutPoint>,
}

impl Spends {
    pub(crate) fn of(tx: &Transaction) -> Self {
        let mut spends = Spends::default();
        if let Some(bundle) = tx.sapling_bundle() {
            spends
                .nullifiers
                .extend(bundle.shielded_spends().iter().map(|s| Nullifier::Sapling(*s.nullifier())));
        }
        #[cfg(feature = "orchard")]
        {
            if let Some(bundle) = tx.orchard_bundle() {
                spends.nullifiers.extend(bundle.actions().iter().map(|a| Nullifier::Orchard(*a.nullifier())));
            }
            if let Some(bundle) = tx.ironwood_bundle() {
                spends.nullifiers.extend(bundle.actions().iter().map(|a| Nullifier::Ironwood(*a.nullifier())));
            }
        }
        if let Some(bundle) = tx.transparent_bundle() {
            spends.outpoints.extend(bundle.vin.iter().map(|input| input.prevout().clone()));
        }
        spends
    }

    fn meets(&self, other: &Spends) -> bool {
        !self.nullifiers.is_disjoint(&other.nullifiers) || !self.outpoints.is_disjoint(&other.outpoints)
    }
}

/// An earlier send of this wallet that the wallet no longer counts and that is not provably
/// dead ([`MemoryWalletDb::unresolved_sends`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UnresolvedSend {
    /// The earlier send.
    pub txid: TxId,
    /// The greatest height at which it can be mined.
    pub expiry_height: BlockHeight,
    /// Spending any of these rules it out: its own spends (from its raw bytes, dummy Orchard
    /// spends included, which nothing else ever reveals), and the notes and transparent outputs
    /// of this wallet received in a transaction that spent one of them, again and again.
    pub(crate) conflict: Spends,
    /// The wallet's notes among `conflict`.
    pub(crate) notes: BTreeSet<NoteId>,
}

impl UnresolvedSend {
    /// Whether spending `note` rules this send out.
    pub fn is_conflict_note(&self, note: &NoteId) -> bool {
        self.notes.contains(note)
    }
}

/// What a payment of one account can do about an [`UnresolvedSend`] now
/// ([`MemoryWalletDb::unresolved_send_pools`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolutionOptions {
    /// The pools holding a note of its conflict set that a selection would take now.
    pub pools: BTreeSet<ShieldedPool>,
    /// With no such pool: whether the account holds a note of the conflict set that is not
    /// spent but not spendable yet (a change note of its own payment, unmined or unconfirmed),
    /// so that a payment may go through in a few minutes. Otherwise nothing can rule the send
    /// out until the chain floor reaches its expiry height (or, while the tip is below that
    /// height, until it has passed it again).
    pub waiting: bool,
}

/// Whether `raw` creates `note`: its note commitment is the one at the note's output index in
/// the bundle of the note's pool.
fn creates_note(raw: &Transaction, note: &crate::ReceivedNote) -> bool {
    let index = usize::from(note.output_index());
    match (note.pool(), note.note()) {
        (ShieldedPool::Sapling, zcash_client_backend::wallet::Note::Sapling(n)) => raw
            .sapling_bundle()
            .and_then(|b| b.shielded_outputs().get(index))
            .is_some_and(|o| *o.cmu() == n.cmu()),
        #[cfg(feature = "orchard")]
        (ShieldedPool::Orchard, zcash_client_backend::wallet::Note::Orchard { note: n, .. }) => raw
            .orchard_bundle()
            .and_then(|b| b.actions().get(index))
            .is_some_and(|a| *a.cmx() == orchard::note::ExtractedNoteCommitment::from(n.commitment())),
        #[cfg(feature = "orchard")]
        (ShieldedPool::Ironwood, zcash_client_backend::wallet::Note::Orchard { note: n, .. }) => raw
            .ironwood_bundle()
            .and_then(|b| b.actions().get(index))
            .is_some_and(|a| *a.cmx() == orchard::note::ExtractedNoteCommitment::from(n.commitment())),
        _ => false,
    }
}

impl<P: consensus::Parameters> MemoryWalletDb<P> {
    /// Sets the chain floor: a height the real chain has surely reached by now, from a known
    /// block and the device's clock (the app's `chainFloor`). An earlier send whose expiry
    /// height is at or below it can no longer be mined in any future block, and stops being an
    /// [`UnresolvedSend`]. `None` (the state of a new or decoded wallet): no send ends that
    /// way. Not persisted.
    ///
    /// The floor proves nothing about blocks already mined: a server that had the send mined
    /// and hides that from the wallet until the floor passes its expiry, and whose user pays
    /// the same recipient again after that, still gets both mined (the module comment). It
    /// ends the rule so that a send nothing of which can be spent any more (its inputs spent by
    /// a transaction the wallet did not build, or by one of its own without change) does not
    /// block every later payment for good.
    pub fn set_chain_floor(&mut self, floor: Option<BlockHeight>) {
        self.chain_floor = floor;
    }

    /// The chain floor ([`Self::set_chain_floor`]).
    pub fn chain_floor(&self) -> Option<BlockHeight> {
        self.chain_floor
    }

    /// The earlier sends a new payment must conflict with (audit 2026-11-14, M2). A transaction
    /// is one when
    ///
    /// - this wallet built it (`created`), it is not mined, and its raw bytes are stored;
    /// - it pays someone outside the wallet (a sent output to no account of the wallet): one
    ///   that pays only the wallet itself (a shielding, a ZIP 318 crossing, a transfer between
    ///   its addresses) does not pay anyone twice when it is mined late;
    /// - the wall-clock wait of its expiry rule is over ([`TransactionEntry::expiry_wait`]; or
    ///   the clock is more than a day behind its creation time, where the expiry rule falls
    ///   back to the height rule);
    /// - its expiry height is above the chain floor ([`Self::set_chain_floor`]).
    ///
    /// Whether the chain tip is past its expiry height does not enter: a server can move the
    /// tip back below it (a reorg of a few blocks) after the wallet has shown the send as
    /// expired, and the send would then stop being followed just as the user pays again. While
    /// the tip is below its expiry height its inputs are locked again, so nothing can rule it
    /// out, and payments that pay out are refused until the tip has passed it once more or the
    /// floor reaches it. With an honest server the tip is past the expiry height long before the
    /// wait is over (about 50 minutes against 6.8 hours after NU7).
    ///
    /// Not a way out: a transaction that spent one of its inputs being mined. That is the
    /// server's word, and a server can claim it with one nullifier in one made-up block.
    ///
    /// Empty for a wallet without a clock ([`Self::set_wall_clock`]).
    pub fn unresolved_sends(&self) -> Vec<UnresolvedSend> {
        let Some(now) = self.wall_now() else {
            return vec![];
        };
        self.tx_table
            .iter()
            .filter(|(_, tx)| self.is_unresolved_send(tx, now))
            .map(|(txid, tx)| {
                let (conflict, notes) = self.conflict_set(tx);
                UnresolvedSend {
                    txid: *txid,
                    expiry_height: tx.expiry_height().expect("checked by is_unresolved_send"),
                    conflict,
                    notes,
                }
            })
            .collect()
    }

    fn is_unresolved_send(&self, tx: &TransactionEntry, now: time::OffsetDateTime) -> bool {
        tx.created().is_some()
            && tx.mined_height().is_none()
            && tx.raw().is_some()
            && tx
                .expiry_height()
                .is_some_and(|e| u32::from(e) != 0 && self.chain_floor.is_none_or(|floor| floor < e))
            && self.sent_notes.of_tx(&tx.txid()).any(|(_, o)| o.to_account_id().is_none())
            && !tx.held_by_wall_clock(&self.params, Some(now))
    }

    /// The raw transaction of an entry this wallet built, if it is stored, parses, and is the
    /// transaction the entry is for (its txid, which commits to everything the rule reads:
    /// nullifiers, note commitments, transparent inputs and outputs). The raw bytes of an entry
    /// can be replaced by a fetched copy of the same transaction (`put_tx_data`), never by
    /// another one, and `created` is set only by `store_transaction_to_be_sent`.
    fn own_raw(&self, tx: &TransactionEntry) -> Option<Transaction> {
        if tx.created().is_none() {
            return None;
        }
        tx.parse().ok().flatten().filter(|raw| raw.txid() == tx.txid())
    }

    /// The conflict set of the earlier send `tx` ([`UnresolvedSend`]): its spends, from its raw
    /// bytes; then, until nothing is added, for every transaction this wallet built that spends
    /// something in the set (by its own raw bytes), the wallet's notes that are outputs of it
    /// (their note commitments at their output indexes in those bytes) and the wallet's
    /// transparent outputs of it. With the wallet's notes among it.
    ///
    /// The spend records (`spends_of`) only suggest which transactions to look at; a
    /// transaction they name that the wallet did not build, or whose bytes do not spend
    /// anything in the set, is not followed, and a note the wallet records as received in a
    /// followed transaction joins only if that transaction creates it.
    fn conflict_set(&self, tx: &TransactionEntry) -> (Spends, BTreeSet<NoteId>) {
        let mut set = self.own_raw(tx).map(|raw| Spends::of(&raw)).unwrap_or_default();
        let mut notes = BTreeSet::new();
        let mut followed = BTreeSet::from([tx.txid()]);
        loop {
            for nf in &set.nullifiers {
                if let Some(rn) = self.received_notes.by_nullifier(nf) {
                    notes.insert(rn.note_id());
                }
            }
            let suggested: BTreeSet<TxId> = notes
                .iter()
                .flat_map(|n| self.received_notes.spends_of(n))
                .chain(set.outpoints.iter().flat_map(|o| self.transparent.spends_of(o)))
                .filter(|t| !followed.contains(*t))
                .copied()
                .collect();
            let mut grew = false;
            for spender in suggested {
                let Some(raw) = self.tx_table.get(&spender).and_then(|t| self.own_raw(t)) else {
                    continue;
                };
                if !Spends::of(&raw).meets(&set) {
                    continue;
                }
                followed.insert(spender);
                grew = true;
                for rn in self.received_notes.iter().filter(|rn| rn.txid() == spender && creates_note(&raw, rn)) {
                    notes.insert(rn.note_id());
                    if let Some(nf) = rn.nullifier() {
                        set.nullifiers.insert(*nf);
                    }
                }
                let outputs = raw.transparent_bundle().map_or(0, |b| b.vout.len());
                for o in self
                    .transparent
                    .iter()
                    .filter(|o| *o.outpoint.txid() == spender && usize::try_from(o.outpoint.n()).is_ok_and(|n| n < outputs))
                {
                    set.outpoints.insert(o.outpoint.clone());
                }
            }
            if !grew {
                return (set, notes);
            }
        }
    }

    /// Refuses to store transactions that leave an earlier send able to be mined with them
    /// (audit 2026-11-14, M2): for each transaction of `sent` that pays someone outside the
    /// wallet (or a TEX address's ephemeral one, the first of its two), every
    /// [`UnresolvedSend`] must have a spend in common with it, unless it
    /// spends a transparent output of an earlier transaction of the same batch that passed
    /// (the second of a TEX pair: mined only after the first). Checked before anything is
    /// written; `Error::EarlierSendUnresolved` names the first earlier send left open.
    pub(crate) fn check_resolves_earlier_sends(&self, sent: &[SentTransaction<'_, AccountId>]) -> Result<(), Error> {
        let mut passed: BTreeSet<TxId> = BTreeSet::new();
        for sent_tx in sent {
            let pays_out = sent_tx.outputs().iter().any(|o| match o.recipient() {
                Recipient::External { .. } => true,
                #[cfg(feature = "transparent-inputs")]
                Recipient::EphemeralTransparent { .. } => true,
                _ => false,
            });
            if !pays_out {
                continue;
            }
            let spends = Spends::of(sent_tx.tx());
            if spends.outpoints.iter().any(|o| passed.contains(o.txid())) {
                passed.insert(sent_tx.tx().txid());
                continue;
            }
            if let Some(open) = self
                .unresolved_sends()
                .into_iter()
                .find(|earlier| earlier.txid != sent_tx.tx().txid() && !earlier.conflict.meets(&spends))
            {
                return Err(Error::EarlierSendUnresolved { txid: open.txid, expiry_height: open.expiry_height });
            }
            passed.insert(sent_tx.tx().txid());
        }
        Ok(())
    }

    /// The notes a selection from `eligible` (the notes of one pool the caller found spendable,
    /// oldest first) must contain so that it conflicts with every [`UnresolvedSend`] it can
    /// conflict with from them: for each such send (in txid order) that no note picked so far
    /// meets, the oldest of `eligible` in its conflict set.
    pub(crate) fn required_conflict_notes(&self, eligible: &[NoteId]) -> BTreeSet<NoteId> {
        let mut required = BTreeSet::new();
        for earlier in self.unresolved_sends() {
            if required.iter().any(|n| earlier.is_conflict_note(n)) {
                continue;
            }
            if let Some(note) = eligible.iter().find(|n| earlier.is_conflict_note(n)) {
                required.insert(*note);
            }
        }
        required
    }

    /// For each [`UnresolvedSend`]: the shielded pools in which `account` holds a note of its
    /// conflict set that a selection for `target_height` under `policy` would take (spendable,
    /// confirmed, its shard scanned), for the caller to choose the pools a payment is built from
    /// (a selection drops a pool whose notes it does not need, whatever their order); and, where
    /// there is none, whether one may become spendable soon ([`ResolutionOptions::waiting`]).
    pub fn unresolved_send_pools(
        &self,
        account: AccountId,
        target_height: TargetHeight,
        policy: ConfirmationsPolicy,
    ) -> Result<Vec<(UnresolvedSend, ResolutionOptions)>, Error> {
        let earlier = self.unresolved_sends();
        if earlier.is_empty() {
            return Ok(vec![]);
        }
        let target = BlockHeight::from(target_height);
        let mut spendable: Vec<(ShieldedPool, NoteId)> = vec![];
        if let Some(anchor_height) = self.anchor_height(target_height, policy.trusted()) {
            for pool in Self::shielded_pools() {
                for note in self.matching_eligible(
                    account,
                    *pool,
                    target_height,
                    anchor_height,
                    policy,
                    &[],
                    LockFilter::Policy(&LockedInputPolicy::Exclude),
                ) {
                    spendable.push((*pool, note));
                }
            }
        }
        Ok(earlier
            .into_iter()
            .map(|e| {
                let pools: BTreeSet<ShieldedPool> =
                    spendable.iter().filter(|(_, n)| e.is_conflict_note(n)).map(|(p, _)| *p).collect();
                // Not spendable now but not spent either (by anything that counts): a change
                // note of the wallet's own payment that is not mined or not confirmed yet.
                let waiting = pools.is_empty()
                    && e.notes.iter().any(|n| {
                        self.received_notes.get(n).is_some_and(|rn| {
                            rn.account_id() == account
                                && rn.value().is_some_and(|v| v > zcash_primitives::transaction::fees::zip317::MARGINAL_FEE)
                                && !self.is_note_spent(n, target)
                        })
                    });
                (e, ResolutionOptions { pools, waiting })
            })
            .collect())
    }

    /// The first [`UnresolvedSend`] that none of `inputs` (the notes a proposal spends) rules
    /// out, with its expiry height; `None` when they rule out all.
    pub fn unresolved_send_missed_by(&self, inputs: &[NoteId]) -> Option<(TxId, BlockHeight)> {
        self.unresolved_sends()
            .into_iter()
            .find(|e| !inputs.iter().any(|n| e.is_conflict_note(n)))
            .map(|e| (e.txid, e.expiry_height))
    }
}
