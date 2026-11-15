//! Audit 2026-11-14, M2, the conflict rule (`earlier_sends.rs`), over the test framework: an
//! earlier send the wallet no longer counts, and the payments after it.
//!
//! The framework's wallets have no clock; each test gives its wallet one, so that the rule
//! applies (as `webzjs-wallet` does for every wallet it opens). Sends go to an address of
//! another wallet unless a test says otherwise.

use std::collections::BTreeSet;
use std::convert::Infallible;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering::Relaxed};

use time::OffsetDateTime;
use zcash_client_backend::{
    data_api::{
        Account as _,
        error::Error as DataError,
        testing::{
            AddressType, TestBuilder, TestState, pool::ShieldedPoolTester, sapling::SaplingPoolTester,
            single_output_change_strategy,
        },
        wallet::{ConfirmationsPolicy, input_selection::GreedyInputSelector},
    },
    fees::StandardFeeRule,
    proposal::Proposal,
    wallet::{NoteId, OvkPolicy},
};
#[allow(deprecated)]
use zcash_client_backend::zip321::{Payment, TransactionRequest};
use zcash_keys::address::Address;
use zcash_primitives::{block::BlockHash, transaction::TxId};
use zcash_protocol::{
    ShieldedPool,
    consensus::BlockHeight,
    local_consensus::LocalNetwork,
    value::Zatoshis,
};

use super::hardening::SharedCache;
use crate::{MemoryWalletDb, earlier_sends::Spends, testing::TestMemDbFactory};

type St = TestState<SharedCache, MemoryWalletDb<LocalNetwork>, LocalNetwork>;

/// A wallet with a Sapling note of each of `values` (oldest first), and a clock (which the
/// test sets) at the test framework's.
fn wallet(values: &[u64]) -> (St, Arc<AtomicI64>) {
    wallet_with_cache(values, SharedCache::default())
}

/// [`wallet`], with a block cache the test keeps a handle to (to serve blocks as a server makes
/// them up).
fn wallet_with_cache(values: &[u64], cache: SharedCache) -> (St, Arc<AtomicI64>) {
    let mut st = TestBuilder::new()
        .with_data_store_factory(TestMemDbFactory::new())
        .with_block_cache(cache)
        .with_account_from_sapling_activation(BlockHash([0; 32]))
        .build();
    let dfvk = st.test_account_sapling().cloned().unwrap();
    let mut first = None;
    for value in values {
        let (h, _, _) = st.generate_next_block(&dfvk, AddressType::DefaultExternal, Zatoshis::const_from_u64(*value));
        first.get_or_insert(h);
    }
    st.scan_cached_blocks(first.unwrap(), values.len());
    // The test framework's clock (2025-02-25), at which the sends are created.
    let clock = Arc::new(AtomicI64::new(1_740_441_600));
    give_clock(&mut st, &clock);
    (st, clock)
}

fn give_clock(st: &mut St, clock: &Arc<AtomicI64>) {
    let secs = clock.clone();
    st.wallet_mut()
        .set_wall_clock(Some(Arc::new(move || OffsetDateTime::from_unix_timestamp(secs.load(Relaxed)).unwrap())));
}

fn someone_else(_: &St) -> Address {
    SaplingPoolTester::sk_default_address(&SaplingPoolTester::sk(&[0xf5; 32]))
}

fn propose(st: &mut St, to: &Address, value: u64) -> Proposal<StandardFeeRule, NoteId> {
    let account = st.test_account().unwrap().id();
    let request = TransactionRequest::new(vec![Payment::without_memo(
        to.to_zcash_address(st.network()),
        Zatoshis::const_from_u64(value),
    )])
    .unwrap();
    let change = single_output_change_strategy(StandardFeeRule::Zip317, None, ShieldedPool::Sapling);
    st.propose_transfer(account, &GreedyInputSelector::new(), &change, request, ConfirmationsPolicy::MIN)
        .unwrap()
}

