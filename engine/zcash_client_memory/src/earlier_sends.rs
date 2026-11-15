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
//! The rule here takes the server out of that outcome: while such an earlier send is not
//! provably dead ([`MemoryWalletDb::unresolved_sends`]), a new payment must spend something
//! whose spending rules the earlier send out ([`UnresolvedSend`]'s conflict set): one of its
//! inputs (the two reveal the same nullifier, and the chain accepts a nullifier once), or an
//! output of a transaction that spent one of its inputs (spending that output needs that
//! transaction in the chain, which then holds the input's nullifier). Mined at most one of the
//! two, whatever the server does.
//!
//! The wallet stores no transaction that breaks the rule
//! ([`MemoryWalletDb::check_resolves_earlier_sends`], from `store_transactions_to_be_sent`, the
//! one place every built transaction goes through before it can be broadcast), and note
//! selection puts the notes that meet it first ([`MemoryWalletDb::required_conflict_notes`]).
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

impl<P: consensus::Parameters> MemoryWalletDb<P> {
    /// Sets the chain floor: a height the real chain has surely reached by now, from a known
    /// block and the device's clock (the app's `chainFloor`). An earlier send whose expiry
    /// height is at or below it can no longer be mined in any future block, and stops being an
    /// [`UnresolvedSend`]. `None` (the state of a new or decoded wallet): no send ends that
    /// way. Not persisted.
    ///
    /// The floor proves nothing about blocks already mined: a server that had the send mined
    /// and hides that from the wallet until the floor passes its expiry, and whose user pays
    /// the same recipient again after that, still gets both mined (see the module comment of
    /// `webzjs-wallet`'s `tests::earlier_sends`). It ends the rule so that a send no input of
    /// which can be spent any more (the payment that spent the last of them had no change)
    /// does not block every later payment for good.
    pub fn set_chain_floor(&mut self, floor: Option<BlockHeight>) {
        self.chain_floor = floor;
    }

    /// The chain floor ([`Self::set_chain_floor`]).
    pub fn chain_floor(&self) -> Option<BlockHeight> {
        self.chain_floor
    }