/// Builds and stores the proposal's transaction; a refusal of the wallet database as its error.
fn build(st: &mut St, proposal: &Proposal<StandardFeeRule, NoteId>) -> Result<TxId, crate::Error> {
    let usk = st.test_account().unwrap().usk().clone();
    match st.create_proposed_transactions::<Infallible, _, Infallible, _>(&usk, OvkPolicy::Sender, proposal) {
        Ok(txids) => Ok(*txids.first()),
        Err(DataError::DataSource(e)) => Err(e),
        Err(e) => panic!("not a refusal of the wallet database: {e:?}"),
    }
}

fn pay(st: &mut St, value: u64) -> TxId {
    let to = someone_else(st);
    let proposal = propose(st, &to, value);
    build(st, &proposal).unwrap()
}

fn inputs(proposal: &Proposal<StandardFeeRule, NoteId>) -> BTreeSet<NoteId> {
    proposal
        .steps()
        .first()
        .shielded_inputs()
        .map(|i| i.notes().iter().map(|n| *n.internal_note_id()).collect())
        .unwrap_or_default()
}

fn spends(st: &St, txid: TxId) -> Spends {
    Spends::of(&st.wallet().tx_table.get(&txid).unwrap().parse().unwrap().unwrap())
}

/// Whether the two stored transactions reveal a nullifier in common: then the chain mines at
/// most one of them.
fn conflict(st: &St, a: TxId, b: TxId) -> bool {
    !spends(st, a).nullifiers.is_disjoint(&spends(st, b).nullifiers)
}

/// The notes of the wallet in the order they were received.
fn notes(st: &St) -> Vec<NoteId> {
    let mut v: Vec<_> = st.wallet().received_notes.iter().map(|n| (n.commitment_tree_position(), n.note_id())).collect();
    v.sort();
    v.into_iter().map(|(_, id)| id).collect()
}

fn target(st: &St) -> BlockHeight {
    st.wallet().chain_tip_height().unwrap() + 1
}

fn unresolved(st: &St) -> Vec<TxId> {
    st.wallet().unresolved_sends().into_iter().map(|u| u.txid).collect()
}

/// The chain passes the expiry height of every unmined send, and the clock the wall-clock wait
/// of each: the wallet no longer counts them.
fn release(st: &mut St, clock: &Arc<AtomicI64>) {
    let db = st.wallet();
    let (expiry, until) = db
        .tx_table
        .iter()
        .filter(|(_, t)| t.created().is_some() && t.mined_height().is_none())
        .map(|(_, t)| (t.expiry_height().unwrap(), t.created().unwrap() + t.expiry_wait(db.params()).unwrap()))
        .fold((BlockHeight::from_u32(0), OffsetDateTime::UNIX_EPOCH), |(e, u), (e2, u2)| (e.max(e2), u.max(u2)));
    let tip = db.chain_tip_height().unwrap();
    let n = u32::from(expiry).saturating_sub(u32::from(tip));
    for _ in 0..n {
        st.generate_empty_block();
    }
    if n > 0 {
        st.scan_cached_blocks(tip + 1, n as usize);
    }
    assert!(st.wallet().chain_tip_height().unwrap() >= expiry);
    // The test framework's clock (the creation time of what the wallet builds next) moves on
    // with the wallet's.
    let ahead = until.unix_timestamp() - clock.load(Relaxed);
    if ahead > 0 {
        st.clock().tick(std::time::Duration::from_secs(ahead as u64));
        clock.store(until.unix_timestamp(), Relaxed);
    }
}

fn earlier_send_unresolved(e: &crate::Error) -> bool {
    e.code() == Some("EarlierSendUnresolved")
}

/// When an earlier send is one the rule follows: once the wallet no longer counts it, until it
/// is mined or the chain floor is at its expiry height; never in a wallet without a clock.
#[test]
fn a_released_send_is_unresolved_until_mined_or_the_floor_reaches_its_expiry() {
    let (mut st, clock) = wallet(&[100_000, 100_000]);
    let c = pay(&mut st, 20_000);
    assert!(unresolved(&st).is_empty(), "counted (pending) until the chain passes its expiry");
    release(&mut st, &clock);
    assert_eq!(unresolved(&st), vec![c]);
    let expiry = st.wallet().tx_table.get(&c).unwrap().expiry_height().unwrap();

    // The chain floor: below the expiry height the send may still be mined; at it, no more.
    st.wallet_mut().set_chain_floor(Some(expiry - 1));
    assert_eq!(unresolved(&st), vec![c]);
    st.wallet_mut().set_chain_floor(Some(expiry));
    assert!(unresolved(&st).is_empty());
    st.wallet_mut().set_chain_floor(None);

    // No clock (a decoded wallet, the backend test suite): the rule does not apply.
    st.wallet_mut().set_wall_clock(None);
    assert!(unresolved(&st).is_empty());
    give_clock(&mut st, &clock);
    assert_eq!(unresolved(&st), vec![c]);

    // Mined: it is the payment, nothing to rule out.
    let (h, _) = st.generate_next_block_including(c);
    st.scan_cached_blocks(h, 1);
    assert!(unresolved(&st).is_empty());
}

/// A transaction that pays only the wallet's own internal address (a shielding) does not pay
/// anyone twice when it is mined late: it is stored while an unresolved send is open without
/// spending anything of it, and it is not followed once the wallet no longer counts it. A
/// payment to one of the wallet's external addresses is recorded like a payment to anyone
/// (the wallet does not trial-decrypt what it stores), so it is followed: needlessly, and on the
/// safe side.
#[test]
fn a_shielding_is_not_held_to_the_rule_nor_followed() {
    use ::transparent::{
        bundle::{OutPoint, TxOut},
        keys::TransparentKeyScope,
    };
    use zcash_client_backend::{data_api::{WalletRead, WalletWrite}, wallet::WalletTransparentOutput};
    use zcash_keys::keys::UnifiedAddressRequest;

    let (mut st, clock) = wallet(&[100_000]);
    let account = st.test_account().unwrap().id();
    let usk = st.test_account().unwrap().usk().clone();
    let c = pay(&mut st, 20_000);
    release(&mut st, &clock);
    assert_eq!(unresolved(&st), vec![c]);

    let taddr = *st
        .wallet()
        .get_last_generated_address_matching(account, UnifiedAddressRequest::AllAvailableKeys)
        .unwrap()
        .unwrap()
        .transparent()
        .unwrap();
    let utxo = WalletTransparentOutput::from_parts(
        OutPoint::new([0x11; 32], 0),
        TxOut::new(Zatoshis::const_from_u64(100_000), taddr.script().into()),
        Some(st.latest_cached_block().unwrap().height()),
        Some(account),
        Some(TransparentKeyScope::EXTERNAL),
        None,
    )
    .unwrap();
    st.wallet_mut().put_received_transparent_utxo(&utxo).unwrap();
    let change = single_output_change_strategy(StandardFeeRule::Zip317, None, ShieldedPool::Sapling);
    let shielding = *st
        .shield_transparent_funds(
            &GreedyInputSelector::new(),
            &change,
            Zatoshis::const_from_u64(10_000),
            &usk,
            &[taddr],
            account,
            ConfirmationsPolicy::MIN,
        )
        .expect("a shielding is stored although it spends nothing of C")
        .first();
    assert!(!conflict(&st, shielding, c));
    release(&mut st, &clock);
    assert_eq!(unresolved(&st), vec![c], "the shielding, expired too, is not followed");

    // A payment to the wallet's own external address: followed, as a payment to anyone.
    let own = Address::Sapling(Box::new(st.test_account_sapling().unwrap().default_address().1));
    let proposal = propose(&mut st, &own, 20_000);
    let to_self = build(&mut st, &proposal).unwrap();
    assert!(conflict(&st, to_self, c));
    release(&mut st, &clock);
    assert!(unresolved(&st).contains(&to_self));
}