    /// The earlier sends a transaction to be mined at `target_height` must conflict with
    /// (audit 2026-11-14, M2). A transaction is one when
    ///
    /// - this wallet built it (`created`), it is not mined, and its raw bytes are stored;
    /// - it pays someone outside the wallet (a sent output to no account of the wallet): one
    ///   that pays only the wallet itself (a shielding, a transfer between its addresses) does
    ///   not pay anyone twice when it is mined late;
    /// - the wallet no longer counts it at `target_height` (the expiry rule with the wall
    ///   clock): before that its inputs are not offered, and its history row says pending;
    /// - its expiry height is above the chain floor ([`Self::set_chain_floor`]).
    ///
    /// Not a way out: a transaction that spent one of its inputs being mined. That is the
    /// server's word, and a server can claim it for a made-up transaction with one nullifier in
    /// one made-up block, so the rule follows such a transaction only through its outputs (a
    /// later payment that spends one of them needs it in the real chain). Neither is the end of
    /// the wall-clock wait or anything else measured from the server's heights.
    ///
    /// Empty for a wallet without a clock ([`Self::set_wall_clock`]).
    pub fn unresolved_sends(&self, target_height: BlockHeight) -> Vec<UnresolvedSend> {
        if self.wall_clock.0.is_none() {
            return vec![];
        }
        self.tx_table
            .iter()
            .filter(|(_, tx)| self.is_unresolved_send(tx, target_height))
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

    fn is_unresolved_send(&self, tx: &TransactionEntry, target_height: BlockHeight) -> bool {
        tx.created().is_some()
            && tx.mined_height().is_none()
            && tx.raw().is_some()
            && tx
                .expiry_height()
                .is_some_and(|e| u32::from(e) != 0 && self.chain_floor.is_none_or(|floor| floor < e))
            && self.sent_notes.of_tx(&tx.txid()).any(|(_, o)| o.to_account_id().is_none())
            && !self.tx_mined_or_unexpired(tx, target_height)
    }

    /// The conflict set of the earlier send `tx` ([`UnresolvedSend`]): its spends, then, until
    /// nothing is added, the notes and transparent outputs received in any other transaction
    /// recorded as spending a note or output already in the set. With the wallet's notes among
    /// it.
    fn conflict_set(&self, tx: &TransactionEntry) -> (Spends, BTreeSet<NoteId>) {
        let mut set = tx.parse().ok().flatten().map(|raw| Spends::of(&raw)).unwrap_or_default();
        let mut notes = BTreeSet::new();
        let mut followed = BTreeSet::from([tx.txid()]);
        loop {
            for nf in &set.nullifiers {
                if let Some(rn) = self.received_notes.by_nullifier(nf) {
                    notes.insert(rn.note_id());
                }
            }
            let spenders: BTreeSet<TxId> = notes
                .iter()
                .flat_map(|n| self.received_notes.spends_of(n))
                .chain(set.outpoints.iter().flat_map(|o| self.transparent.spends_of(o)))
                .filter(|t| !followed.contains(*t))
                .copied()
                .collect();
            if spenders.is_empty() {
                return (set, notes);
            }
            for spender in spenders {
                followed.insert(spender);
                for rn in self.received_notes.iter().filter(|rn| rn.txid() == spender) {
                    notes.insert(rn.note_id());
                    if let Some(nf) = rn.nullifier() {
                        set.nullifiers.insert(*nf);
                    }
                }
                for o in self.transparent.iter().filter(|o| *o.outpoint.txid() == spender) {
                    set.outpoints.insert(o.outpoint.clone());
                }
            }
        }
    }

    /// Refuses to store transactions that leave an earlier send able to be mined with them
    /// (audit 2026-11-14, M2): for each transaction of `sent` that pays someone outside the
    /// wallet (or a TEX address's ephemeral one, the first of its two), every
    /// [`UnresolvedSend`] at its target height or the wallet's next height, whichever is
    /// greater, must have a spend in common with it, unless it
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
            // The earlier sends the wallet no longer counts now, not only at the height the
            // transaction was built for: one built while an earlier send still counted and
            // stored after it stopped (a PCZT signed and proven meanwhile) can be mined with it
            // as well.
            let next = self.chain_tip_height().map_or(BlockHeight::from_u32(0), |tip| tip + 1);
            let target = BlockHeight::from(sent_tx.target_height()).max(next);
            if let Some(open) = self
                .unresolved_sends(target)
                .into_iter()
                .find(|earlier| earlier.txid != sent_tx.tx().txid() && !earlier.conflict.meets(&spends))
            {
                return Err(Error::EarlierSendUnresolved { txid: open.txid, expiry_height: open.expiry_height });
            }
            passed.insert(sent_tx.tx().txid());
        }
        Ok(())
    }

    /// The notes of `account` in `pool` that a selection for a transaction at `target_height`
    /// must contain so that it conflicts with every [`UnresolvedSend`] it can conflict with
    /// from this pool: for each such send (in txid order) that no note picked so far meets, the
    /// oldest of `eligible` (notes the caller found spendable) in its conflict set.
    pub(crate) fn required_conflict_notes(&self, target_height: BlockHeight, eligible: &[NoteId]) -> BTreeSet<NoteId> {
        let mut required = BTreeSet::new();
        for earlier in self.unresolved_sends(target_height) {
            if required.iter().any(|n| earlier.is_conflict_note(n)) {
                continue;
            }
            if let Some(note) = eligible.iter().find(|n| earlier.is_conflict_note(n)) {
                required.insert(*note);
            }
        }
        required
    }

    /// For each [`UnresolvedSend`] at `target_height`, the shielded pools in which `account`
    /// holds a note of its conflict set that a selection for that height under `policy` would
    /// take (spendable, confirmed, its shard scanned); an empty set where it holds none, so
    /// that no payment this account builds now can rule that send out. For the caller to choose
    /// the pools a payment is built from (a selection drops a pool whose notes it does not
    /// need, whatever their order).
    pub fn unresolved_send_pools(
        &self,
        account: AccountId,
        target_height: TargetHeight,
        policy: ConfirmationsPolicy,
    ) -> Result<Vec<(UnresolvedSend, BTreeSet<ShieldedPool>)>, Error> {
        let earlier = self.unresolved_sends(BlockHeight::from(target_height));
        if earlier.is_empty() {
            return Ok(vec![]);
        }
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
                let pools = spendable.iter().filter(|(_, n)| e.is_conflict_note(n)).map(|(p, _)| *p).collect();
                (e, pools)
            })
            .collect())
    }

    /// The first [`UnresolvedSend`] at `target_height` that none of `inputs` (the notes a
    /// proposal spends) rules out, with its expiry height; `None` when they rule out all.
    pub fn unresolved_send_missed_by(&self, target_height: BlockHeight, inputs: &[NoteId]) -> Option<(TxId, BlockHeight)> {
        self.unresolved_sends(target_height)
            .into_iter()
            .find(|e| !inputs.iter().any(|n| e.is_conflict_note(n)))
            .map(|e| (e.txid, e.expiry_height))
    }
}