/// The guarantee is in the store, not only in the selection: a payment proposed while the
/// earlier send still counted (it spends the other note) is refused once the earlier send no
/// longer counts, and nothing is stored; one proposed now spends the earlier send's input.
#[test]
fn a_payment_that_leaves_an_unresolved_send_open_is_not_stored() {
    let (mut st, clock) = wallet(&[100_000, 100_000]);
    let [a, b] = notes(&st)[..] else { unreachable!() };
    let c = pay(&mut st, 20_000);
    assert!(st.wallet().received_notes.spends_of(&a).any(|t| *t == c), "C spends the older note");
    let to = someone_else(&st);
    let early = propose(&mut st, &to, 20_000);
    assert_eq!(inputs(&early), BTreeSet::from([b]), "while C counts, its input is not offered");

    release(&mut st, &clock);
    let count = st.wallet().tx_table.iter().count();
    let refused = build(&mut st, &early).unwrap_err();
    assert!(earlier_send_unresolved(&refused), "{refused}");
    assert!(refused.to_string().starts_with("EarlierSendUnresolved: "), "{refused}");
    assert_eq!(st.wallet().tx_table.iter().count(), count, "nothing stored");

    let p = pay(&mut st, 20_000);
    assert!(conflict(&st, p, c), "P spends C's input");
}

/// Two earlier sends, withheld, spending different notes (the second was built while the first
/// held the older note). Without the rule (a wallet without a clock) a payment after both spends
/// only the older note, the first send's input, and leaves the second minable with it; with the
/// rule it spends an input of each.
#[test]
fn a_new_payment_spends_something_of_each_unresolved_send() {
    let (mut st, clock) = wallet(&[100_000, 100_000, 100_000]);
    let [a, b, _] = notes(&st)[..] else { unreachable!() };
    let x = pay(&mut st, 20_000);
    let c = pay(&mut st, 20_000);
    assert!(!conflict(&st, x, c));
    release(&mut st, &clock);
    assert_eq!(unresolved(&st).into_iter().collect::<BTreeSet<_>>(), BTreeSet::from([x, c]));

    let to = someone_else(&st);
    st.wallet_mut().set_wall_clock(None);
    let without = propose(&mut st, &to, 20_000);
    assert_eq!(inputs(&without), BTreeSet::from([a]), "without the rule: X's input only");
    give_clock(&mut st, &clock);
    let with = propose(&mut st, &to, 20_000);
    assert_eq!(inputs(&with), BTreeSet::from([a, b]), "with it: one input of each");

    let p = build(&mut st, &with).unwrap();
    assert!(conflict(&st, p, x) && conflict(&st, p, c));
}

/// The rule follows a payment that spent the earlier send's input through that payment's
/// change, not through the server's word that it was mined: while that payment X is pending,
/// nothing the wallet can spend rules C out, and a payment from another note is refused; once X
/// is mined, the next payment spends X's change, which exists only if X, and not C, is in the
/// chain.
#[test]
fn the_rule_follows_a_spend_of_the_earlier_input_through_its_change() {
    let (mut st, clock) = wallet(&[100_000, 100_000]);
    let account = st.test_account().unwrap().id();
    let c = pay(&mut st, 20_000);
    release(&mut st, &clock);
    let x = pay(&mut st, 10_000);
    assert!(conflict(&st, x, c), "X spends C's input");
    let x_change: Vec<NoteId> = st.wallet().received_notes.iter().filter(|n| n.txid() == x).map(|n| n.note_id()).collect();
    assert_eq!(x_change.len(), 1);

    // X pending: C's input is X's now, X's change is not mined.
    let pools = |st: &St| -> Vec<(TxId, BTreeSet<ShieldedPool>, bool)> {
        st.wallet()
            .unresolved_send_pools(account, target(st).into(), ConfirmationsPolicy::MIN)
            .unwrap()
            .into_iter()
            .map(|(u, o)| (u.txid, o.pools, o.waiting))
            .collect()
    };
    assert_eq!(pools(&st), vec![(c, BTreeSet::new(), true)], "nothing now; X's change, once mined");
    let to = someone_else(&st);
    let refused = propose(&mut st, &to, 10_000);
    let refused = build(&mut st, &refused).unwrap_err();
    assert!(earlier_send_unresolved(&refused), "{refused}");

    // X mined: its change rules C out.
    let (h, _) = st.generate_next_block_including(x);
    st.scan_cached_blocks(h, 1);
    assert_eq!(unresolved(&st), vec![c], "a mined X is not taken as C's end");
    assert_eq!(pools(&st), vec![(c, BTreeSet::from([ShieldedPool::Sapling]), false)]);
    let p2 = pay(&mut st, 10_000);
    let change_nf = *st.wallet().received_notes.get(&x_change[0]).unwrap().nullifier().unwrap();
    assert!(spends(&st, p2).nullifiers.contains(&change_nf), "P2 spends X's change");
    assert_eq!(st.wallet().unresolved_send_missed_by(&x_change), None);
}

/// A repair rescan keeps the wallet's own sends: an unresolved send stays one, and until the
/// rescan finds its input again nothing can be stored that pays out (its nullifiers come from
/// its raw bytes); afterwards a payment spends the input again.
#[test]
fn an_unresolved_send_stays_one_across_a_repair() {
    let (mut st, clock) = wallet(&[100_000, 100_000]);
    let c = pay(&mut st, 20_000);
    release(&mut st, &clock);
    let tip = st.wallet().chain_tip_height().unwrap();
    let reset = st.wallet_mut().reset_for_rescan().unwrap();
    assert_eq!(unresolved(&st), vec![c]);
    assert!(st.wallet().unresolved_sends()[0].notes.is_empty(), "its input is not found yet");
    let from = reset.rescan_from;
    st.scan_cached_blocks(from, usize::try_from(u32::from(tip) - u32::from(from) + 1).unwrap());
    assert_eq!(unresolved(&st), vec![c]);
    let p = pay(&mut st, 20_000);
    assert!(conflict(&st, p, c));
}

/// Nothing of the rule is wallet data: the floor is not encoded, a decoded wallet has neither
/// clock nor floor, and the golden blobs of the live build's format decode with the rule
/// computing over them and keep their bytes.
#[test]
fn the_rule_stores_nothing_and_reads_old_wallets() {
    use crate::testing::{GOLDEN_FUNDED, GOLDEN_MAINNET, funded_network};
    let (mut st, clock) = wallet(&[100_000, 100_000]);
    pay(&mut st, 20_000);
    release(&mut st, &clock);
    let encode = |db: &MemoryWalletDb<LocalNetwork>| {
        let mut b = vec![];
        db.encode(&mut b).unwrap();
        b
    };
    let before = encode(st.wallet());
    st.wallet_mut().set_chain_floor(Some(BlockHeight::from_u32(1)));
    assert!(encode(st.wallet()) == before, "the floor is not encoded");
    let copy = MemoryWalletDb::decode_new(&before, *st.network(), crate::PRUNING_DEPTH as usize).unwrap();
    assert_eq!(copy.chain_floor(), None);
    assert!(copy.unresolved_sends().is_empty(), "no clock: no rule");

    golden(GOLDEN_FUNDED, funded_network());
    golden(GOLDEN_MAINNET, zcash_protocol::consensus::Network::MainNetwork);
}

/// A golden blob decodes, the rule computes over it with a clock and a floor, and it encodes to
/// the bytes it encodes to without them.
fn golden<P: zcash_protocol::consensus::Parameters + Clone>(name: &str, network: P) {
    use crate::testing::golden_path;
    let bytes = std::fs::read(golden_path(name)).unwrap();
    let decode = || MemoryWalletDb::decode_new(&bytes, network.clone(), crate::PRUNING_DEPTH as usize).unwrap();
    let mut db = decode();
    db.set_wall_clock(Some(Arc::new(OffsetDateTime::now_utc)));
    db.set_chain_floor(Some(BlockHeight::from_u32(1)));
    let _ = db.unresolved_sends();
    let mut again = vec![];
    db.encode(&mut again).unwrap();
    let mut plain = vec![];
    decode().encode(&mut plain).unwrap();
    assert!(again == plain, "{name}: the same bytes with the rule as without");
}

/// Review of the conflict rule, F1, attack A: the server claims that a transaction the wallet
/// did not build spent C's input, and pays the wallet in it. The block holds C's input's
/// nullifier and outputs to the wallet, under a txid the server chose. Neither "it spent C's
/// input" nor "the wallet received these notes in it" is anything but the server's word, so
/// spending those notes rules nothing out: such a payment is not stored. (Before: those notes
/// joined C's conflict set, the selection took one, and the store let the payment through,
/// while the real chain can still mine C.)
#[test]
fn a_spend_of_the_earlier_input_the_wallet_did_not_build_leads_nowhere() {
    let (mut st, clock) = wallet(&[100_000, 100_000]);
    let [x, _] = notes(&st)[..] else { unreachable!() };
    let c = pay(&mut st, 20_000);
    release(&mut st, &clock);
    assert_eq!(unresolved(&st), vec![c]);

    // The server's block: a transaction spending x, paying the wallet 30,000 (and change to it).
    let dfvk = st.test_account_sapling().cloned().unwrap();
    let x_nf = match st.wallet().received_notes.get(&x).unwrap().nullifier().unwrap() {
        crate::types::nullifier::Nullifier::Sapling(nf) => *nf,
        _ => unreachable!("a Sapling note"),
    };
    let own = Address::Sapling(Box::new(dfvk.default_address().1));
    let (h, _) = st.generate_next_block_spending(&dfvk, (x_nf, Zatoshis::const_from_u64(100_000)), own, Zatoshis::const_from_u64(30_000));
    st.scan_cached_blocks(h, 1);
    let y: Vec<TxId> = st.wallet().received_notes.spends_of(&x).filter(|t| **t != c).copied().collect();
    assert_eq!(y.len(), 1, "the wallet took the server's word that x is spent");
    assert!(st.wallet().received_notes.iter().any(|n| n.txid() == y[0]), "and that it received notes in that transaction");

    // A payment now: nothing the wallet holds rules C out, and nothing will (the notes received
    // in the server's transaction do not count): blocked until the floor reaches C's expiry.
    let account = st.test_account().unwrap().id();
    let options = st.wallet().unresolved_send_pools(account, target(&st).into(), ConfirmationsPolicy::MIN).unwrap();
    assert_eq!(options.len(), 1);
    assert!(options[0].1.pools.is_empty() && !options[0].1.waiting, "{:?}", options[0].1);
    let count = st.wallet().tx_table.iter().count();
    let to = someone_else(&st);
    let proposal = propose(&mut st, &to, 20_000);
    let refused = build(&mut st, &proposal).unwrap_err();
    assert!(earlier_send_unresolved(&refused), "{refused}");
    assert_eq!(st.wallet().tx_table.iter().count(), count, "nothing stored");
}

/// Review of the conflict rule, F1, attack B: the wallet's own payment P1 spent C's input. The
/// server serves a block whose transaction carries P1's txid but a note to the wallet that P1
/// does not create (here an Orchard one; P1 has no Orchard outputs). The note is recorded as
/// received in P1, yet spending it does not need P1 in the chain: only notes whose commitments
/// are P1's own outputs, from the bytes the wallet built, follow C. A payment spending that note
/// is not stored; P1's real change, once mined, still rules C out.
#[test]
fn a_note_the_server_attributes_to_the_wallets_own_spend_leads_nowhere() {
    let cache = SharedCache::default();
    let (mut st, clock) = wallet_with_cache(&[100_000, 100_000], cache.clone());
    let c = pay(&mut st, 20_000);
    release(&mut st, &clock);
    let p1 = pay(&mut st, 10_000);
    assert!(conflict(&st, p1, c), "P1 spends C's input");

    // A real-looking Orchard note to the wallet, served under P1's txid.
    let orchard_fvk = st.test_account_orchard().cloned().unwrap();
    let (h, _, _) = st.generate_next_block(&orchard_fvk, AddressType::DefaultExternal, Zatoshis::const_from_u64(50_000));
    let mut block = cache.block(h);
    block.vtx[0].txid = p1.as_ref().to_vec();
    cache.put(block);
    st.scan_cached_blocks(h, 1);
    let planted: Vec<NoteId> = st
        .wallet()
        .received_notes
        .iter()
        .filter(|n| n.txid() == p1 && n.pool() == ShieldedPool::Orchard)
        .map(|n| n.note_id())
        .collect();
    assert_eq!(planted.len(), 1, "the note is recorded as received in P1");

    // A payment from the Orchard pool, which spends that note: not stored.
    let count = st.wallet().tx_table.iter().count();
    let to = someone_else(&st);
    let account = st.test_account().unwrap().id();
    let request = TransactionRequest::new(vec![Payment::without_memo(
        to.to_zcash_address(st.network()),
        Zatoshis::const_from_u64(20_000),
    )])
    .unwrap();
    let change = single_output_change_strategy(StandardFeeRule::Zip317, None, ShieldedPool::Orchard);
    let policy = zcash_client_backend::data_api::wallet::input_selection::SpendPolicy::shielded_pools([ShieldedPool::Orchard]);
    let proposal = st
        .propose_transfer_with_policy(account, &GreedyInputSelector::new(), &change, request, ConfirmationsPolicy::MIN, &policy)
        .unwrap();
    assert_eq!(inputs(&proposal), BTreeSet::from([planted[0]]), "it spends the planted note");
    let refused = build(&mut st, &proposal).unwrap_err();
    assert!(earlier_send_unresolved(&refused), "{refused}");
    assert_eq!(st.wallet().tx_table.iter().count(), count, "nothing stored");
    assert!(st.wallet().unresolved_sends().iter().all(|u| !u.is_conflict_note(&planted[0])));
}

/// Review of the conflict rule, F2: whether an earlier send is followed is decided by the clock,
/// not by the tip. The server raises the tip past C's expiry (C shows expired once its wait is
/// over, and the user goes to pay again), then serves a reorg that brings the tip back to C's
/// expiry height (truncation goes back up to 100 blocks, the expiry delta is 40 here, 120 after
/// NU7). C counts as pending again: its input is locked. Before, C was then no longer followed
/// and the payment was built from the other note and stored, while the real chain can still
/// mine C. Now C stays followed and the payment is refused until its input is offered again.
#[test]
fn a_tip_moved_back_below_the_expiry_does_not_end_the_rule() {
    use zcash_client_backend::data_api::WalletWrite;

    let (mut st, clock) = wallet(&[100_000, 100_000]);
    let c = pay(&mut st, 20_000);
    release(&mut st, &clock);
    let expiry = st.wallet().tx_table.get(&c).unwrap().expiry_height().unwrap();
    assert_eq!(unresolved(&st), vec![c]);

    st.wallet_mut().truncate_to_height(expiry - 1).unwrap();
    assert!(st.wallet().chain_tip_height().unwrap() < expiry, "the tip is below C's expiry again");
    assert!(st.wallet().tx_table.get(&c).unwrap().is_mined_or_unexpired_for(st.wallet().params(), target(&st)), "C counts by height");
    assert_eq!(unresolved(&st), vec![c], "and is still followed");

    let count = st.wallet().tx_table.iter().count();
    let to = someone_else(&st);
    let proposal = propose(&mut st, &to, 20_000);
    let refused = build(&mut st, &proposal).unwrap_err();
    assert!(earlier_send_unresolved(&refused), "{refused}");
    assert_eq!(st.wallet().tx_table.iter().count(), count, "nothing stored");
}
