//! Tests of the security audit of 2026-11-14 (findings M3, M7, M8, M9, L19 and the
//! informational ones), and the golden fixtures that freeze the stored wallet format.
//!
//! Golden fixtures (audit 2026-11-14, PRE-golden; reviewer R4): two blobs of serialization
//! format version 1, generated once by the `#[ignore]`d `write_golden_*` tests from a build
//! whose engine is the one the live wallet ships, and committed under `testdata/golden/`.
//! `golden_v1_blobs_decode_and_reencode_identically` checks on every run that this build
//! still opens them, writes them back byte for byte, and reads the same rows from them. A
//! change that alters the layout, refuses a value the live build stores, or changes what a
//! stored blob decodes to fails it. The funded fixture holds what a real wallet stores
//! (received notes in all three pools, a memo, change, a spent note, a wallet-created spend
//! with sent outputs and a memo, transparent outputs with a spend, an output lock, retrieval
//! requests, spend maps, raw transactions); the mainnet one (`mainnet_blocks.rs`) holds real
//! note commitment trees with every subtree root a server reports.

use std::path::PathBuf;

use zcash_client_backend::data_api::wallet::ConfirmationsPolicy;
use zcash_client_backend::data_api::WalletRead;
use zcash_protocol::{
    consensus::{BlockHeight, Network},
    local_consensus::LocalNetwork,
};

use crate::{FORMAT_VERSION, MemoryWalletDb, PRUNING_DEPTH};

/// The path of a golden fixture.
pub(crate) fn golden_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("testdata/golden").join(name)
}

pub(crate) const GOLDEN_MAINNET: &str = "wallet-v1-mainnet-0ac25a7.bin";
pub(crate) const GOLDEN_FUNDED: &str = "wallet-v1-funded-0ac25a7.bin";

/// The network of the funded fixture: upstream's test network with NU6 through NU6.3 active
/// from Sapling activation, so that the wallet can hold Ironwood notes.
pub(crate) fn funded_network() -> LocalNetwork {
    let activation = BlockHeight::from_u32(100_000);
    zcash_client_backend::data_api::testing::TestBuilder::<(), ()>::DEFAULT_NETWORK
        .activating_through(zcash_protocol::consensus::NetworkUpgrade::Nu6_3, activation)
        .unwrap()
}

/// What a decoded wallet holds, as counted by [`row_counts`].
#[derive(Debug, PartialEq, Eq)]
pub(super) struct RowCounts {
    pub(super) received_notes: usize,
    pub(super) sent_outputs: usize,
    pub(super) transactions: usize,
    pub(super) transparent_outputs: usize,
}

pub(super) fn row_counts<P: zcash_protocol::consensus::Parameters>(
    db: &MemoryWalletDb<P>,
) -> RowCounts {
    RowCounts {
        received_notes: db.received_notes.iter().count(),
        sent_outputs: db.sent_notes.iter().count(),
        transactions: db.tx_table.iter().count(),
        transparent_outputs: db.transparent.iter().count(),
    }
}

fn reencode<P: zcash_protocol::consensus::Parameters + Clone>(
    bytes: &[u8],
    params: P,
) -> MemoryWalletDb<P> {
    let db = MemoryWalletDb::decode_new(bytes, params, PRUNING_DEPTH as usize)
        .expect("the golden blob decodes");
    let mut again = vec![];
    db.encode(&mut again).expect("the decoded golden wallet encodes");
    assert!(again == bytes, "the golden blob does not re-encode byte for byte");
    db
}

/// The rows of the golden fixtures, recorded when they were generated (see the
/// `write_golden_*` tests, which print them).
const MAINNET_COUNTS: RowCounts = RowCounts {
    received_notes: 0,
    sent_outputs: 0,
    transactions: 1,
    transparent_outputs: 1,
};
const FUNDED_COUNTS: RowCounts = RowCounts {
    received_notes: 7,
    sent_outputs: 6,
    transactions: 8,
    transparent_outputs: 2,
};

/// Every blob format version 1 can hold, as the live build writes it, still opens, writes
/// back identically, and decodes to the same rows (audit 2026-11-14, PRE-golden).
#[test]
fn golden_v1_blobs_decode_and_reencode_identically() {
    assert_eq!(FORMAT_VERSION, 1, "the stored format version stays 1");

    let bytes = std::fs::read(golden_path(GOLDEN_MAINNET)).expect("the mainnet golden blob");
    let db = reencode(&bytes, Network::MainNetwork);
    db.get_wallet_summary(ConfirmationsPolicy::default())
        .expect("the mainnet golden wallet has a summary")
        .expect("its chain tip is known");
    assert_eq!(row_counts(&db), MAINNET_COUNTS);
    // Real trees: every subtree root the server reports, and scanned shards.
    assert!(!db.sapling.subtrees.is_empty());
    assert!(!db.orchard.subtrees.is_empty());
    assert!(!db.ironwood.subtrees.is_empty());
    assert!(!db.blocks.is_empty());

    let bytes = std::fs::read(golden_path(GOLDEN_FUNDED)).expect("the funded golden blob");
    let db = reencode(&bytes, funded_network());
    db.get_wallet_summary(ConfirmationsPolicy::default())
        .expect("the funded golden wallet has a summary")
        .expect("its chain tip is known");
    assert_eq!(row_counts(&db), FUNDED_COUNTS);
    funded::assert_holds_every_kind_of_row(&db);
}

/// The funded fixture: a wallet built through upstream's test framework, as a real wallet
/// fills it (scanning, sending, shielding, enhancement).
#[allow(deprecated)] // zcash_client_backend::zip321: the engine has no direct zip321 dependency.
pub(super) mod funded {
    #[allow(unused_imports)]
    use crate::outpoint::OutPointExt as _;
    use std::convert::Infallible;

    use ::transparent::{
        bundle::{OutPoint, TxOut},
    };
    use zcash_keys::keys::transparent::TransparentKeyScope;
    use zcash_client_backend::{
        data_api::{
            Account as _, WalletRead, WalletWrite,
            ll::LowLevelWalletWrite,
            locking::{LockOwner, OutputLockStore},
            testing::{
                AddressType, IronwoodFvk, TestBuilder, TestState, orchard::OrchardPoolTester,
                pool::ShieldedPoolTester, sapling::SaplingPoolTester, single_output_change_strategy,
            },
            wallet::{
                ConfirmationsPolicy, decrypt_and_store_transaction,
                input_selection::GreedyInputSelector,
            },
        },
        fees::StandardFeeRule,
        wallet::{OvkPolicy, OutputRef, WalletTransparentOutput},
        zip321::{Payment, TransactionRequest},
    };
    use zcash_keys::{address::Address, keys::UnifiedAddressRequest};
    use zcash_primitives::block::BlockHash;
    use zcash_protocol::{
        PoolType, ShieldedPool,
        local_consensus::LocalNetwork,
        memo::{Memo, MemoBytes},
        value::Zatoshis,
    };

    use super::*;
    use crate::{
        MemBlockCache,
        types::data_requests::TxQueryType,
        testing::TestMemDbFactory,
    };

    pub(in crate::testing) type FundedState =
        TestState<MemBlockCache, MemoryWalletDb<LocalNetwork>, LocalNetwork>;

    fn memo(text: &str) -> MemoBytes {
        MemoBytes::from(<Memo as std::str::FromStr>::from_str(text).expect("a short text memo"))
    }

    /// A wallet funded in all three pools, with a mined wallet-created spend (sent outputs
    /// with memos, change, a payment to itself enhanced with its memo), a mined shielding of a
    /// transparent output, an unspent transparent output, an unmined send waiting for its
    /// status, and an output lock.
    pub(in crate::testing) fn funded_wallet() -> FundedState {
        let mut st = TestBuilder::new()
            .with_network(funded_network())
            .with_data_store_factory(TestMemDbFactory::new())
            .with_block_cache(MemBlockCache::new())
            .with_account_from_sapling_activation(BlockHash([0; 32]))
            .build();
        let account = st.test_account().cloned().unwrap();
        let account_id = account.id();
        let usk = account.usk().clone();
        let sapling_fvk = st.test_account_sapling().cloned().unwrap();
        let orchard_fvk = st.test_account_orchard().cloned().unwrap();
        let network = *st.network();

        // Received notes in each pool, found by scanning.
        let (h1, _, _) =
            st.generate_next_block(&sapling_fvk, AddressType::DefaultExternal, Zatoshis::const_from_u64(300_000));
        st.generate_next_block(&orchard_fvk, AddressType::DefaultExternal, Zatoshis::const_from_u64(310_000));
        st.generate_next_block(
            &IronwoodFvk(orchard_fvk.clone()),
            AddressType::DefaultExternal,
            Zatoshis::const_from_u64(320_000),
        );
        st.scan_cached_blocks(h1, 3);

        // A wallet-created send from the Sapling pool: an external payment with a memo and a
        // payment to the wallet's own Sapling address with a memo, plus change.
        let external = SaplingPoolTester::sk_default_address(&SaplingPoolTester::sk(&[0xf5; 32]));
        let own = Address::Sapling(Box::new(sapling_fvk.default_address().1));
        let request = TransactionRequest::new(vec![
            Payment::new(
                external.to_zcash_address(&network),
                Some(Zatoshis::const_from_u64(50_000)),
                Some(memo("golden: to someone else")),
                None,
                None,
                vec![],
            )
            .unwrap(),
            Payment::new(
                own.to_zcash_address(&network),
                Some(Zatoshis::const_from_u64(40_000)),
                Some(memo("golden: to myself")),
                None,
                None,
                vec![],
            )
            .unwrap(),
        ])
        .unwrap();
        let input_selector = GreedyInputSelector::new();
        let change = single_output_change_strategy(StandardFeeRule::Zip317, None, ShieldedPool::Sapling);
        let proposal = st
            .propose_transfer(account_id, &input_selector, &change, request, ConfirmationsPolicy::MIN)
            .expect("the send is proposed");
        let send = *st
            .create_proposed_transactions::<Infallible, _, Infallible, _>(&usk, OvkPolicy::Sender, &proposal)
            .expect("the send is built")
            .first();
        let (h, _) = st.generate_next_block_including(send);
        st.scan_cached_blocks(h, 1);
        // Enhancement, as a sync pass does: the payment to itself gets its memo.
        let tx = st.wallet().get_transaction(send).unwrap().unwrap();
        decrypt_and_store_transaction(&network, st.wallet_mut(), &tx, Some(h)).unwrap();

        // A transparent output reported by a UTXO query, shielded by the wallet.
        let taddr = *st
            .wallet()
            .get_last_generated_address_matching(account_id, UnifiedAddressRequest::AllAvailableKeys)
            .unwrap()
            .unwrap()
            .transparent()
            .unwrap()
            .legacy()
            .unwrap();
        let utxo = |st: &FundedState, txid: [u8; 32], value: u64| {
            WalletTransparentOutput::from_parts(
                OutPoint::new(txid, 0),
                TxOut::new(Zatoshis::const_from_u64(value), taddr.script().into()),
                Some(st.latest_cached_block().unwrap().height()),
                Some(account_id),
                Some(TransparentKeyScope::EXTERNAL),
                None,
            )
            .unwrap()
        };
        let shielded_utxo = utxo(&st, [0x11; 32], 100_000);
        st.wallet_mut().put_received_transparent_utxo(&shielded_utxo).unwrap();
        let change = single_output_change_strategy(StandardFeeRule::Zip317, None, ShieldedPool::Sapling);
        let shielding = *st
            .shield_transparent_funds(
                &input_selector,
                &change,
                Zatoshis::const_from_u64(10_000),
                &zcash_client_backend::data_api::wallet::SpendingKeys::from_unified_spending_key(usk.clone()),
                &[taddr.into()],
                account_id,
                ConfirmationsPolicy::MIN,
            )
            .expect("the transparent output is shielded")
            .first();
        let (h, _) = st.generate_next_block_including(shielding);
        st.scan_cached_blocks(h, 1);
        // Enhancing the shielding queues the retrieval of its transparent input's transaction.
        let tx = st.wallet().get_transaction(shielding).unwrap().unwrap();
        decrypt_and_store_transaction(&network, st.wallet_mut(), &tx, Some(h)).unwrap();

        // A further transparent output, not yet spent.
        let unspent = utxo(&st, [0x22; 32], 70_000);
        st.wallet_mut().put_received_transparent_utxo(&unspent).unwrap();

        // An unmined send to an Orchard receiver (paid through Ironwood) waiting for its
        // status, as for a transaction the wallet cannot observe by scanning.
        let to = OrchardPoolTester::sk_default_address(&OrchardPoolTester::sk(&[0xf6; 32]));
        let request = TransactionRequest::new(vec![Payment::without_memo(
            to.to_zcash_address(&network),
            Zatoshis::const_from_u64(20_000),
        )])
        .unwrap();
        let change = single_output_change_strategy(StandardFeeRule::Zip317, None, ShieldedPool::Ironwood);
        let proposal = st
            .propose_transfer(account_id, &input_selector, &change, request, ConfirmationsPolicy::MIN)
            .expect("the pending send is proposed");
        let pending = *st
            .create_proposed_transactions::<Infallible, _, Infallible, _>(&usk, OvkPolicy::Sender, &proposal)
            .expect("the pending send is built")
            .first();
        st.wallet_mut().queue_tx_status(pending).unwrap();

        // An output lock on an unspent note.
        let locked = st
            .wallet()
            .received_notes
            .iter()
            .find(|rn| st.wallet().received_notes.spends_of(&rn.note_id()).next().is_none())
            .map(|rn| OutputRef::new(rn.txid(), PoolType::Shielded(rn.pool()), u32::from(rn.output_index())))
            .expect("an unspent note");
        let tip = st.wallet().chain_tip_height().unwrap();
        st.wallet_mut()
            .lock_outputs(&[locked], LockOwner::new([0x33; 32]), tip + 40)
            .unwrap();

        st
    }

    /// The funded wallet holds a row of every kind reviewer R4 lists.
    pub(in crate::testing) fn assert_holds_every_kind_of_row<P: zcash_protocol::consensus::Parameters>(
        db: &MemoryWalletDb<P>,
    ) {
        let notes: Vec<_> = db.received_notes.iter().collect();
        for pool in [ShieldedPool::Sapling, ShieldedPool::Orchard, ShieldedPool::Ironwood] {
            assert!(notes.iter().any(|rn| rn.pool() == pool), "a received {pool:?} note");
        }
        let nonempty = |m: Option<&MemoBytes>| m.is_some_and(|m| *m != MemoBytes::empty());
        assert!(notes.iter().any(|rn| nonempty(rn.memo())), "a received note with a memo");
        assert!(notes.iter().any(|rn| rn.is_change()), "a change note");
        assert!(notes.iter().any(|rn| rn.nullifier().is_some()), "a note with its nullifier");
        assert!(
            notes.iter().any(|rn| rn.commitment_tree_position().is_some()),
            "a note with its position"
        );
        assert!(db.received_notes.all_spends().next().is_some(), "a spent note");
        assert!(
            db.sent_notes.iter().any(|(_, s)| nonempty(s.memo())),
            "a sent output with a memo"
        );
        assert!(db.transparent.iter().count() >= 2, "transparent outputs");
        assert!(
            db.transparent.iter().any(|o| db.transparent.spends_of(o.outpoint()).next().is_some()),
            "a spent transparent output"
        );
        assert!(!db.output_locks.0.is_empty(), "an output lock");
        let kinds: Vec<_> = db.tx_retrieval_queue.iter().map(|(_, q, _)| q).collect();
        assert!(kinds.contains(&TxQueryType::Enhancement), "an enhancement request");
        assert!(kinds.contains(&TxQueryType::Status), "a status request");
        assert!(db.spend_maps.len() != (0, 0), "spend map entries");
        assert!(db.tx_table.iter().any(|(_, tx)| tx.raw().is_some()), "a raw transaction");
        assert!(
            db.tx_table.iter().any(|(_, tx)| tx.mined_height().is_none()),
            "an unmined transaction"
        );
    }

    /// Writes the funded golden fixture. Run once, at the commit named in the file name, with
    /// `-- --ignored write_golden_funded_v1`; then record the printed counts in
    /// `FUNDED_COUNTS`.
    #[test]
    #[ignore = "generates testdata/golden/wallet-v1-funded-*.bin"]
    fn write_golden_funded_v1() {
        let st = funded_wallet();
        assert_holds_every_kind_of_row(st.wallet());
        let mut bytes = vec![];
        st.wallet().encode(&mut bytes).unwrap();
        let path = golden_path(GOLDEN_FUNDED);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, &bytes).unwrap();
        eprintln!("{}: {} bytes, {:?}", path.display(), bytes.len(), row_counts(st.wallet()));
    }
}

/// A block cache the test keeps a handle to, so that it can replace blocks the way a reorg
/// does (`TestState::cache` needs zcash_client_backend's `unstable` feature).
#[derive(Clone, Default)]
pub(super) struct SharedCache(pub(super) std::sync::Arc<crate::MemBlockCache>);

impl SharedCache {
    pub(super) fn block(&self, height: BlockHeight) -> zcash_client_backend::proto::compact_formats::CompactBlock {
        self.0.find_block(height).expect("a cached block")
    }

    pub(super) fn put(&self, block: zcash_client_backend::proto::compact_formats::CompactBlock) {
        self.0 .0.write().unwrap().insert(block.height(), block);
    }
}

impl zcash_client_backend::data_api::testing::TestCache for SharedCache {
    type BsError = std::convert::Infallible;
    type BlockSource = crate::MemBlockCache;
    type InsertResult = super::MemBlockCacheInsertionResult;

    fn block_source(&self) -> &Self::BlockSource {
        &self.0
    }

    fn insert(&mut self, cb: &zcash_client_backend::proto::compact_formats::CompactBlock) -> Self::InsertResult {
        self.put(cb.clone());
        super::MemBlockCacheInsertionResult {
            txids: cb.vtx.iter().map(|tx| tx.txid()).collect(),
        }
    }

    fn truncate_to_height(&mut self, height: BlockHeight) {
        self.0 .0.write().unwrap().retain(|h, _| *h <= height);
    }
}

/// Audit 2026-11-14, M7: after a reorg, the same transaction (same txid) is mined again in a
/// block at the same height, behind another transaction, so its Sapling output lands one
/// position later and has a new nullifier. Truncation keeps the note and its old nullifier
/// (the transaction is only un-mined); the rescan must take the new nullifier and position
/// instead of failing every sync pass at that block.
#[test]
fn audit_m7_sapling_note_remined_at_another_position() {
    use zcash_client_backend::data_api::{
        Account as _,
        testing::{AddressType, TestBuilder, pool::ShieldedPoolTester, sapling::SaplingPoolTester},
    };
    use zcash_primitives::block::BlockHash;
    use zcash_protocol::{ShieldedPool, value::Zatoshis};

    let cache = SharedCache::default();
    let mut st = TestBuilder::new()
        .with_data_store_factory(super::TestMemDbFactory::new())
        .with_block_cache(cache.clone())
        .with_account_from_sapling_activation(BlockHash([0; 32]))
        .build();
    let account_id = st.test_account().unwrap().id();
    let dfvk = st.test_account_sapling().cloned().unwrap();
    let other = SaplingPoolTester::sk_to_fvk(&SaplingPoolTester::sk(&[0xf5; 32]));

    // An earlier block (so that block h - 1 is a checkpoint to truncate to), then block h with
    // the note that will be re-mined, then a block paying someone else, whose transaction the
    // reorg puts in front of it.
    let (h0, _, _) = st.generate_next_block(&dfvk, AddressType::DefaultExternal, Zatoshis::const_from_u64(10_000));
    let (h, _, _) = st.generate_next_block(&dfvk, AddressType::DefaultExternal, Zatoshis::const_from_u64(50_000));
    st.scan_cached_blocks(h0, 2);
    let (h_other, _, _) = st.generate_next_block(&other, AddressType::DefaultExternal, Zatoshis::const_from_u64(7_000));
    let (prev, original, extra) = (cache.block(h - 1), cache.block(h), cache.block(h_other));
    assert_eq!(original.vtx.len(), 1);
    let note_id = st
        .wallet()
        .received_notes
        .iter()
        .find(|rn| rn.txid() == original.vtx[0].txid())
        .map(|rn| rn.note_id())
        .expect("the note received in block h");
    let before = st.wallet().received_notes.get(&note_id).cloned().unwrap();
    let total = st.get_total_balance(account_id);
    assert_eq!(total, Zatoshis::const_from_u64(60_000));

    st.truncate_to_height(h - 1);

    // Block h again: the other transaction first, then the same transaction.
    let size = |b: &zcash_client_backend::proto::compact_formats::CompactBlock| {
        let m = b.chain_metadata.as_ref().unwrap();
        (m.sapling_commitment_tree_size, m.orchard_commitment_tree_size, m.ironwood_commitment_tree_size)
    };
    // Tree sizes at the end of blocks h - 1, h and h + 1; the other transaction adds x - o.
    let (p, o, x) = (size(&prev), size(&original), size(&extra));
    let mut reorged = original.clone();
    let mut first = extra.vtx[0].clone();
    first.index = 1;
    let mut second = original.vtx[0].clone();
    second.index = 2;
    reorged.vtx = vec![first, second];
    reorged.hash = vec![0x5a; 32];
    let meta = reorged.chain_metadata.as_mut().unwrap();
    meta.sapling_commitment_tree_size = o.0 + (x.0 - o.0);
    meta.orchard_commitment_tree_size = o.1 + (x.1 - o.1);
    meta.ironwood_commitment_tree_size = o.2 + (x.2 - o.2);
    assert_eq!(meta.sapling_commitment_tree_size, p.0 + 2, "one Sapling output each");
    cache.put(reorged);

    st.try_scan_cached_blocks(h, 1)
        .expect("the reorged block scans");

    let after = st.wallet().received_notes.get(&note_id).cloned().unwrap();
    assert_eq!(
        after.commitment_tree_position(),
        before.commitment_tree_position().map(|p| p + 1),
        "the note moved one position up"
    );
    assert_ne!(after.nullifier(), before.nullifier(), "the note has its new nullifier");
    assert!(st.wallet().received_notes.by_nullifier(before.nullifier().unwrap()).is_none());
    assert_eq!(
        st.wallet().received_notes.by_nullifier(after.nullifier().unwrap()).map(|rn| rn.note_id()),
        Some(note_id)
    );
    assert_eq!(after.pool(), ShieldedPool::Sapling);
    assert_eq!(st.get_total_balance(account_id), total, "the note counts once");
    assert_eq!(st.wallet().received_notes.iter().count(), 2);

    let mut bytes = vec![];
    st.wallet().encode(&mut bytes).unwrap();
    let decoded = MemoryWalletDb::decode_new(&bytes, *st.network(), PRUNING_DEPTH as usize).unwrap();
    let mut again = vec![];
    decoded.encode(&mut again).unwrap();
    assert!(bytes == again);
}

/// Audit 2026-11-14, INFO-mark_spent: the server claimed the wallet's own spend A of note N
/// mined (a status answer: a mined height, no scanned block), and then another device's
/// transaction B, which spends N, is mined in a scanned block (found there through its change
/// output) and enhanced. Marking N spent by B found two mined spenders and failed with "a
/// different mined transaction revealing ... nullifier" on every sync pass. The spend seen in
/// a scanned block wins: A is un-mined, and its status request becomes active again.
///
/// The scan itself cannot reveal B's spend here (N's nullifier leaves the scanner's set once a
/// spender counts as mined), so the failing call is enhancement's `store_decrypted_tx`, which
/// marks the spends of the full transaction.
#[test]
fn audit_info_status_mined_does_not_block_scanned_spend() {
    use std::convert::Infallible;

    use zcash_client_backend::{
        data_api::{
            Account as _, TransactionDataRequest, TransactionStatus, WalletWrite,
            testing::{
                AddressType, TestBuilder, TestState, pool::ShieldedPoolTester,
                sapling::SaplingPoolTester, single_output_change_strategy,
            },
            wallet::{
                ConfirmationsPolicy, decrypt_and_store_transaction,
                input_selection::GreedyInputSelector,
            },
        },
        fees::StandardFeeRule,
        wallet::OvkPolicy,
    };
    #[allow(deprecated)]
    use zcash_client_backend::zip321::{Payment, TransactionRequest};
    use zcash_primitives::{block::BlockHash, transaction::TxId};
    use zcash_protocol::{ShieldedPool, local_consensus::LocalNetwork, value::Zatoshis};

    type St = TestState<crate::MemBlockCache, MemoryWalletDb<LocalNetwork>, LocalNetwork>;
    let note_value = Zatoshis::const_from_u64(100_000);
    // Two devices with the same seed (the test framework's), funded by the same block.
    let device = || -> (St, BlockHeight) {
        let mut st = TestBuilder::new()
            .with_data_store_factory(super::TestMemDbFactory::new())
            .with_block_cache(crate::MemBlockCache::new())
            .with_account_from_sapling_activation(BlockHash([0; 32]))
            .build();
        let dfvk = st.test_account_sapling().cloned().unwrap();
        let (h, _, _) = st.generate_next_block(&dfvk, AddressType::DefaultExternal, note_value);
        st.scan_cached_blocks(h, 1);
        (st, h)
    };
    let send = |st: &mut St, value: u64| -> TxId {
        let account = st.test_account().cloned().unwrap();
        let to = SaplingPoolTester::sk_default_address(&SaplingPoolTester::sk(&[0xf5; 32]));
        let request = TransactionRequest::new(vec![Payment::without_memo(
            to.to_zcash_address(st.network()),
            Zatoshis::const_from_u64(value),
        )])
        .unwrap();
        let change = single_output_change_strategy(StandardFeeRule::Zip317, None, ShieldedPool::Sapling);
        let proposal = st
            .propose_transfer(account.id(), &GreedyInputSelector::new(), &change, request, ConfirmationsPolicy::MIN)
            .unwrap();
        *st.create_proposed_transactions::<Infallible, _, Infallible, _>(account.usk(), OvkPolicy::Sender, &proposal)
            .unwrap()
            .first()
    };
    let (mut st, h) = device();
    let (mut other_device, _) = device();
    let account_id = st.test_account().unwrap().id();
    let note_id = st.wallet().received_notes.iter().next().unwrap().note_id();
    assert_eq!(other_device.wallet().received_notes.iter().next().unwrap().note_id(), note_id);

    // This device's spend A of N, which the server then claims mined.
    let a = send(&mut st, 20_000);
    assert!(st.wallet().received_notes.spends_of(&note_id).any(|t| *t == a));
    // A status request for A (as for a transaction the wallet cannot observe by scanning),
    // dormant while A counts as mined.
    zcash_client_backend::data_api::ll::LowLevelWalletWrite::queue_tx_status(st.wallet_mut(), a).unwrap();
    st.wallet_mut().set_transaction_status(a, TransactionStatus::Mined(h + 5)).unwrap();
    assert_eq!(st.wallet().tx_table.get(&a).unwrap().mined_height(), Some(h + 5));
    assert!(!st.wallet().transaction_data_requests().unwrap().contains(&TransactionDataRequest::GetStatus(a)));

    // The other device's spend B of N is what the chain mines.
    let b = send(&mut other_device, 30_000);
    let b_tx = other_device.wallet().get_transaction(b).unwrap().unwrap();
    let (hb, _) = st.generate_next_block_from_tx(1, &b_tx);
    st.scan_cached_blocks(hb, 1);
    assert_eq!(st.wallet().tx_table.get(&b).unwrap().block(), Some(hb), "B was found by scanning");
    let network = *st.network();
    decrypt_and_store_transaction(&network, st.wallet_mut(), &b_tx, Some(hb))
        .expect("enhancing B stores its spend of N");

    assert!(st.wallet().received_notes.spends_of(&note_id).any(|t| *t == b), "N is spent by B");
    let a_row = st.wallet().tx_table.get(&a).unwrap();
    assert_eq!((a_row.mined_height(), a_row.block(), a_row.tx_index()), (None, None, None), "A is un-mined");
    let b_row = st.wallet().tx_table.get(&b).unwrap();
    assert_eq!((b_row.mined_height(), b_row.block()), (Some(hb), Some(hb)));
    assert!(
        st.wallet().transaction_data_requests().unwrap().contains(&TransactionDataRequest::GetStatus(a)),
        "A's status is asked again"
    );
    // N no longer counts. B's change (mined) does, and so does A's change while A is unmined
    // and unexpired: its expiry decides, as for any unmined transaction.
    let summary = st.wallet().get_wallet_summary(ConfirmationsPolicy::MIN).unwrap().unwrap();
    let balance = summary.account_balances().get(&account_id).unwrap();
    let change_of = |txid: TxId| -> u64 {
        st.wallet()
            .received_notes
            .iter()
            .filter(|rn| rn.txid() == txid)
            .map(|rn| rn.note().value().into_u64())
            .sum()
    };
    assert!(change_of(b) > 0 && change_of(a) > 0);
    assert_eq!(balance.total().into_u64(), change_of(a) + change_of(b));

    // A claim of A mined at a height the wallet has scanned (block known, but A not seen in
    // it: no index) is no stronger: A is un-mined again.
    st.wallet_mut().set_transaction_status(a, TransactionStatus::Mined(hb)).unwrap();
    let a_row = st.wallet().tx_table.get(&a).unwrap();
    assert_eq!((a_row.block(), a_row.tx_index()), (Some(hb), None));
    decrypt_and_store_transaction(&network, st.wallet_mut(), &b_tx, Some(hb)).unwrap();
    assert_eq!(st.wallet().tx_table.get(&a).unwrap().mined_height(), None);

    // Both spenders seen in scanned blocks is real corruption, and stays an error.
    {
        let a_row = st.wallet_mut().tx_table.get_mut(&a).unwrap();
        (a_row.block, a_row.mined_height, a_row.tx_index) = (Some(hb), Some(hb), Some(2));
    }
    assert!(decrypt_and_store_transaction(&network, st.wallet_mut(), &b_tx, Some(hb)).is_err());
}

/// Notes above MAX_MONEY (audit 2026-11-14, M8). A malicious server can hand the wallet a note
/// whose raw value no valid chain holds; zcash_client_backend's `Note::value()` panics on it,
/// which traps the wasm. New ones are refused when stored; ones the live build already
/// stored still decode and are skipped by every read.
pub(super) mod over_range_notes {
    use zcash_client_backend::{
        data_api::{
            Account as _, InputSource, TargetValue, WalletRead,
            ll::LowLevelWalletWrite,
            locking::LockFilter,
            testing::{AddressType, TestBuilder},
            wallet::{ConfirmationsPolicy, TargetHeight},
            NoteFilter,
        },
        wallet::{Note, NoteId, WalletOutput},
    };
    use incrementalmerkletree::Position;
    use zcash_primitives::block::BlockHash;
    use zcash_protocol::{
        ShieldedPool,
        value::{MAX_MONEY, Zatoshis},
    };

    use super::*;
    use crate::{Nullifier, types::notes::NewReceivedNote};

    /// `note` with its raw value replaced by `value`, which the value types would refuse.
    pub(in crate::testing) fn with_raw_value(note: &Note, value: u64) -> Note {
        match note {
            Note::Sapling(n) => Note::Sapling(sapling::Note::from_parts(
                n.recipient(),
                sapling::value::NoteValue::from_raw(value),
                *n.rseed(),
            )),
            Note::Orchard { note, pool } => {
                let rho = note.rho();
                let note = (0u8..)
                    .find_map(|b| {
                        let rseed = Option::from(orchard::note::RandomSeed::from_bytes([b; 32], &rho))?;
                        Option::from(orchard::Note::from_parts(
                            note.recipient(),
                            orchard::value::NoteValue::from_raw(value),
                            rho,
                            rseed,
                            note.version(),
                        ))
                    })
                    .expect("a valid note");
                Note::Orchard { note, pool: *pool }
            }
        }
    }

    /// Stores, bypassing the write check (as the live build stored it), a note of `value`
    /// next to `template` (same transaction, account, position and key scope), unspent, with
    /// a fresh nullifier. Returns its id.
    pub(in crate::testing) fn inject<P: zcash_protocol::consensus::Parameters>(
        db: &mut MemoryWalletDb<P>,
        template: NoteId,
        value: u64,
        nf_byte: u8,
    ) -> NoteId {
        let txid = db.received_notes.get(&template).expect("the template note").txid();
        inject_into(db, template, txid, 40 + u16::from(nf_byte), value, nf_byte)
    }

    /// As [`inject`], with the note stored as output `index` of transaction `txid`.
    pub(in crate::testing) fn inject_into<P: zcash_protocol::consensus::Parameters>(
        db: &mut MemoryWalletDb<P>,
        template: NoteId,
        txid: zcash_primitives::transaction::TxId,
        index: u16,
        value: u64,
        nf_byte: u8,
    ) -> NoteId {
        let t = db.received_notes.get(&template).cloned().expect("the template note");
        let note_id = NoteId::new(txid, t.pool(), index);
        let nf = match t.pool() {
            ShieldedPool::Sapling => Nullifier::Sapling(sapling::Nullifier([nf_byte; 32])),
            ShieldedPool::Orchard => Nullifier::Orchard(orchard_nf(nf_byte)),
            ShieldedPool::Ironwood => Nullifier::Ironwood(orchard_nf(nf_byte)),
        };
        db.received_notes
            .put(
                NewReceivedNote {
                    note_id,
                    account_id: t.account_id(),
                    note: with_raw_value(t.note(), value),
                    nf: Some(nf),
                    is_change: false,
                    memo: None,
                    commitment_tree_position: t.commitment_tree_position(),
                    recipient_key_scope: t.recipient_key_scope(),
                    address_id: t.address_id(),
                },
                None,
            )
            .expect("the crate-internal insert takes it");
        note_id
    }

    /// A valid Orchard-protocol nullifier ([b; 32] is a field element for b < 0x40).
    fn orchard_nf(b: u8) -> orchard::note::Nullifier {
        assert!(b < 0x40);
        Option::from(orchard::note::Nullifier::from_bytes(&[b; 32])).expect("a valid nullifier")
    }

    /// Everything a read path reports, for comparing a wallet with and without the
    /// over-range notes.
    fn reads<P: zcash_protocol::consensus::Parameters>(db: &MemoryWalletDb<P>) -> Vec<String> {
        let account = db.accounts.ids().next().unwrap();
        let tip = db.chain_tip_height().unwrap();
        let target = TargetHeight::from(tip + 1);
        let pools = [ShieldedPool::Sapling, ShieldedPool::Orchard, ShieldedPool::Ironwood];
        let mut out = vec![];
        for policy in [ConfirmationsPolicy::MIN, ConfirmationsPolicy::default()] {
            out.push(format!("{:?}", db.get_wallet_summary(policy).unwrap()));
            let notes = db
                .select_spendable_notes(
                    account,
                    TargetValue::AtLeast(Zatoshis::const_from_u64(1)),
                    &pools,
                    target,
                    policy,
                    &[],
                    LockFilter::Unfiltered,
                )
                .unwrap();
            out.push(format!("{notes:?}"));
            let notes = db
                .select_spendable_notes(
                    account,
                    TargetValue::AtLeast(Zatoshis::const_from_u64(MAX_MONEY)),
                    &pools,
                    target,
                    policy,
                    &[],
                    LockFilter::Unfiltered,
                )
                .unwrap();
            out.push(format!("{notes:?}"));
            let note = db
                .select_single_spendable_note(
                    account,
                    Zatoshis::const_from_u64(1),
                    &pools,
                    target,
                    policy,
                    &[],
                    LockFilter::Unfiltered,
                )
                .unwrap();
            out.push(format!("{note:?}"));
        }
        out.push(format!(
            "{:?}",
            db.select_unspent_notes(account, &pools, target, &[], LockFilter::Unfiltered).unwrap()
        ));
        for filter in [
            NoteFilter::ExceedsMinValue(Zatoshis::const_from_u64(1)),
            NoteFilter::ExceedsBalancePercentage(zcash_client_backend::data_api::BoundedU8::<99>::new_const(10)),
        ] {
            let meta = db
                .get_account_metadata(account, &filter, target, &[], LockFilter::Unfiltered)
                .unwrap();
            out.push(format!("{meta:?}"));
        }
        for (txid, _) in db.tx_table.iter() {
            let outputs: Vec<_> = db
                .get_received_outputs(*txid, target, ConfirmationsPolicy::MIN, zcash_client_backend::data_api::wallet::SpendPurpose::Payment)
                .unwrap()
                .iter()
                .map(|o| (o.pool_type(), o.output_index(), o.value()))
                .collect();
            out.push(format!("{outputs:?}"));
            out.push(format!("{:?}", db.funding_accounts_of(txid).unwrap()));
        }
        for rn in db.received_notes.iter() {
            let spendable = db
                .get_spendable_note(
                    &rn.txid(),
                    rn.pool(),
                    u32::from(rn.output_index()),
                    target,
                    LockFilter::Unfiltered,
                )
                .unwrap();
            out.push(format!("{:?} {}", rn.note_id(), spendable.is_some()));
        }
        out
    }

    /// Audit 2026-11-14, M8: storing a received note above MAX_MONEY is refused with code
    /// ServerDataRefused, before anything is written (a sync pass runs it inside
    /// `transactionally`, so the pass stores nothing). MAX_MONEY itself is a valid value.
    /// Not ValueOutOfRange: the stored wallet is as it was, so there is nothing to repair,
    /// and a server must not be able to talk a healthy wallet into a rescan (review of the
    /// fixes, item 3).
    #[test]
    fn audit_m8_put_refuses_note_above_max_money() {
        let mut st = TestBuilder::new()
            .with_data_store_factory(crate::testing::TestMemDbFactory::new())
            .with_block_cache(crate::MemBlockCache::new())
            .with_account_from_sapling_activation(BlockHash([0; 32]))
            .build();
        let account_id = st.test_account().unwrap().id();
        let dfvk = st.test_account_sapling().cloned().unwrap();
        let (h, _, _) = st.generate_next_block(&dfvk, AddressType::DefaultExternal, Zatoshis::const_from_u64(50_000));
        st.scan_cached_blocks(h, 1);
        let txid = st.wallet().received_notes.iter().next().unwrap().txid();

        let output = |value: u64, index: usize, nf: u8| {
            WalletOutput::from_parts(
                index,
                [0u8; 32].into(),
                sapling::Note::from_parts(
                    dfvk.default_address().1,
                    sapling::value::NoteValue::from_raw(value),
                    sapling::Rseed::AfterZip212([7; 32]),
                ),
                false,
                Position::from(100),
                Some(sapling::Nullifier([nf; 32])),
                account_id,
                Some(zip32::Scope::External),
            )
        };
        let notes = st.wallet().received_notes.clone();
        let addresses = format!("{:?}", st.wallet().addresses);
        for value in [MAX_MONEY + 1, u64::MAX] {
            let err = st
                .wallet_mut()
                .put_received_sapling_note(&output(value, 5, 0x77), txid, Some(h), None)
                .expect_err("an over-range note is refused");
            assert_eq!(err.code(), Some("ServerDataRefused"), "{err}");
            assert!(err.to_string().starts_with("ServerDataRefused: "), "{err}");
            assert_eq!(st.wallet().received_notes, notes, "nothing stored");
            assert_eq!(format!("{:?}", st.wallet().addresses), addresses, "no address row written");
        }
        st.wallet_mut()
            .put_received_sapling_note(&output(MAX_MONEY, 6, 0x78), txid, Some(h), None)
            .expect("MAX_MONEY itself is a valid value");
        let stored = st.wallet().received_notes.get(&NoteId::new(txid, ShieldedPool::Sapling, 6)).unwrap();
        assert_eq!(stored.value(), Some(Zatoshis::const_from_u64(MAX_MONEY)));
    }

    /// Audit 2026-11-14, M8, end to end through the scanner (review of the fixes, item 5): a
    /// compact block whose Sapling output decrypts, with the wallet's key, to a note of
    /// 2^64 - 1 zatoshis. The scan fails with code ServerDataRefused, nothing is stored (not
    /// the block either), and the same wallet scans the honest block at that height next.
    ///
    /// The output is made from a real one: a compact ciphertext is a stream cipher's without
    /// its tag, so flipping the eight value bytes changes the value the wallet decrypts, and
    /// the commitment is recomputed for the changed note, as a server that knows a wallet's
    /// address can do for any note it encrypts itself.
    #[test]
    fn audit_m8_compact_block_with_a_note_above_max_money_is_refused() {
        use zcash_client_backend::data_api::chain::error::Error as ChainError;

        let cache = SharedCache::default();
        let mut st = TestBuilder::new()
            .with_data_store_factory(crate::testing::TestMemDbFactory::new())
            .with_block_cache(cache.clone())
            .with_account_from_sapling_activation(BlockHash([0; 32]))
            .build();
        let dfvk = st.test_account_sapling().cloned().unwrap();
        let value = 50_000u64;
        let (h, _, _) = st.generate_next_block(&dfvk, AddressType::DefaultExternal, Zatoshis::const_from_u64(value));
        st.scan_cached_blocks(h, 1);
        let honest_note = st.wallet().received_notes.iter().next().cloned().unwrap();
        assert_eq!(honest_note.value(), Some(Zatoshis::const_from_u64(value)));

        // The next block, honest: an empty one. And the server's version of it, holding the
        // output of block h again with its value bytes flipped to 2^64 - 1.
        let (h1, _) = st.generate_empty_block();
        let honest_block = cache.block(h1);
        let Note::Sapling(crafted) = with_raw_value(honest_note.note(), u64::MAX) else {
            unreachable!("a Sapling note")
        };
        let mut tx = cache.block(h).vtx[0].clone();
        assert_eq!(tx.outputs.len(), 1);
        // The compact plaintext: lead byte, diversifier (11 bytes), value (8 bytes, little
        // endian), rseed.
        for (byte, flip) in tx.outputs[0].ciphertext[12..20].iter_mut().zip((value ^ u64::MAX).to_le_bytes()) {
            *byte ^= flip;
        }
        tx.outputs[0].cmu = crafted.cmu().to_bytes().to_vec();
        tx.txid = vec![0x4d; 32];
        tx.index = 1;
        let mut lying_block = honest_block.clone();
        lying_block.vtx = vec![tx];
        lying_block.chain_metadata.as_mut().unwrap().sapling_commitment_tree_size += 1;
        cache.put(lying_block);

        let before = {
            let mut b = vec![];
            st.wallet().encode(&mut b).unwrap();
            b
        };
        match st.try_scan_cached_blocks(h1, 1) {
            Err(ChainError::Wallet(e)) => {
                assert_eq!(e.code(), Some("ServerDataRefused"), "{e}");
                assert!(e.to_string().contains("note above MAX_MONEY"), "{e}");
            }
            other => panic!("expected the wallet to refuse the note, got {other:?}"),
        }
        let mut after = vec![];
        st.wallet().encode(&mut after).unwrap();
        assert!(after == before, "the refused pass stored nothing");
        assert_eq!(st.wallet().received_notes.iter().count(), 1);

        // Another server: the honest block at that height is scanned, and the wallet is the
        // one it was, one block on.
        cache.put(honest_block);
        st.scan_cached_blocks(h1, 1);
        assert_eq!(st.wallet().max_scanned_height(), Some(h1));
        assert_eq!(st.get_total_balance(st.test_account().unwrap().id()), Zatoshis::const_from_u64(value));
    }

    /// Audit 2026-11-14, M8: the same for the Orchard and Ironwood pools.
    #[test]
    fn audit_m8_orchard_note_above_max_money() {
        let mut db = MemoryWalletDb::decode_new(
            &std::fs::read(golden_path(GOLDEN_FUNDED)).unwrap(),
            funded_network(),
            PRUNING_DEPTH as usize,
        )
        .unwrap();
        for pool in [ShieldedPool::Orchard, ShieldedPool::Ironwood] {
            let t = db.received_notes.iter().find(|rn| rn.pool() == pool).cloned().unwrap();
            let Note::Orchard { note, pool: value_pool } = with_raw_value(t.note(), u64::MAX) else {
                unreachable!()
            };
            let output = WalletOutput::from_parts(
                60,
                [0u8; 32].into(),
                (note, value_pool),
                false,
                Position::from(100),
                Some(orchard_nf(0x31)),
                t.account_id(),
                Some(zip32::Scope::External),
            );
            let notes = db.received_notes.clone();
            let height = db.tx_table.get(&t.txid()).unwrap().mined_height();
            let err = match pool {
                ShieldedPool::Orchard => db.put_received_orchard_note(&output, t.txid(), height, None),
                _ => db.put_received_ironwood_note(&output, t.txid(), height, None),
            }
            .expect_err("an over-range note is refused");
            assert_eq!(err.code(), Some("ServerDataRefused"), "{pool:?}: {err}");
            assert_eq!(db.received_notes, notes, "{pool:?}: nothing stored");
        }
    }

    /// Audit 2026-11-14, M8: a wallet the live build already stored an over-range note in
    /// (one per pool, here in the funded golden wallet) still opens, writes back as it was,
    /// and every read (summary, note selection, account metadata, received outputs, funding
    /// accounts, spendable-note lookup) reports exactly what the wallet without those notes
    /// reports. Before: `Note::value()` panicked.
    #[test]
    fn audit_m8_legacy_poisoned_blob_opens() {
        let bytes = std::fs::read(golden_path(GOLDEN_FUNDED)).unwrap();
        let clean = MemoryWalletDb::decode_new(&bytes, funded_network(), PRUNING_DEPTH as usize).unwrap();
        let mut db = MemoryWalletDb::decode_new(&bytes, funded_network(), PRUNING_DEPTH as usize).unwrap();

        // Next to a note of each pool that counts as spendable, so that every read reaches
        // the injected one; and one more spent by a transaction, for the funding accounts.
        let mut injected = vec![];
        for (i, pool) in [ShieldedPool::Sapling, ShieldedPool::Orchard, ShieldedPool::Ironwood].into_iter().enumerate() {
            let template = db
                .received_notes
                .iter()
                .find(|rn| {
                    rn.pool() == pool
                        && rn.nullifier().is_some()
                        && db.tx_table.get(&rn.txid()).is_some_and(|t| t.block().is_some())
                })
                .map(|rn| rn.note_id())
                .unwrap_or_else(|| panic!("a mined {pool:?} note"));
            injected.push(inject(&mut db, template, u64::MAX, 0x10 + i as u8));
            injected.push(inject(&mut db, template, MAX_MONEY + 1, 0x20 + i as u8));
        }
        let (spent_note, spender) = db
            .received_notes
            .all_spends()
            .map(|(id, txs)| (*id, *txs.iter().next().unwrap()))
            .next()
            .unwrap();
        let spent_poisoned = inject(&mut db, spent_note, u64::MAX, 0x30);
        let nf = *db.received_notes.get(&spent_poisoned).unwrap().nullifier().unwrap();
        db.received_notes.mark_spent(&nf, spender, &db.tx_table).unwrap();
        for id in &injected {
            assert_eq!(db.received_notes.get(id).unwrap().value(), None);
        }

        let mut poisoned = vec![];
        db.encode(&mut poisoned).unwrap();
        let reopened = MemoryWalletDb::decode_new(&poisoned, funded_network(), PRUNING_DEPTH as usize)
            .expect("a wallet holding over-range notes still opens");
        let mut again = vec![];
        reopened.encode(&mut again).unwrap();
        assert!(again == poisoned, "it writes back as it was");
        assert_eq!(reopened.received_notes.iter().count(), clean.received_notes.iter().count() + 7);

        let expected = reads(&clean);
        let got = reads(&reopened);
        // The per-note lines differ by the injected notes, which are never spendable.
        let note_line = |l: &String| l.starts_with("NoteId");
        assert_eq!(
            got.iter().filter(|l| !note_line(l)).collect::<Vec<_>>(),
            expected.iter().filter(|l| !note_line(l)).collect::<Vec<_>>()
        );
        for id in injected.iter().chain([&spent_poisoned]) {
            assert!(got.contains(&format!("{id:?} false")), "{id:?} is not spendable");
        }
        for l in expected.iter().filter(|l| note_line(l)) {
            assert!(got.contains(l), "{l}");
        }
    }
}

/// Impossible amounts from the server (audit 2026-11-14, M3). One response of the UTXO query
/// cannot hold more than MAX_MONEY for an account; neither can one transaction's outputs:
/// such an answer is refused with code ServerDataRefused and nothing of it is stored (the
/// wallet is as it was: the app suggests another server, never a repair). A summary whose sum
/// overflows anyway (phantoms a live build stored across several passes) fails with code
/// ValueOutOfRange, which the app turns into a repair offer.
#[cfg(feature = "transparent-inputs")]
pub(super) mod impossible_amounts {
    #[allow(unused_imports)]
    use crate::outpoint::OutPointExt as _;
    use ::transparent::{
        address::TransparentAddress,
        bundle::{OutPoint, TxOut},
    };
    use zcash_keys::keys::transparent::TransparentKeyScope;
    use zcash_client_backend::{
        data_api::{
            Account as _, WalletRead, WalletWrite,
            chain::error::Error as ChainError,
            testing::{AddressType, TestBuilder, TestState},
            wallet::{ConfirmationsPolicy, decrypt_and_store_transaction},
        },
        wallet::WalletTransparentOutput,
    };
    use zcash_keys::keys::UnifiedAddressRequest;
    use zcash_primitives::{block::BlockHash, transaction::TxId};
    use zcash_protocol::{
        ShieldedPool,
        local_consensus::LocalNetwork,
        value::{MAX_MONEY, Zatoshis},
    };

    use super::*;
    use crate::AccountId;

    type St = TestState<crate::MemBlockCache, MemoryWalletDb<LocalNetwork>, LocalNetwork>;

    /// A wallet with a scanned block, its account and its transparent address.
    fn wallet() -> (St, AccountId, TransparentAddress) {
        let mut st = TestBuilder::new()
            .with_data_store_factory(crate::testing::TestMemDbFactory::new())
            .with_block_cache(crate::MemBlockCache::new())
            .with_account_from_sapling_activation(BlockHash([0; 32]))
            .build();
        let account_id = st.test_account().unwrap().id();
        let dfvk = st.test_account_sapling().cloned().unwrap();
        let (h, _, _) = st.generate_next_block(&dfvk, AddressType::DefaultExternal, Zatoshis::const_from_u64(50_000));
        st.scan_cached_blocks(h, 1);
        let taddr = *st
            .wallet()
            .get_last_generated_address_matching(account_id, UnifiedAddressRequest::AllAvailableKeys)
            .unwrap()
            .unwrap()
            .transparent()
            .unwrap()
            .legacy()
            .unwrap();
        (st, account_id, taddr)
    }

    fn utxo(st: &St, account_id: AccountId, taddr: TransparentAddress, txid: u8, value: u64) -> WalletTransparentOutput<AccountId> {
        WalletTransparentOutput::from_parts(
            OutPoint::new([txid; 32], 0),
            TxOut::new(Zatoshis::from_u64(value).unwrap(), taddr.script().into()),
            Some(st.latest_cached_block().unwrap().height()),
            Some(account_id),
            Some(TransparentKeyScope::EXTERNAL),
            None,
        )
        .unwrap()
    }

    /// What `sync::run` does before each UTXO query.
    fn new_response(st: &mut St) {
        let tip = st.latest_cached_block().unwrap().height();
        st.wallet_mut().update_chain_tip(tip).unwrap();
    }

    fn assert_value_out_of_range(e: &crate::Error) {
        assert_eq!(e.code(), Some("ValueOutOfRange"), "{e}");
        assert!(e.to_string().starts_with("ValueOutOfRange: "), "{e}");
    }

    /// The server's answer was refused and nothing of it stored: not a wallet to repair.
    fn assert_server_data_refused(e: &crate::Error) {
        assert_eq!(e.code(), Some("ServerDataRefused"), "{e}");
        assert!(e.to_string().starts_with("ServerDataRefused: "), "{e}");
        assert!(matches!(e, crate::Error::ServerDataRefused(_)), "{e:?}");
    }

    /// One response that pays an account more than MAX_MONEY is refused at the output that
    /// crosses it, which is not stored. Before: every output was stored.
    #[test]
    fn audit_m3_impossible_response_refused() {
        let (mut st, account_id, taddr) = wallet();
        new_response(&mut st);
        let first = utxo(&st, account_id, taddr, 0xa1, MAX_MONEY);
        st.wallet_mut().put_received_transparent_utxo(&first).expect("one output of MAX_MONEY is possible");
        let before = format!("{:?}", st.wallet().transparent);
        let second = utxo(&st, account_id, taddr, 0xa2, MAX_MONEY);
        let e = st.wallet_mut().put_received_transparent_utxo(&second).expect_err("the response holds 2 x MAX_MONEY");
        assert_server_data_refused(&e);
        assert!(st.wallet().transparent.get(second.outpoint()).is_none(), "not stored");
        assert_eq!(format!("{:?}", st.wallet().transparent), before);

        // The next response starts from zero.
        new_response(&mut st);
        st.wallet_mut().put_received_transparent_utxo(&second).expect("a new response");
    }

    /// Reviewer R1: a phantom output the live build already stored never blocks an honest
    /// output in a later response; the total is per response, not over the stored set.
    #[test]
    fn audit_m3_stored_phantom_does_not_block_honest_utxo() {
        let (mut st, account_id, taddr) = wallet();
        new_response(&mut st);
        let phantom = utxo(&st, account_id, taddr, 0xb1, MAX_MONEY);
        st.wallet_mut().put_received_transparent_utxo(&phantom).unwrap();

        // Saved and reopened, as after a restart: the stored phantom stays.
        let mut bytes = vec![];
        st.wallet().encode(&mut bytes).unwrap();
        let mut db = MemoryWalletDb::decode_new(&bytes, *st.network(), PRUNING_DEPTH as usize).unwrap();
        assert!(db.utxo_response_totals.is_empty(), "the response totals are not wallet data");
        for db in [st.wallet_mut(), &mut db] {
            let tip = db.chain_tip_height().unwrap();
            db.update_chain_tip(tip).unwrap();
            // The server reports the phantom again, and an honest 1 ZEC output.
            db.put_received_transparent_utxo(&phantom).expect("the stored phantom again");
            let honest = WalletTransparentOutput::from_parts(
                OutPoint::new([0xb2; 32], 0),
                TxOut::new(Zatoshis::const_from_u64(100_000_000), taddr.script().into()),
                Some(tip),
                Some(account_id),
                Some(TransparentKeyScope::EXTERNAL),
                None,
            )
            .unwrap();
            db.put_received_transparent_utxo(&honest).expect("an honest output is stored");
            assert!(db.transparent.get(honest.outpoint()).is_some());
        }
    }

    /// An outpoint reported again in the same response counts once.
    #[test]
    fn audit_m3_reported_again_not_counted() {
        let (mut st, account_id, taddr) = wallet();
        new_response(&mut st);
        let big = utxo(&st, account_id, taddr, 0xc1, MAX_MONEY - 1_000);
        st.wallet_mut().put_received_transparent_utxo(&big).unwrap();
        st.wallet_mut().put_received_transparent_utxo(&big).expect("the same outpoint again");
        st.wallet_mut().put_received_transparent_utxo(&big).expect("and again");
        let small = utxo(&st, account_id, taddr, 0xc2, 1_000);
        st.wallet_mut().put_received_transparent_utxo(&small).expect("exactly MAX_MONEY in all");
        let more = utxo(&st, account_id, taddr, 0xc3, 1);
        assert_server_data_refused(&st.wallet_mut().put_received_transparent_utxo(&more).unwrap_err());
    }

    /// Phantoms stored across two passes (each response possible on its own) make the
    /// summary overflow: that is an error with code ValueOutOfRange, also after a save and
    /// load. Before: Balance(Overflow), without a code.
    #[test]
    fn audit_m3_summary_overflow_has_code() {
        let (mut st, account_id, taddr) = wallet();
        for txid in [0xd1, 0xd2] {
            new_response(&mut st);
            let phantom = utxo(&st, account_id, taddr, txid, MAX_MONEY);
            st.wallet_mut().put_received_transparent_utxo(&phantom).unwrap();
        }
        let mut bytes = vec![];
        st.wallet().encode(&mut bytes).unwrap();
        let db = MemoryWalletDb::decode_new(&bytes, *st.network(), PRUNING_DEPTH as usize)
            .expect("the wallet still opens");
        for db in [st.wallet(), &db] {
            for policy in [ConfirmationsPolicy::MIN, ConfirmationsPolicy::default()] {
                let e = db.get_wallet_summary(policy).expect_err("the stored outputs sum above MAX_MONEY");
                assert_value_out_of_range(&e);
            }
        }
    }

    /// Two in-range notes whose sum exceeds MAX_MONEY, in one pool and across pools: the
    /// summary fails with code ValueOutOfRange. Before: Balance(Overflow), without a code.
    #[test]
    fn audit_m3_shielded_sum_overflow_has_code() {
        use super::over_range_notes::inject;

        let bytes = std::fs::read(golden_path(GOLDEN_FUNDED)).unwrap();
        let half = MAX_MONEY / 2 + 1;
        let template = |db: &MemoryWalletDb<LocalNetwork>, pool| {
            db.received_notes
                .iter()
                .find(|rn| rn.pool() == pool && db.received_notes.spends_of(&rn.note_id()).next().is_none())
                .map(|rn| rn.note_id())
                .unwrap()
        };
        for pools in [
            [ShieldedPool::Sapling, ShieldedPool::Sapling],
            [ShieldedPool::Sapling, ShieldedPool::Orchard],
            [ShieldedPool::Ironwood, ShieldedPool::Orchard],
        ] {
            let mut db = MemoryWalletDb::decode_new(&bytes, funded_network(), PRUNING_DEPTH as usize).unwrap();
            for (i, pool) in pools.into_iter().enumerate() {
                let t = template(&db, pool);
                inject(&mut db, t, half, 0x11 + i as u8);
            }
            let e = db
                .get_wallet_summary(ConfirmationsPolicy::MIN)
                .expect_err("the notes sum above MAX_MONEY");
            assert_value_out_of_range(&e);
        }
    }

    /// Reviewer R8: a raw transaction (enhancement) whose transparent outputs sum above
    /// MAX_MONEY exists on no valid chain, and is refused with nothing stored. Before: its
    /// outputs to the wallet were stored, and the summary overflowed.
    #[test]
    fn audit_m3_decrypted_tx_outputs_above_max_money_refused() {
        use zcash_primitives::transaction::{TransactionData, TxVersion};
        use zcash_protocol::consensus::BranchId;

        let (mut st, _, taddr) = wallet();
        let h = st.latest_cached_block().unwrap().height();
        let network = *st.network();
        let tx = |values: &[u64]| {
            TransactionData::<zcash_primitives::transaction::Authorized>::from_parts(
                TxVersion::V5,
                BranchId::for_height(&network, h),
                0,
                h + 40,
                Some(::transparent::bundle::Bundle::from_parts(
                    // An input the wallet does not know: the fee (which sums the outputs)
                    // cannot be computed, so nothing upstream adds the outputs up.
                    vec![::transparent::bundle::TxIn::from_parts(
                        OutPoint::new([0xee; 32], 0),
                        taddr.script().into(),
                        u32::MAX,
                    )],
                    values
                        .iter()
                        .map(|v| TxOut::new(Zatoshis::from_u64(*v).unwrap(), taddr.script().into()))
                        .collect(),
                    vec![],
                    vec![],
                    ::transparent::bundle::Authorized,
                )),
                None,
                None,
                None,
            )
            .unwrap()
            .freeze()
            .unwrap()
        };
        let crafted = tx(&[MAX_MONEY, 1]);
        let before = row_counts(st.wallet());
        let e = decrypt_and_store_transaction(&network, st.wallet_mut(), &crafted, Some(h))
            .expect_err("the outputs sum above MAX_MONEY");
        assert_server_data_refused(&e);
        assert_eq!(row_counts(st.wallet()), before, "nothing stored");
        assert!(st.wallet().tx_table.get(&crafted.txid()).is_none());

        // A transaction paying the wallet MAX_MONEY in all is possible, and stored.
        let possible = tx(&[MAX_MONEY - 5, 5]);
        decrypt_and_store_transaction(&network, st.wallet_mut(), &possible, Some(h)).unwrap();
        assert_eq!(
            st.wallet().transparent.iter().filter(|o| o.outpoint().txid() == possible.txid()).count(),
            2
        );
    }

    /// The same for a compact block: one transaction's transparent outputs to the wallet
    /// sum above MAX_MONEY. The scan fails with code ServerDataRefused and stores nothing.
    /// Before: the outputs were stored, and the summary overflowed.
    #[test]
    fn audit_m3_compact_tx_outputs_above_max_money_refused() {
        let (mut st, _, taddr) = wallet();
        let max = Zatoshis::const_from_u64(MAX_MONEY);
        let (h, _, txid) = st.generate_next_block_transparent(&[], &[(taddr, max), (taddr, Zatoshis::const_from_u64(1))]);
        let before = row_counts(st.wallet());
        match st.try_scan_cached_blocks(h, 1) {
            Err(ChainError::Wallet(e)) => assert_server_data_refused(&e),
            other => panic!("expected the wallet's ServerDataRefused, got {other:?}"),
        }
        assert_eq!(row_counts(st.wallet()), before, "nothing stored");
        assert!(st.wallet().tx_table.get(&TxId::from_bytes(*txid.as_ref())).is_none());
    }
}

/// Audit 2026-11-14, M9; reviewer R11: a wrong subtree root the server had the wallet store
/// makes `put_blocks` fail when a scanned block completes that subtree. The wallet starts
/// from a chain state whose Sapling tree holds 2^16 - 1 notes, so one Sapling output
/// completes shard 0. The pass fails with code TreeConflict, which the app turns into a
/// repair offer, and stores nothing. Before: `Error::Other`, without a code.
#[test]
fn audit_m9_put_blocks_conflict_has_code() {
    use std::num::NonZeroU8;

    use incrementalmerkletree::{Hashable, Level, frontier::Frontier};
    use zcash_client_backend::data_api::{
        WalletCommitmentTrees,
        chain::{ChainState, CommitmentTreeRoot, error::Error as ChainError},
        testing::{AddressType, InitialChainState, TestBuilder},
    };
    use zcash_primitives::block::BlockHash;
    use zcash_protocol::{ShieldedPool, consensus::{NetworkUpgrade, Parameters as _}, value::Zatoshis};

    let mut st = TestBuilder::new()
        .with_data_store_factory(super::TestMemDbFactory::new())
        .with_block_cache(crate::MemBlockCache::new())
        .with_initial_chain_state(|rng, network| {
            let birthday = network.activation_height(NetworkUpgrade::Nu5).unwrap() + 1000;
            let (prior_sapling_roots, sapling_tree) =
                Frontier::random_with_prior_subtree_roots(rng, ((1u64 << 16) - 1).into(), NonZeroU8::new(16).unwrap());
            assert!(prior_sapling_roots.is_empty(), "shard 0 is not complete yet");
            InitialChainState {
                chain_state: ChainState::new(
                    birthday - 1,
                    BlockHash([5; 32]),
                    sapling_tree,
                    Frontier::empty(),
                    Frontier::empty(),
                ),
                prior_sapling_roots: vec![],
                prior_orchard_roots: vec![],
            }
        })
        .with_account_having_current_birthday()
        .build();
    let dfvk = st.test_account_sapling().cloned().unwrap();
    let (h, _, _) = st.generate_next_block(&dfvk, AddressType::DefaultExternal, Zatoshis::const_from_u64(50_000));

    // The server's wrong root of shard 0 (as a sync pass's put_sapling_subtree_roots stores it).
    st.wallet_mut()
        .put_sapling_subtree_roots(0, &[CommitmentTreeRoot::from_parts(h, sapling::Node::empty_root(Level::from(16)))])
        .expect("the wallet has no root of shard 0 yet");
    let before = {
        let mut b = vec![];
        st.wallet().encode(&mut b).unwrap();
        b
    };
    match st.try_scan_cached_blocks(h, 1) {
        Err(ChainError::Wallet(e)) => {
            assert_eq!(e.code(), Some("TreeConflict"), "{e}");
            assert!(e.to_string().starts_with("TreeConflict: "), "{e}");
            assert!(matches!(e, crate::Error::TreeConflict { pool: Some(ShieldedPool::Sapling), .. }), "{e:?}");
        }
        other => panic!("expected the wallet's TreeConflict, got {other:?}"),
    }
    let mut after = vec![];
    st.wallet().encode(&mut after).unwrap();
    assert!(after == before, "the failed pass stored nothing");
}

/// The repair rescan (audit 2026-11-14, REPAIR; reviewers R2, R3, R4, R6). `reset_for_rescan`
/// is what the app runs when the user accepts a repair offer (codes TreeConflict and
/// ValueOutOfRange): it discards what came from the chain or from the server's word alone and
/// queues a rescan from the birthday, keeping what only the wallet knows (the transactions it
/// built, sent outputs, memos, addresses). Nothing else calls it.
#[allow(deprecated)] // zcash_client_backend::zip321: the engine has no direct zip321 dependency.
pub(super) mod repair {
    #[allow(unused_imports)]
    use crate::outpoint::OutPointExt as _;
    use std::collections::{BTreeMap, BTreeSet};
    use std::convert::Infallible;
    use std::num::NonZeroU8;

    use ::transparent::{
        address::TransparentAddress,
        bundle::{OutPoint, TxOut},
    };
    use zcash_keys::keys::transparent::TransparentKeyScope;
    use incrementalmerkletree::{Hashable, Level, frontier::Frontier};
    use shardtree::{ShardTree, store::{ShardStore, memory::MemoryShardStore}};
    use zcash_client_backend::{
        data_api::{
            Account as _, InputSource, TransactionDataRequest, TransactionStatus,
            WalletCommitmentTrees, WalletRead, WalletTest, WalletWrite,
            chain::{ChainState, CommitmentTreeRoot, error::Error as ChainError},
            ll::LowLevelWalletWrite,
            locking::LockFilter,
            scanning::ScanPriority,
            testing::{
                AddressType, InitialChainState, TestBuilder, TestState, pool::ShieldedPoolTester,
                sapling::SaplingPoolTester, single_output_change_strategy,
            },
            wallet::{
                ConfirmationsPolicy, TargetHeight, decrypt_and_store_transaction,
                input_selection::GreedyInputSelector,
            },
        },
        fees::StandardFeeRule,
        wallet::{NoteId, OvkPolicy, WalletTransparentOutput},
        zip321::{Payment, TransactionRequest},
    };
    use zcash_keys::keys::UnifiedAddressRequest;
    use zcash_primitives::{
        block::BlockHash,
        transaction::{Transaction, TransactionData, TxId, TxVersion},
    };
    use zcash_protocol::{
        ShieldedPool,
        consensus::{BranchId, NetworkUpgrade, Parameters},
        local_consensus::LocalNetwork,
        value::{MAX_MONEY, Zatoshis},
    };

    use super::*;
    use super::funded::funded_wallet;
    use super::over_range_notes::{inject, inject_into};
    use crate::{
        AccountId, ReceivedNote, RescanReset, SentOutput, SentOutputId, TransactionEntry,
        types::{data_requests::TxQueryType, memory_wallet::PoolTree},
    };

    type St = TestState<crate::MemBlockCache, MemoryWalletDb<LocalNetwork>, LocalNetwork>;

    fn encoded<P: Parameters>(db: &MemoryWalletDb<P>) -> Vec<u8> {
        let mut bytes = vec![];
        db.encode(&mut bytes).unwrap();
        bytes
    }

    /// The wallet writes as serialization format version 1, and that blob decodes (with the
    /// decoder every build shares: `serialization.rs` is not touched by the repair) to a
    /// wallet that writes the same bytes. Returns the decoded wallet.
    fn assert_writes_v1<P: Parameters + Clone>(db: &MemoryWalletDb<P>) -> MemoryWalletDb<P> {
        let bytes = encoded(db);
        assert_eq!(FORMAT_VERSION, 1, "the stored format version stays 1");
        assert_eq!(bytes[16..20], 1u32.to_le_bytes(), "the blob says format version 1");
        let decoded = MemoryWalletDb::decode_new(&bytes, db.params().clone(), PRUNING_DEPTH as usize)
            .expect("the repaired blob decodes");
        assert!(encoded(&decoded) == bytes, "the repaired blob re-encodes byte for byte");
        decoded
    }

    fn tree_is_empty<H, const DEPTH: u8, const SHARD_HEIGHT: u8>(
        pool: &PoolTree<ShardTree<MemoryShardStore<H, BlockHeight>, DEPTH, SHARD_HEIGHT>, H>,
    ) -> bool
    where
        H: Hashable + Clone + PartialEq,
    {
        let store = pool.tree.store();
        pool.subtrees.is_empty()
            && store.get_shard_roots().unwrap().is_empty()
            && store.get_cap().unwrap().is_empty()
            && store.checkpoint_count().unwrap() == 0
    }

    /// What `reset_for_rescan` discards in every wallet: trees, subtree roots, blocks, spend
    /// maps, every mined height, every nullifier and tree position, every observation of an
    /// unspent output.
    fn assert_chain_state_discarded<P: Parameters>(db: &MemoryWalletDb<P>) {
        assert!(tree_is_empty(&db.sapling), "the Sapling tree and its subtree roots");
        assert!(tree_is_empty(&db.orchard), "the Orchard tree and its subtree roots");
        assert!(tree_is_empty(&db.ironwood), "the Ironwood tree and its subtree roots");
        assert!(db.blocks.is_empty(), "the scanned blocks");
        assert_eq!(db.spend_maps.len(), (0, 0), "the spend maps");
        for (txid, tx) in db.tx_table.iter() {
            assert_eq!((tx.mined_height(), tx.block(), tx.tx_index()), (None, None, None), "{txid} is unmined");
            if tx.created().is_none() {
                assert_eq!(tx.expiry_height(), None, "{txid}: a foreign expiry height");
                assert_eq!(tx.min_observed_height(), BlockHeight::from_u32(0), "{txid}: a foreign observation");
            }
        }
        for rn in db.received_notes.iter() {
            assert_eq!((rn.nullifier(), rn.commitment_tree_position()), (None, None), "{:?}", rn.note_id());
            assert!(rn.value().is_some(), "{:?} is above MAX_MONEY", rn.note_id());
        }
        assert!(db.transparent.iter().all(|o| o.max_observed_unspent_height().is_none()));
    }

    /// The balances a user sees, under both confirmation policies the app uses.
    fn balances<P: Parameters>(db: &MemoryWalletDb<P>) -> Vec<String> {
        [ConfirmationsPolicy::MIN, ConfirmationsPolicy::default()]
            .into_iter()
            .map(|policy| {
                let s = db.get_wallet_summary(policy).expect("a summary").expect("a chain tip");
                format!(
                    "{:?}; tip {:?}; fully scanned {:?}",
                    s.account_balances(),
                    s.chain_tip_height(),
                    s.fully_scanned_height()
                )
            })
            .collect()
    }

    /// The transaction history (the rows of zcash_client_sqlite's `v_transactions`).
    fn history<P: Parameters>(db: &MemoryWalletDb<P>) -> BTreeMap<TxId, String> {
        db.get_tx_history()
            .unwrap()
            .into_iter()
            .map(|t| (t.txid(), format!("{t:?}")))
            .collect()
    }

    /// What only the wallet knows, which no rescan gives back: its accounts and addresses,
    /// the transactions it built, its sent outputs, the memos, change flags and recorded
    /// spends of its notes, its locks and its retrieval requests.
    #[derive(Debug, PartialEq)]
    struct Kept {
        accounts: String,
        addresses: String,
        sent: Vec<(SentOutputId, SentOutput)>,
        /// Received notes without their nullifier and position.
        notes: Vec<ReceivedNote>,
        note_spends: Vec<(NoteId, BTreeSet<TxId>)>,
        /// The transactions the wallet created, without their mined state.
        created: Vec<TransactionEntry>,
        /// The raw data and fee of every transaction.
        raw_and_fee: Vec<(TxId, Option<Vec<u8>>, Option<Zatoshis>)>,
        /// Transparent outputs with a recorded spend, and those spends.
        spent_transparent: Vec<(OutPoint, TxOut<Zatoshis>, BTreeSet<TxId>)>,
        locks: String,
        /// The retrieval requests, one text per entry. A repair keeps every one and adds
        /// status requests ([`status_requests_added`]).
        retrieval: BTreeSet<String>,
    }

    fn kept<P: Parameters>(db: &MemoryWalletDb<P>) -> Kept {
        Kept {
            accounts: format!("{:?}", db.accounts),
            addresses: format!("{:?}", db.addresses),
            sent: db.sent_notes.iter().map(|(id, o)| (*id, o.clone())).collect(),
            notes: db
                .received_notes
                .iter()
                .cloned()
                .map(|mut rn| {
                    (rn.nf, rn.commitment_tree_position) = (None, None);
                    rn
                })
                .collect(),
            note_spends: db.received_notes.all_spends().map(|(id, txs)| (*id, txs.clone())).collect(),
            created: db
                .tx_table
                .iter()
                .filter(|(_, tx)| tx.created().is_some())
                .map(|(_, tx)| {
                    let mut tx = tx.clone();
                    (tx.block, tx.mined_height, tx.tx_index) = (None, None, None);
                    tx
                })
                .collect(),
            raw_and_fee: db
                .tx_table
                .iter()
                .map(|(txid, tx)| (*txid, tx.raw().map(<[u8]>::to_vec), tx.fee()))
                .collect(),
            spent_transparent: db
                .transparent
                .iter()
                .filter_map(|o| {
                    let spends: BTreeSet<TxId> = db.transparent.spends_of(o.outpoint()).copied().collect();
                    (!spends.is_empty()).then(|| (o.outpoint().clone(), o.txout().clone(), spends))
                })
                .collect(),
            locks: format!("{:?}", db.output_locks),
            retrieval: db.tx_retrieval_queue.0.iter().map(|entry| format!("{entry:?}")).collect(),
        }
    }

    /// The status requests a repair adds (review of the fixes, item 4): one for each kept
    /// transaction the wallet did not create that funds a kept transparent output or is
    /// recorded as spending one. No rescan finds such a transaction again (a spent output is
    /// in no UTXO response, and its transaction holds nothing the wallet decrypts), so without
    /// the server's answer its history row would stay unmined, shown as pending, for good.
    fn status_requests_added<P: Parameters>(db: &MemoryWalletDb<P>) -> BTreeSet<TxId> {
        db.transparent
            .iter()
            .map(|o| o.outpoint().txid())
            .chain(db.transparent.spends.values().flatten().copied())
            .filter(|txid| db.tx_table.get(txid).is_some_and(|tx| tx.created().is_none()))
            .collect()
    }

    fn status_entry(txid: &TxId) -> String {
        format!("{:?}", (&(*txid, TxQueryType::Status), &None::<TxId>))
    }

    /// `after` holds everything `before` held, field by field (so that a failure names the
    /// field). Transactions may be fewer: the repair removes those nothing refers to.
    fn assert_kept(after: &Kept, before: &Kept) {
        assert_eq!(after.accounts, before.accounts, "accounts");
        assert_eq!(after.addresses, before.addresses, "addresses");
        assert_eq!(after.sent, before.sent, "sent outputs");
        assert_eq!(after.notes, before.notes, "received notes");
        assert_eq!(after.note_spends, before.note_spends, "note spends");
        assert_eq!(after.created, before.created, "transactions the wallet created");
        for row in &after.raw_and_fee {
            assert!(before.raw_and_fee.contains(row), "raw data and fee of {}", row.0);
        }
        assert_eq!(after.spent_transparent, before.spent_transparent, "spent transparent outputs");
        assert_eq!(after.locks, before.locks, "output locks");
        assert!(after.retrieval.is_superset(&before.retrieval), "retrieval requests");
    }

    /// Whether the wallet created the transaction (it holds its creation time).
    fn created_by_wallet<P: Parameters>(db: &MemoryWalletDb<P>, txid: &TxId) -> bool {
        db.tx_table.get(txid).is_some_and(|tx| tx.created().is_some())
    }

    /// The transparent outputs a repair drops: those with no recorded spend that the wallet
    /// did not create.
    fn droppable_outputs<P: Parameters>(db: &MemoryWalletDb<P>) -> Vec<OutPoint> {
        db.transparent
            .iter()
            .filter(|o| db.transparent.spends_of(o.outpoint()).next().is_none())
            .filter(|o| !created_by_wallet(db, &o.outpoint().txid()))
            .map(|o| o.outpoint().clone())
            .collect()
    }

    /// The UTXO query response row for an output the wallet holds (as the server reports an
    /// unspent output again).
    fn utxo_row<P: Parameters>(db: &MemoryWalletDb<P>, outpoint: &OutPoint) -> WalletTransparentOutput<AccountId> {
        let o = db.transparent.get(outpoint).expect("a stored output");
        WalletTransparentOutput::from_parts(
            outpoint.clone(),
            o.txout().clone(),
            db.tx_table.get(&outpoint.txid()).and_then(|tx| tx.mined_height()),
            Some(o.account_id()),
            o.key_scope(),
            None,
        )
        .unwrap()
    }

    /// Scans the cached blocks from `from` to `tip` as a sync pass does: the part from
    /// `split` first (the chain tip range), then the rest.
    fn rescan(st: &mut St, from: BlockHeight, split: BlockHeight, tip: BlockHeight) {
        st.scan_cached_blocks(split, (tip - split + 1) as usize);
        st.scan_cached_blocks(from, (split - from) as usize);
    }

    /// Reviewer R4: the funded wallet (received notes in all three pools, memos, change, a
    /// mined wallet-created spend with sent outputs, a shielded transparent output, an
    /// unspent one, an unmined send, a lock), repaired and rescanned from the same blocks,
    /// with the server reporting the unspent output again, is the wallet it was: the same
    /// balances, the same notes with the same positions and nullifiers, the same sent
    /// outputs, memos, addresses and history. In between, nothing is spendable.
    #[test]
    fn audit_repair_funded_wallet_restores_same_state() {
        let mut st = funded_wallet();
        // Blocks on top, so that every note has the confirmations either policy asks for.
        st.generate_and_scan_empty_blocks(12);
        let account_id = st.test_account().unwrap().id();
        let birthday = st.test_account().unwrap().birthday().height();
        let tip = st.wallet().chain_tip_height().unwrap();
        assert_eq!(st.wallet().max_scanned_height(), Some(tip));
        funded::assert_holds_every_kind_of_row(st.wallet());

        let before_balances = balances(st.wallet());
        let before_history = history(st.wallet());
        let before_kept = kept(st.wallet());
        let before_notes: Vec<ReceivedNote> = st.wallet().received_notes.iter().cloned().collect();
        let before_txs: BTreeMap<TxId, TransactionEntry> =
            st.wallet().tx_table.iter().map(|(txid, tx)| (*txid, tx.clone())).collect();
        let before_requests = st.wallet().transaction_data_requests().unwrap();
        let before_transparent: Vec<(OutPoint, TxOut<Zatoshis>)> =
            st.wallet().transparent.iter().map(|o| (o.outpoint().clone(), o.txout().clone())).collect();
        // The unspent output a UTXO query reported: the repair drops it, the server reports
        // it again.
        let dropped = droppable_outputs(st.wallet());
        assert_eq!(dropped.len(), 1);
        let unspent = utxo_row(st.wallet(), &dropped[0]);
        // The transparent output the wallet shielded: it has a recorded spend, so it stays.
        let shielded_input = before_kept.spent_transparent[0].0.clone();

        let reset = st.wallet_mut().reset_for_rescan().expect("the repair");
        assert_eq!(
            reset,
            RescanReset {
                rescan_from: birthday,
                dropped_notes: 0,
                dropped_transparent_outputs: 1,
                dropped_transactions: 1,
            }
        );
        {
            let db = st.wallet();
            assert_chain_state_discarded(db);
            assert_eq!(
                db.scan_queue.0,
                vec![(birthday, tip + 1, ScanPriority::Historic)],
                "everything from the birthday to the tip is queued"
            );
            assert_eq!(db.chain_tip_height(), Some(tip));
            // What only the wallet knows is kept.
            assert_kept(&kept(db), &before_kept);
            assert!(db.transparent.get(&dropped[0]).is_none());
            assert!(db.tx_table.get(&dropped[0].txid()).is_none());
            assert_eq!(db.transparent.iter().count(), 1);
            assert_eq!(db.tx_table.iter().count(), before_txs.len() - 1);
            // As for a wallet that has not synced yet, there is no summary until the next
            // pass has put subtree roots or scanned a block (nothing to estimate the tree
            // sizes from); it is not an error. Nothing is spendable until the rescan gives
            // the notes their positions back.
            for policy in [ConfirmationsPolicy::MIN, ConfirmationsPolicy::default()] {
                assert!(matches!(db.get_wallet_summary(policy), Ok(None)));
            }
            for rn in db.received_notes.iter() {
                let note = db
                    .get_spendable_note(
                        &rn.txid(),
                        rn.pool(),
                        u32::from(rn.output_index()),
                        TargetHeight::from(tip + 1),
                        LockFilter::Unfiltered,
                    )
                    .unwrap();
                assert!(note.is_none(), "{:?} is not spendable during the rescan", rn.note_id());
            }
            // The status of the wallet's unmined transactions is asked again.
            let requests = db.transaction_data_requests().unwrap();
            for request in before_requests.iter().filter(|r| matches!(r, TransactionDataRequest::GetStatus(_))) {
                assert!(requests.contains(request), "{request:?}");
            }
        }
        // The repaired wallet is an ordinary version 1 blob, also half-way through.
        assert_writes_v1(st.wallet());

        // The next sync pass: the UTXO query from the birthday, then the blocks. And the
        // pass after it, whose UTXO query finds the output's block scanned.
        assert_eq!(st.wallet().utxo_query_height(account_id).unwrap(), birthday);
        st.wallet_mut().update_chain_tip(tip).unwrap();
        st.wallet_mut().put_received_transparent_utxo(&unspent).unwrap();
        rescan(&mut st, birthday, birthday + 3, tip);
        st.wallet_mut().update_chain_tip(tip).unwrap();
        st.wallet_mut().put_received_transparent_utxo(&unspent).unwrap();

        let db = st.wallet();
        assert_eq!(balances(db), before_balances, "the same balances");
        let after_notes: Vec<ReceivedNote> = db.received_notes.iter().cloned().collect();
        assert_eq!(after_notes, before_notes, "the same notes, positions, nullifiers and memos");
        // Everything kept is as it was; the repair added one request, for the status of the
        // transaction whose output the wallet shielded (item 4, tested on its own below).
        let mut expected_kept = kept(db);
        assert!(expected_kept.retrieval.remove(&status_entry(&shielded_input.txid())));
        assert_eq!(expected_kept, before_kept);
        assert_eq!(
            db.transparent.iter().map(|o| (o.outpoint().clone(), o.txout().clone())).collect::<Vec<_>>(),
            before_transparent,
            "the same transparent outputs"
        );
        assert_eq!(db.transparent.iter().count(), 2, "the unspent output is back");
        // Every transaction is mined where it was, except the one whose only output the
        // wallet has spent: no honest UTXO query lists a spent output, so no block and no
        // UTXO response reports its height again. The repair queued a status request for
        // it, whose answer does (`audit_repair_asks_for_the_status_of_kept_foreign_transactions`).
        let after_txs: BTreeMap<TxId, TransactionEntry> =
            db.tx_table.iter().map(|(txid, tx)| (*txid, tx.clone())).collect();
        assert_eq!(after_txs.keys().collect::<Vec<_>>(), before_txs.keys().collect::<Vec<_>>());
        for (txid, before) in &before_txs {
            let after = &after_txs[txid];
            if *txid == shielded_input.txid() {
                assert!(before.mined_height().is_some());
                assert_eq!((after.mined_height(), after.block()), (None, None), "{txid}");
            } else {
                assert_eq!(
                    (after.mined_height(), after.block(), after.tx_index()),
                    (before.mined_height(), before.block(), before.tx_index()),
                    "{txid}"
                );
            }
            if before.created().is_some() {
                assert_eq!(after, before, "a transaction the wallet built is as it was: {txid}");
            }
        }
        let after_history = history(db);
        for (txid, before) in &before_history {
            if *txid != shielded_input.txid() {
                assert_eq!(&after_history[txid], before, "the history row of {txid}");
            }
        }
        assert_eq!(after_history.len(), before_history.len());
        assert!(db.suggest_scan_ranges().unwrap().is_empty(), "the rescan is complete");
        funded::assert_holds_every_kind_of_row(db);
        assert_writes_v1(db);
    }

    /// Review of the fixes, item 4. The repair un-mines every transaction, and one the wallet
    /// did not create also forgets its expiry and observation height. The rescan mines again
    /// what it finds in a block (notes, spends of notes) and what a UTXO response lists; the
    /// transaction that funded a transparent output the wallet has since spent is in neither,
    /// so its history row stayed unmined, shown as pending, for good. The repair now queues a
    /// status request for each such kept transaction, and the server's answer settles it:
    /// mined where it was, or, for a server that does not know it, the request ends.
    #[test]
    fn audit_repair_asks_for_the_status_of_kept_foreign_transactions() {
        let mut st = funded_wallet();
        st.generate_and_scan_empty_blocks(12);
        let birthday = st.test_account().unwrap().birthday().height();
        let tip = st.wallet().chain_tip_height().unwrap();
        let before_kept = kept(st.wallet());
        // The transaction that funded the transparent output the wallet shielded.
        let funding = before_kept.spent_transparent[0].0.txid();
        let before = st.wallet().tx_table.get(&funding).cloned().unwrap();
        assert!(before.created().is_none(), "the wallet did not create it");
        let mined = before.mined_height().expect("mined before the repair");
        let before_history = history(st.wallet())[&funding].clone();
        let status = TransactionDataRequest::GetStatus(funding);
        assert!(!st.wallet().transaction_data_requests().unwrap().contains(&status), "mined: nothing to ask");
        let dropped = droppable_outputs(st.wallet());
        let unspent = utxo_row(st.wallet(), &dropped[0]);

        let two = [st.wallet().snapshot(), st.wallet().snapshot()];
        st.wallet_mut().reset_for_rescan().expect("the repair");
        {
            let db = st.wallet();
            assert_eq!(status_requests_added(db), BTreeSet::from([funding]), "the one transaction no rescan finds");
            let after = kept(db);
            let added: Vec<_> = after.retrieval.difference(&before_kept.retrieval).cloned().collect();
            assert_eq!(added, vec![status_entry(&funding)], "exactly its status request is new");
            assert!(db.transaction_data_requests().unwrap().contains(&status), "and it is asked for");
            // Not for the transactions of the wallet's notes: the rescan finds those, and a
            // server's word must not mine one it does not (reviewer R3).
            for rn in db.received_notes.iter().filter(|rn| !created_by_wallet(db, &rn.txid())) {
                assert!(!after.retrieval.contains(&status_entry(&rn.txid())), "{:?}", rn.note_id());
            }
        }
        assert_writes_v1(st.wallet());

        // The rescan alone leaves it unmined, as before; the request stays open.
        st.wallet_mut().update_chain_tip(tip).unwrap();
        st.wallet_mut().put_received_transparent_utxo(&unspent).unwrap();
        rescan(&mut st, birthday, birthday + 3, tip);
        assert_eq!(st.wallet().tx_table.get(&funding).unwrap().mined_height(), None);
        assert!(st.wallet().transaction_data_requests().unwrap().contains(&status));
        assert_ne!(history(st.wallet())[&funding], before_history, "the row a user saw as pending");

        // The server's answer: mined where it was. The row is the one before the repair, and
        // the request is at rest (kept, as every status request of a mined transaction is).
        WalletWrite::set_transaction_status(st.wallet_mut(), funding, TransactionStatus::Mined(mined)).unwrap();
        let after = st.wallet().tx_table.get(&funding).cloned().unwrap();
        assert_eq!((after.mined_height(), after.block()), (Some(mined), before.block()));
        assert_eq!(history(st.wallet())[&funding], before_history, "the history row is back");
        assert!(!st.wallet().transaction_data_requests().unwrap().contains(&status));
        assert_writes_v1(st.wallet());

        // A server that does not know the transaction (or says it is in no block): the
        // request ends, and the row stays unmined.
        for (mut db, answer) in two.into_iter().zip([TransactionStatus::TxidNotRecognized, TransactionStatus::NotInMainChain]) {
            db.reset_for_rescan().expect("the repair");
            assert!(db.transaction_data_requests().unwrap().contains(&status));
            WalletWrite::set_transaction_status(&mut db, funding, answer).unwrap();
            assert!(!db.transaction_data_requests().unwrap().contains(&status), "{answer:?}");
            assert!(!kept(&db).retrieval.contains(&status_entry(&funding)), "{answer:?}: the entry is gone");
            assert_eq!(db.tx_table.get(&funding).unwrap().mined_height(), None);
        }
    }

    /// The repair on the funded golden fixture (a blob as the live build wrote it): the
    /// transactions the wallet built, their sent outputs and memos, the spent transparent
    /// output and its spend, the notes with their memos, the lock and the retrieval requests
    /// are kept, and the counts say what was dropped.
    #[test]
    fn audit_repair_keeps_wallet_created() {
        let bytes = std::fs::read(golden_path(GOLDEN_FUNDED)).unwrap();
        let before = reencode(&bytes, funded_network());
        let mut db = reencode(&bytes, funded_network());
        let droppable = droppable_outputs(&before);
        assert_eq!(droppable.len(), 1);

        let reset = db.reset_for_rescan().expect("the repair");
        assert_eq!(
            reset,
            RescanReset {
                rescan_from: before.wallet_birthday().unwrap(),
                dropped_notes: 0,
                dropped_transparent_outputs: 1,
                dropped_transactions: 1,
            }
        );
        assert_chain_state_discarded(&db);
        assert_eq!(
            row_counts(&db),
            RowCounts {
                received_notes: FUNDED_COUNTS.received_notes,
                sent_outputs: FUNDED_COUNTS.sent_outputs,
                transactions: FUNDED_COUNTS.transactions - 1,
                transparent_outputs: FUNDED_COUNTS.transparent_outputs - 1,
            }
        );
        let before_kept = kept(&before);
        assert_kept(&kept(&db), &before_kept);
        // The fixture holds each kind of row this test is about.
        assert_eq!(before_kept.created.len(), 3, "the send, the shielding and the unmined send");
        assert!(before_kept.created.iter().all(|tx| tx.raw().is_some() && tx.fee().is_some()));
        assert!(before_kept.created.iter().all(|tx| tx.expiry_height().is_some_and(|h| u32::from(h) != 0)));
        assert_eq!(before_kept.sent.len(), FUNDED_COUNTS.sent_outputs);
        let has_memo = |m: Option<&zcash_protocol::memo::MemoBytes>| {
            m.is_some_and(|m| *m != zcash_protocol::memo::MemoBytes::empty())
        };
        assert!(before_kept.sent.iter().any(|(_, o)| has_memo(o.memo())), "a sent memo");
        assert!(before_kept.notes.iter().any(|rn| has_memo(rn.memo())), "a received memo");
        assert_eq!(before_kept.spent_transparent.len(), 1, "the shielded transparent output");
        assert!(!before_kept.note_spends.is_empty());
        // The dropped rows: the unspent output a UTXO query reported, and its transaction.
        assert!(db.transparent.get(&droppable[0]).is_none());
        assert!(db.tx_table.get(&droppable[0].txid()).is_none());
        assert_writes_v1(&db);
    }

    /// The repaired wallet is an ordinary format version 1 blob for both golden fixtures (the
    /// funded one and the mainnet one with its real trees and 1 913 subtree roots), which
    /// themselves still decode and re-encode byte for byte; an older build decodes the
    /// repaired blob with the same decoder and goes on rescanning from the queue it holds.
    #[test]
    fn audit_repair_blob_reencodes_v1() {
        fn check<P: Parameters + Clone>(name: &str, params: P) {
            let bytes = std::fs::read(golden_path(name)).unwrap();
            // `reencode` asserts that the fixture decodes and writes back byte for byte.
            let mut db = reencode(&bytes, params);
            let birthday = db.wallet_birthday().unwrap();
            let tip = db.chain_tip_height().unwrap();
            let reset = db.reset_for_rescan().expect("the repair");
            assert_eq!(reset.rescan_from, birthday, "{name}");
            assert_chain_state_discarded(&db);

            let decoded = assert_writes_v1(&db);
            assert_chain_state_discarded(&decoded);
            assert_eq!(decoded.scan_queue, db.scan_queue, "{name}");
            assert_eq!(decoded.chain_tip_height(), Some(tip), "{name}");
            // The queue: what was ignored below the birthday, then everything to the tip.
            let queued: Vec<_> = decoded
                .scan_queue
                .iter()
                .filter(|(_, _, p)| *p != ScanPriority::Ignored)
                .copied()
                .collect();
            assert_eq!(queued, vec![(birthday, tip + 1, ScanPriority::Historic)], "{name}");
            assert!(decoded.scan_queue.iter().all(|(_, end, p)| *p != ScanPriority::Ignored || *end <= birthday));
            assert_eq!(
                decoded.suggest_scan_ranges().unwrap().iter().map(|r| r.block_range().clone()).collect::<Vec<_>>(),
                vec![birthday..tip + 1],
                "{name}"
            );
            // No summary yet, as for a wallet that has not synced (not an error).
            assert!(matches!(decoded.get_wallet_summary(ConfirmationsPolicy::default()), Ok(None)), "{name}");
            assert_eq!(decoded.accounts.ids().count(), 1, "{name}");
            // A second repair of a repaired wallet changes nothing.
            let mut again = decoded;
            let reset = again.reset_for_rescan().unwrap();
            assert_eq!((reset.dropped_notes, reset.dropped_transparent_outputs, reset.dropped_transactions), (0, 0, 0));
            assert!(encoded(&again) == encoded(&db), "{name}: a second repair changes nothing");
        }
        check(GOLDEN_FUNDED, funded_network());
        check(GOLDEN_MAINNET, Network::MainNetwork);
    }

    /// All or nothing: a repair that fails leaves the wallet exactly as it was. A wallet
    /// without an account has nothing to rescan; and a failure at the very last step (here a
    /// scan queue entry that overlaps another, planted below the birthday) undoes the steps
    /// before it.
    #[test]
    fn audit_repair_is_all_or_nothing() {
        let mut empty = MemoryWalletDb::new(Network::MainNetwork, PRUNING_DEPTH as usize);
        empty.update_chain_tip(BlockHeight::from_u32(3_000_000)).unwrap();
        let before = encoded(&empty);
        assert!(empty.reset_for_rescan().is_err(), "no account");
        assert!(encoded(&empty) == before);

        let bytes = std::fs::read(golden_path(GOLDEN_MAINNET)).unwrap();
        let mut db = reencode(&bytes, Network::MainNetwork);
        let birthday = db.wallet_birthday().unwrap();
        assert!(
            db.scan_queue.iter().any(|(start, end, p)| *p == ScanPriority::Ignored && *start < birthday && *end == birthday),
            "the range below the birthday is ignored"
        );
        db.scan_queue.0.insert(0, (birthday - 10, birthday - 5, ScanPriority::Scanned));
        let before = encoded(&db);
        let before_counts = row_counts(&db);
        let e = db.reset_for_rescan().expect_err("the queue cannot be rebuilt");
        assert!(matches!(e, crate::Error::InvalidScanRange(..)), "{e}");
        assert!(encoded(&db) == before, "the failed repair changed nothing");
        assert_eq!(row_counts(&db), before_counts);
        assert!(!db.blocks.is_empty() && !db.sapling.subtrees.is_empty());
    }

    /// Ranges below the birthday that an explicit rescan had queued or scanned are queued
    /// again (their blocks are discarded like the others); what was ignored stays ignored.
    /// The app queues no such rescan today; this keeps the repair from losing one.
    #[test]
    fn audit_repair_requeues_rescans_below_the_birthday() {
        let bytes = std::fs::read(golden_path(GOLDEN_MAINNET)).unwrap();
        let mut db = reencode(&bytes, Network::MainNetwork);
        let birthday = db.wallet_birthday().unwrap();
        let tip = db.chain_tip_height().unwrap();
        let sapling_activation = BlockHeight::from_u32(419_200);
        db.queue_rescan((birthday - 50)..(birthday - 40)).unwrap();
        // As if a part of it had been scanned since.
        db.scan_queue
            .replace_queue_entries(
                &((birthday - 50)..(birthday - 45)),
                std::iter::once(zcash_client_backend::data_api::scanning::ScanRange::from_parts(
                    (birthday - 50)..(birthday - 45),
                    ScanPriority::Scanned,
                )),
                false,
            )
            .unwrap();
        let reset = db.reset_for_rescan().unwrap();
        assert_eq!(reset.rescan_from, birthday);
        assert_eq!(
            db.scan_queue.0,
            vec![
                (sapling_activation, birthday - 50, ScanPriority::Ignored),
                (birthday - 50, birthday - 45, ScanPriority::Historic),
                (birthday - 45, birthday - 40, ScanPriority::Historic),
                (birthday - 40, birthday, ScanPriority::Ignored),
                (birthday, tip + 1, ScanPriority::Historic),
            ]
        );
        assert_writes_v1(&db);
    }

    /// A transparent-only transaction spending an output the wallet does not know.
    fn transparent_tx(
        network: &LocalNetwork,
        height: BlockHeight,
        expiry: BlockHeight,
        input: u8,
        outputs: &[(u64, TransparentAddress)],
    ) -> Transaction {
        TransactionData::<zcash_primitives::transaction::Authorized>::from_parts(
            TxVersion::V5,
            BranchId::for_height(network, height),
            0,
            expiry,
            Some(::transparent::bundle::Bundle::from_parts(
                vec![::transparent::bundle::TxIn::from_parts(
                    OutPoint::new([input; 32], 0),
                    outputs[0].1.script().into(),
                    u32::MAX,
                )],
                outputs
                    .iter()
                    .map(|(v, to)| TxOut::new(Zatoshis::from_u64(*v).unwrap(), to.script().into()))
                    .collect(),
                vec![],
                vec![],
                ::transparent::bundle::Authorized,
            )),
            None,
            None,
            None,
        )
        .unwrap()
        .freeze()
        .unwrap()
    }

    /// The root of the wallet's Sapling tree at its latest checkpoint.
    fn wallet_sapling_root(db: &MemoryWalletDb<LocalNetwork>) -> Option<sapling::Node> {
        let latest = db.pool_checkpoint_ids(ShieldedPool::Sapling).into_iter().max()?;
        db.sapling.tree.root_at_checkpoint_id(&latest).ok().flatten()
    }

    /// Reviewers R2 and R3: a wallet a malicious server poisoned in every way the audit names
    /// is usable again after the repair and a rescan against an honest server.
    ///
    /// The poison: a wrong subtree root (M9: the scan fails with TreeConflict once the
    /// subtree completes, and the honest root is refused); a note above MAX_MONEY (M8);
    /// phantom transparent outputs, one from a UTXO response and one whose transaction came
    /// with crafted raw data (M3, R2: raw data does not make an output real); fake shielded
    /// transactions with in-range notes that sum above MAX_MONEY (R3): one with raw data
    /// saying it never expires, one claimed mined below the birthday, one seen in a fake block
    /// at the tip and one in a fake block far above the real chain; and a fake spend that
    /// hides a real note. The summary fails with ValueOutOfRange.
    ///
    /// After `reset_for_rescan` the summary no longer fails (there is none until the next
    /// pass has put subtree roots; from then on it counts none of the poison); after the
    /// rescan the wallet shows what the chain holds, its tree matches the chain's, and it
    /// builds a transaction.
    #[test]
    fn audit_repair_drops_phantoms_even_with_raw() {
        let shard = 1u64 << 16;
        let mut st = TestBuilder::new()
            .with_data_store_factory(crate::testing::TestMemDbFactory::new())
            .with_block_cache(crate::MemBlockCache::new())
            .with_initial_chain_state(|rng, network| {
                let birthday = network.activation_height(NetworkUpgrade::Nu5).unwrap() + 1000;
                // Three notes short of completing Sapling subtree 0.
                let (prior_sapling_roots, sapling_tree) =
                    Frontier::random_with_prior_subtree_roots(rng, (shard - 3).into(), NonZeroU8::new(16).unwrap());
                assert!(prior_sapling_roots.is_empty());
                InitialChainState {
                    chain_state: ChainState::new(
                        birthday - 1,
                        BlockHash([5; 32]),
                        sapling_tree,
                        Frontier::empty(),
                        Frontier::empty(),
                    ),
                    prior_sapling_roots: vec![],
                    prior_orchard_roots: vec![],
                }
            })
            .with_account_having_current_birthday()
            .build();
        let account = st.test_account().cloned().unwrap();
        let account_id = account.id();
        let birthday = account.birthday().height();
        let sapling_activation = st.sapling_activation_height();
        let sapling_fvk = st.test_account_sapling().cloned().unwrap();
        let orchard_fvk = st.test_account_orchard().cloned().unwrap();
        let network = *st.network();
        let zat = Zatoshis::const_from_u64;

        // The malicious server's first pass stores a wrong root for subtree 0.
        st.wallet_mut()
            .put_sapling_subtree_roots(
                0,
                &[CommitmentTreeRoot::from_parts(birthday + 6, sapling::Node::empty_root(Level::from(16)))],
            )
            .expect("the wallet has no root of subtree 0 yet");

        // Real funds: a Sapling and an Orchard note, and a transparent output.
        let (h1, _, _) = st.generate_next_block(&sapling_fvk, AddressType::DefaultExternal, zat(300_000));
        st.generate_next_block(&orchard_fvk, AddressType::DefaultExternal, zat(310_000));
        for _ in 0..3 {
            st.generate_empty_block();
        }
        assert_eq!(h1, birthday);
        st.scan_cached_blocks(h1, 5);
        let note_of = |st: &St, pool| {
            st.wallet().received_notes.iter().find(|rn| rn.pool() == pool).map(|rn| rn.note_id()).unwrap()
        };
        let (sapling_note, orchard_note) = (note_of(&st, ShieldedPool::Sapling), note_of(&st, ShieldedPool::Orchard));
        let taddr = *st
            .wallet()
            .get_last_generated_address_matching(account_id, UnifiedAddressRequest::AllAvailableKeys)
            .unwrap()
            .unwrap()
            .transparent()
            .unwrap()
            .legacy()
            .unwrap();
        let utxo = |txid: u8, value: u64, height: BlockHeight| {
            WalletTransparentOutput::from_parts(
                OutPoint::new([txid; 32], 0),
                TxOut::new(Zatoshis::from_u64(value).unwrap(), taddr.script().into()),
                Some(height),
                Some(account_id),
                Some(TransparentKeyScope::EXTERNAL),
                None,
            )
            .unwrap()
        };
        // Each in a UTXO response of its own (what `sync::run` does before each query).
        let put_utxo = |st: &mut St, output: &WalletTransparentOutput<AccountId>| {
            let tip = st.latest_cached_block().unwrap().height();
            st.wallet_mut().update_chain_tip(tip).unwrap();
            st.wallet_mut().put_received_transparent_utxo(output).unwrap();
        };
        let tip = st.latest_cached_block().unwrap().height();
        let honest_utxo = utxo(0xaa, 100_000_000, tip - 1);
        put_utxo(&mut st, &honest_utxo);

        // --- The poison. ---
        // Phantom transparent outputs: one from a UTXO response, one whose transaction the
        // server also served crafted raw data for.
        let phantom = utxo(0xb1, MAX_MONEY, tip);
        put_utxo(&mut st, &phantom);
        let crafted = transparent_tx(&network, tip, tip + 40, 0xee, &[(MAX_MONEY, taddr)]);
        decrypt_and_store_transaction(&network, st.wallet_mut(), &crafted, Some(tip)).unwrap();
        let phantom_with_raw = OutPoint::new(*crafted.txid().as_ref(), 0);
        assert!(st.wallet().transparent.get(&phantom_with_raw).is_some());
        assert!(st.wallet().tx_table.get(&crafted.txid()).unwrap().raw().is_some());

        // Fake shielded transactions, each holding two in-range notes that sum above
        // MAX_MONEY, so that any one of them alone breaks the summary.
        let half = MAX_MONEY / 2 + 1;
        let never_expires = BlockHeight::from_u32(0);
        // Raw data saying it never expires; never mined.
        let f1 = transparent_tx(&network, tip, never_expires, 0xe1, &[(1, taddr)]);
        let f1_id = st.wallet_mut().put_tx_data(&f1, None, None, None, tip + 1).unwrap();
        // The same, claimed mined below the birthday, where no rescan looks.
        let f2 = transparent_tx(&network, tip, never_expires, 0xe2, &[(1, taddr)]);
        let f2_id = st.wallet_mut().put_tx_data(&f2, None, None, None, tip + 1).unwrap();
        WalletWrite::set_transaction_status(st.wallet_mut(), f2_id, TransactionStatus::Mined(birthday - 3)).unwrap();
        // No raw data: seen in a fake block at the tip, and in one far above the real chain
        // (a server that inflated the tip).
        let (f3_id, f4_id) = (TxId::from_bytes([0xf3; 32]), TxId::from_bytes([0xf4; 32]));
        st.wallet_mut().tx_table.put_tx_meta(f3_id, 1, tip, true);
        st.wallet_mut().tx_table.put_tx_meta(f4_id, 1, tip + 500_000, false);
        // A fake transaction "spending" the real Orchard note, which hides it.
        let fake_spender = TxId::from_bytes([0x5e; 32]);
        st.wallet_mut().tx_table.put_tx_meta(fake_spender, 2, tip, true);
        let mut fake_notes = vec![];
        {
            let db = st.wallet_mut();
            for tx in [f1_id, f2_id] {
                let tx_row = db.tx_table.get(&tx).unwrap();
                assert_eq!(tx_row.expiry_height(), Some(never_expires));
                assert!(tx_row.created().is_none());
            }
            for (i, (tx, template)) in
                [(f1_id, sapling_note), (f2_id, orchard_note), (f3_id, sapling_note), (f4_id, orchard_note)]
                    .into_iter()
                    .enumerate()
            {
                for output in 0..2u16 {
                    let nf_byte = 0x10 + (i as u8) * 2 + output as u8;
                    fake_notes.push(inject_into(db, template, tx, output, half, nf_byte));
                }
            }
            let nf = *db.received_notes.get(&orchard_note).unwrap().nullifier().unwrap();
            assert!(db.received_notes.mark_spent(&nf, fake_spender, &db.tx_table).unwrap());
        }
        // A note above MAX_MONEY, as the live build stored it (M8).
        let over_range = inject(st.wallet_mut(), sapling_note, u64::MAX, 0x30);

        // The poisoned wallet: its summary fails, and the scan is stuck at the block that
        // completes the poisoned subtree.
        for policy in [ConfirmationsPolicy::MIN, ConfirmationsPolicy::default()] {
            let e = st.wallet().get_wallet_summary(policy).expect_err("impossible amounts");
            assert_eq!(e.code(), Some("ValueOutOfRange"), "{e}");
        }
        let other = SaplingPoolTester::sk_to_fvk(&SaplingPoolTester::sk(&[0xf5; 32]));
        let (h_other, _, _) = st.generate_next_block(&other, AddressType::DefaultExternal, zat(7_000));
        let (h_complete, _, _) = st.generate_next_block(&sapling_fvk, AddressType::DefaultExternal, zat(50_000));
        for _ in 0..2 {
            st.generate_empty_block();
        }
        let tip = st.latest_cached_block().unwrap().height();
        match st.try_scan_cached_blocks(h_other, 4) {
            Err(ChainError::Wallet(e)) => assert_eq!(e.code(), Some("TreeConflict"), "{e}"),
            other => panic!("expected the wallet's TreeConflict, got {other:?}"),
        }
        // The honest server's root of subtree 0 (from the chain state of the block that
        // completed it) is refused too.
        let complete = st.latest_cached_block().unwrap().chain_state().final_sapling_tree().clone();
        assert_eq!(complete.tree_size(), shard);
        let honest_root = CommitmentTreeRoot::from_parts(
            h_complete,
            complete.value().unwrap().root(Some(Level::from(16))),
        );
        let e = st
            .wallet_mut()
            .put_sapling_subtree_roots(0, std::slice::from_ref(&honest_root))
            .expect_err("the honest root conflicts with the poisoned one");
        assert!(crate::is_tree_conflict(&e), "{e:?}");
        let before_counts = row_counts(st.wallet());
        // The wallet's own chain tip: the last one a pass set before the scan got stuck.
        let stuck_tip = st.wallet().chain_tip_height().unwrap();
        assert!(stuck_tip < tip);
        // The poisoned wallet still opens (constraint 1): repair is an offer, not a condition.
        assert_writes_v1(st.wallet());

        // --- The repair. ---
        let reset = st.wallet_mut().reset_for_rescan().expect("the repair");
        assert_eq!(
            reset,
            RescanReset {
                rescan_from: birthday,
                dropped_notes: 1,
                // The honest output too: the next UTXO query brings it back.
                dropped_transparent_outputs: 3,
                dropped_transactions: 3,
            }
        );
        {
            let db = st.wallet();
            assert_chain_state_discarded(db);
            assert_eq!(
                db.scan_queue.0,
                vec![
                    (sapling_activation, birthday, ScanPriority::Ignored),
                    (birthday, stuck_tip + 1, ScanPriority::Historic),
                ],
                "below the birthday stays ignored; from it to the wallet's tip is queued"
            );
            assert!(db.received_notes.get(&over_range).is_none(), "the note above MAX_MONEY is gone");
            assert_eq!(db.transparent.iter().count(), 0, "no transparent output is left");
            for txid in [phantom.outpoint().txid(), crafted.txid(), honest_utxo.outpoint().txid()] {
                assert!(db.tx_table.get(&txid).is_none(), "{txid}");
            }
            // The request for the crafted transaction's input went with it.
            assert!(db.tx_retrieval_queue.iter().all(|(_, _, dep)| dep != Some(&crafted.txid())));
            assert_eq!(
                row_counts(db),
                RowCounts {
                    received_notes: before_counts.received_notes - 1,
                    sent_outputs: 0,
                    transactions: before_counts.transactions - 3,
                    transparent_outputs: 0,
                }
            );
            // The fake notes are still rows (the wallet cannot tell them from real ones it
            // has not found again yet). The summary no longer fails: as for a wallet that has
            // not synced yet there is none until the next pass has put subtree roots.
            for id in &fake_notes {
                assert!(db.received_notes.get(id).is_some());
            }
            for policy in [ConfirmationsPolicy::MIN, ConfirmationsPolicy::default()] {
                assert!(matches!(db.get_wallet_summary(policy), Ok(None)));
            }
        }
        assert_writes_v1(st.wallet());

        // --- An honest sync pass. ---
        st.wallet_mut()
            .put_sapling_subtree_roots(0, std::slice::from_ref(&honest_root))
            .expect("the honest root goes into the empty tree");
        // With the roots there is a summary again, and before any block is scanned it counts
        // nothing: none of the fake notes, and the real ones not until they are found again.
        for policy in [ConfirmationsPolicy::MIN, ConfirmationsPolicy::default()] {
            let summary = st.wallet().get_wallet_summary(policy).expect("the summary works").unwrap();
            let balance = summary.account_balances().get(&account_id).unwrap();
            assert_eq!(balance.total(), Zatoshis::ZERO, "nothing counts before the rescan");
        }
        assert_eq!(st.wallet().utxo_query_height(account_id).unwrap(), birthday);
        put_utxo(&mut st, &honest_utxo);
        rescan(&mut st, birthday, h_other, tip);

        let db = st.wallet();
        assert!(db.suggest_scan_ranges().unwrap().is_empty(), "the rescan is complete");
        // What the chain holds: the two notes of before, the new one, the honest output.
        let summary = db.get_wallet_summary(ConfirmationsPolicy::MIN).unwrap().unwrap();
        let balance = summary.account_balances().get(&account_id).unwrap();
        assert_eq!(balance.sapling_balance().spendable_value(), zat(350_000));
        assert_eq!(balance.orchard_balance().spendable_value(), zat(310_000), "the hidden note is back");
        assert_eq!(balance.unshielded_balance().total(), zat(100_000_000));
        assert_eq!(balance.total(), zat(100_660_000));
        // The wallet's tree is the chain's.
        assert_eq!(
            wallet_sapling_root(db),
            Some(st.latest_cached_block().unwrap().chain_state().final_sapling_tree().root()),
            "the Sapling tree matches the chain"
        );
        // Still none of the fake rows counts, and they are not selected for spending.
        for id in &fake_notes {
            let note = db
                .get_spendable_note(id.txid(), id.protocol(), u32::from(id.output_index()), TargetHeight::from(tip + 1), LockFilter::Unfiltered)
                .unwrap();
            assert!(note.is_none(), "{id:?}");
        }
        assert_writes_v1(db);

        // And it builds a transaction from its real notes.
        let to = SaplingPoolTester::sk_default_address(&SaplingPoolTester::sk(&[0xf6; 32]));
        let request = TransactionRequest::new(vec![Payment::without_memo(
            to.to_zcash_address(&network),
            zat(200_000),
        )])
        .unwrap();
        let change = single_output_change_strategy(StandardFeeRule::Zip317, None, ShieldedPool::Sapling);
        let proposal = st
            .propose_transfer(account_id, &GreedyInputSelector::new(), &change, request, ConfirmationsPolicy::MIN)
            .expect("a send is proposed from the real notes");
        st.create_proposed_transactions::<Infallible, _, Infallible, _>(account.usk(), OvkPolicy::Sender, &proposal)
            .expect("the send is built");
    }
}

/// Review of the M2 fix, "tip lie, no blocks". The wallet's chain tip is the height the
/// server named in `GetLatestBlock`: `update_chain_tip` takes it before a block of it arrives,
/// and it stays when the pass then fails. Nothing in the engine keeps a transaction from being
/// built on such a tip (that is upstream's builder, and the caller's decision), so the engine
/// has to be able to say that the tip is not one to build on: `unbuildable_tip`.
#[allow(deprecated)] // zcash_client_backend::zip321: the engine has no direct zip321 dependency.
mod tip_lie {
    use std::convert::Infallible;
    use std::num::NonZeroU8;

    use incrementalmerkletree::{Level, frontier::Frontier};
    use time::OffsetDateTime;
    use zcash_client_backend::{
        data_api::{
            Account as _, WalletCommitmentTrees, WalletRead, WalletWrite,
            chain::{ChainState, CommitmentTreeRoot},
            testing::{
                AddressType, InitialChainState, TestBuilder, pool::ShieldedPoolTester,
                sapling::SaplingPoolTester, single_output_change_strategy,
            },
            wallet::{ConfirmationsPolicy, TargetHeight, input_selection::GreedyInputSelector},
        },
        fees::StandardFeeRule,
        wallet::OvkPolicy,
        zip321::{Payment, TransactionRequest},
    };
    use zcash_primitives::block::BlockHash;
    use zcash_protocol::{
        ShieldedPool,
        consensus::{BlockHeight, NetworkUpgrade, Parameters},
        value::Zatoshis,
    };

    use crate::UnbuildableTip;

    type St = zcash_client_backend::data_api::testing::TestState<
        crate::MemBlockCache,
        crate::MemoryWalletDb<zcash_protocol::local_consensus::LocalNetwork>,
        zcash_protocol::local_consensus::LocalNetwork,
    >;

    /// The precondition the attack needs, and that older funds meet: the wallet's note is in
    /// a completed subtree (its last block reported by the server and scanned), so that the
    /// unscanned blocks up to the server's tip do not make it unspendable. The server then
    /// names a tip 3,000 blocks above the real one and serves no block.
    ///
    /// Until zcash_client_backend 0.26 the engine alone built then: target and expiry 3,000
    /// blocks above the real chain, anchored at the last real checkpoint, so that the
    /// transaction was valid on the real chain for as long. Now there is no anchor while a
    /// block below the policy depth is unscanned (`anchor_height`), so nothing is proposed;
    /// `unbuildable_tip` still tells the caller why.
    #[test]
    fn a_tip_the_server_only_named_is_not_built_on_though_a_note_is_in_a_completed_shard() {
        let shard = 1u64 << 16;
        let zat = Zatoshis::const_from_u64;
        let mut st = TestBuilder::new()
            .with_data_store_factory(crate::testing::TestMemDbFactory::new())
            .with_block_cache(crate::MemBlockCache::new())
            .with_initial_chain_state(|rng, network| {
                let birthday = network.activation_height(NetworkUpgrade::Nu5).unwrap() + 1000;
                // Two notes short of completing Sapling subtree 0.
                let (prior_sapling_roots, sapling_tree) =
                    Frontier::random_with_prior_subtree_roots(rng, (shard - 2).into(), NonZeroU8::new(16).unwrap());
                assert!(prior_sapling_roots.is_empty());
                InitialChainState {
                    chain_state: ChainState::new(
                        birthday - 1,
                        BlockHash([5; 32]),
                        sapling_tree,
                        Frontier::empty(),
                        Frontier::empty(),
                    ),
                    prior_sapling_roots: vec![],
                    prior_orchard_roots: vec![],
                }
            })
            .with_account_having_current_birthday()
            .build();
        let account = st.test_account().cloned().unwrap();
        let fvk = st.test_account_sapling().cloned().unwrap();
        let other = SaplingPoolTester::sk_to_fvk(&SaplingPoolTester::sk(&[0xf5; 32]));
        let network = *st.network();

        // The wallet's note, the note that completes subtree 0, one that begins subtree 1,
        // and some blocks on top.
        let (h_note, _, _) = st.generate_next_block(&fvk, AddressType::DefaultExternal, zat(600_000));
        let (h_complete, _, _) = st.generate_next_block(&other, AddressType::DefaultExternal, zat(7_000));
        let complete = st.latest_cached_block().unwrap().chain_state().final_sapling_tree().clone();
        assert_eq!(complete.tree_size(), shard);
        st.generate_next_block(&other, AddressType::DefaultExternal, zat(8_000));
        for _ in 0..12 {
            st.generate_empty_block();
        }
        let real_tip = st.latest_cached_block().unwrap().height();
        // An honest pass: the root of the completed subtree with its last block, then the blocks.
        st.wallet_mut()
            .put_sapling_subtree_roots(
                0,
                &[CommitmentTreeRoot::from_parts(h_complete, complete.value().unwrap().root(Some(Level::from(16))))],
            )
            .unwrap();
        st.scan_cached_blocks(h_note, (real_tip - h_note + 1) as usize);
        assert_eq!(st.wallet().max_scanned_height(), Some(real_tip));
        // The clock: the test framework's blocks carry time 0, and there are too few of them
        // for the spacing rule; the time check has nothing against them.
        let now = OffsetDateTime::from_unix_timestamp(600).unwrap();
        assert_eq!(st.wallet().unbuildable_tip(now), None, "an honest wallet at its tip builds");

        // The lie: a tip 3,000 blocks on. The pass that would fetch them fails; the tip stays.
        let lie = real_tip + 3_000;
        st.wallet_mut().update_chain_tip(lie).unwrap();
        let db = st.wallet();
        assert_eq!(db.chain_height().unwrap(), Some(lie));
        assert_eq!(db.max_scanned_height(), Some(real_tip));
        assert_eq!(db.implausible_tip_time(now), None, "the scanned blocks are the real ones");
        assert_eq!(
            db.get_target_and_anchor_heights(ConfirmationsPolicy::MIN.trusted()).unwrap(),
            None,
            "no older state stands in for the unscanned one"
        );

        // What the caller is told.
        assert_eq!(
            db.unbuildable_tip(now),
            Some(UnbuildableTip::NotScanned { chain_tip: lie, scanned_to: Some(real_tip) })
        );

        // And what happens to a caller that does not ask: nothing is proposed.
        let to = SaplingPoolTester::sk_default_address(&SaplingPoolTester::sk(&[0xf6; 32]));
        let request =
            TransactionRequest::new(vec![Payment::without_memo(to.to_zcash_address(&network), zat(200_000))]).unwrap();
        let change = single_output_change_strategy(StandardFeeRule::Zip317, None, ShieldedPool::Sapling);
        st.propose_transfer(account.id(), &GreedyInputSelector::new(), &change, request.clone(), ConfirmationsPolicy::MIN)
            .expect_err("nothing is proposed under a tip that is not scanned");
        // The money is still shown, as not spendable yet.
        let balance = |st: &St| {
            let summary = st.wallet().get_wallet_summary(ConfirmationsPolicy::MIN).unwrap().unwrap();
            let b = summary.account_balances()[&account.id()];
            (b.total(), b.spendable_value())
        };
        assert_eq!(balance(&st), (zat(600_000), Zatoshis::ZERO));

        // An honest server's tip drops the one that was only named (SYNC-1): built on again.
        st.wallet_mut().update_chain_tip(real_tip).unwrap();
        assert_eq!(st.wallet().unbuildable_tip(now), None);
        assert_eq!(balance(&st), (zat(600_000), zat(600_000)));
        let proposal = st
            .propose_transfer(account.id(), &GreedyInputSelector::new(), &change, request, ConfirmationsPolicy::MIN)
            .expect("the note is spendable at the real tip");
        let txids = st
            .create_proposed_transactions::<Infallible, _, Infallible, _>(account.usk(), OvkPolicy::Sender, &proposal)
            .unwrap();
        let built = st.wallet().tx_table.get(&txids[0]).cloned().unwrap();
        assert_eq!(built.target_height().map(BlockHeight::from), Some(real_tip + 1));
    }
}

/// Audit 2026-11-14, M2: the expiry rule of a transaction the wallet built also waits for the
/// wall clock, over data a build before this one stored (the funded golden fixture: its
/// unmined send was stored by the live build, with its creation time and target height).
mod expiry_clock {
    use std::sync::Arc;

    use time::{Duration, OffsetDateTime};
    use zcash_client_backend::data_api::{WalletRead, WalletWrite, wallet::ConfirmationsPolicy};
    use zcash_primitives::transaction::TxId;
    use zcash_protocol::{consensus::BlockHeight, local_consensus::LocalNetwork};

    use super::*;
    use crate::{AccountId, TransactionEntry, types::data_requests::TxQueryType};

    fn golden() -> (Vec<u8>, MemoryWalletDb<LocalNetwork>) {
        let bytes = std::fs::read(golden_path(GOLDEN_FUNDED)).expect("the funded golden blob");
        let db = MemoryWalletDb::decode_new(&bytes, funded_network(), PRUNING_DEPTH as usize).unwrap();
        (bytes, db)
    }

    /// The fixture's unmined send: built by the wallet, waiting for its status.
    fn pending(db: &MemoryWalletDb<LocalNetwork>) -> TransactionEntry {
        let mut unmined = db.tx_table.iter().filter(|(_, tx)| tx.mined_height().is_none() && tx.created().is_some());
        let (_, tx) = unmined.next().expect("the fixture's unmined send");
        assert!(unmined.next().is_none());
        tx.clone()
    }

    fn account(db: &MemoryWalletDb<LocalNetwork>) -> AccountId {
        db.get_account_ids().unwrap()[0]
    }

    /// (spendable value, change pending confirmation, total) of the account, over every pool.
    fn balance(db: &MemoryWalletDb<LocalNetwork>) -> (u64, u64, u64) {
        let summary = db.get_wallet_summary(ConfirmationsPolicy::MIN).unwrap().unwrap();
        let b = summary.account_balances().get(&account(db)).unwrap();
        (u64::from(b.spendable_value()), u64::from(b.change_pending_confirmation()), u64::from(b.total()))
    }

    /// Whether every note the transaction spends still counts as spent at chain tip `tip`.
    fn inputs_spent(db: &MemoryWalletDb<LocalNetwork>, txid: &TxId, tip: BlockHeight) -> bool {
        let spent: Vec<_> = db.received_notes.spent_by(txid).cloned().collect();
        assert!(!spent.is_empty(), "the send spends a note");
        spent.iter().all(|note| db.is_note_spent(note, tip + 1))
    }

    fn status_requested(db: &MemoryWalletDb<LocalNetwork>, txid: TxId) -> bool {
        use zcash_client_backend::data_api::TransactionDataRequest;
        db.transaction_data_requests().unwrap().iter().any(|r| matches!(r, TransactionDataRequest::GetStatus(t) if *t == txid))
    }

    fn clock_at(db: &mut MemoryWalletDb<LocalNetwork>, now: OffsetDateTime) {
        db.set_wall_clock(Some(Arc::new(move || now)));
    }

    /// What every stored transaction row carries: a transaction the wallet built has its
    /// creation time, target height and expiry height (so the wall-clock wait needs nothing
    /// new in the blob); one it did not build has no creation time, and keeps the height rule.
    #[test]
    fn golden_rows_built_by_the_wallet_carry_their_creation_time() {
        let (_, db) = golden();
        let built: Vec<_> = db.tx_table.iter().filter(|(_, tx)| tx.created().is_some()).collect();
        assert_eq!(built.len(), 3, "the send, the shielding and the unmined send");
        for (txid, tx) in &built {
            assert!(tx.target_height().is_some(), "{txid}: a target height");
            assert!(tx.expiry_height().is_some_and(|e| u32::from(e) != 0), "{txid}: an expiry height");
            assert!(tx.raw().is_some());
            assert!(tx.expiry_wait(&funded_network()).is_some());
        }
        let observed: Vec<_> = db.tx_table.iter().filter(|(_, tx)| tx.created().is_none()).collect();
        assert!(!observed.is_empty());
        for (_, tx) in observed {
            assert!(tx.target_height().is_none());
            assert!(!tx.waits_for_wall_clock());
        }
    }

    /// The audit's scenario on the engine: the server reports a tip above the expiry height of
    /// a send it never relayed. Without a clock (every build before, and this one until the
    /// glue sets one) the send expires at once: its input is spendable again. With a clock it
    /// stays pending, its input spent and its status request alive, until the wait is over.
    #[test]
    fn inflated_tip_releases_the_inputs_of_a_built_send_only_after_the_wait() {
        let (bytes, mut db) = golden();
        let tx = pending(&db);
        let txid = tx.txid();
        let created = tx.created().unwrap();
        let expiry = tx.expiry_height().unwrap();
        let wait = tx.expiry_wait(&funded_network()).unwrap();
        let honest_tip = db.chain_height().unwrap().unwrap();
        assert!(honest_tip < expiry);
        let before = balance(&db);
        assert!(!db.is_expired_for_history(&txid, honest_tip));
        assert!(status_requested(&db, txid));

        // The inflated tip: 121 blocks above the tip the send was built on.
        let inflated = BlockHeight::from(tx.target_height().unwrap()) + 121;
        assert!(inflated > expiry);

        // No clock: today's rule. The send's inputs come back and its change goes (the
        // vulnerability, and what the live build does with this very blob).
        db.update_chain_tip(inflated).unwrap();
        assert!(db.is_expired_for_history(&txid, inflated));
        let released = balance(&db);
        assert_ne!(released, before, "without a clock the height alone expires the send");
        assert!(released.2 > before.2, "its input counts again: {released:?} against {before:?}");
        assert!(!inputs_spent(&db, &txid, inflated));

        // Ten minutes after the build, by the device's clock: nothing has changed for the
        // wallet. (The notes' confirmations moved with the tip; the totals did not.)
        clock_at(&mut db, created + Duration::minutes(10));
        assert!(!db.is_expired_for_history(&txid, inflated), "still pending");
        let held = balance(&db);
        assert_eq!(held.2, before.2, "the balance is the one before the inflated tip");
        assert_eq!(held.1, before.1, "the send's change is still waiting for it");
        assert!(inputs_spent(&db, &txid, inflated), "the input stays spent");
        assert!(status_requested(&db, txid));
        // The server also says it does not know the transaction, at its inflated tip: the
        // status request stays while the wait runs (before: dropped, never asked again).
        use zcash_client_backend::data_api::TransactionStatus;
        db.set_transaction_status(txid, TransactionStatus::TxidNotRecognized).unwrap();
        assert!(status_requested(&db, txid));
        assert!(db.tx_retrieval_queue.iter().any(|(t, q, _)| *t == txid && matches!(q, TxQueryType::Status)));

        // One second before the wait ends, and at its end.
        clock_at(&mut db, created + wait - Duration::seconds(1));
        assert!(!db.is_expired_for_history(&txid, inflated));
        assert_eq!(balance(&db).2, before.2);
        assert!(inputs_spent(&db, &txid, inflated));
        clock_at(&mut db, created + wait);
        assert!(db.is_expired_for_history(&txid, inflated), "expired once the wait is over");
        assert_eq!(balance(&db), released, "and its input is spendable again, as today");
        assert!(!status_requested(&db, txid));

        // Below the expiry height the clock changes nothing, however late it is.
        let (_, mut db) = golden();
        clock_at(&mut db, created + wait * 100);
        assert!(!db.is_expired_for_history(&txid, honest_tip));
        assert_eq!(balance(&db), before);

        // A clock that jumped far back (the creation time more than a day ahead of it): the
        // height rule, so that the inputs are not held for good.
        let (_, mut db) = golden();
        db.update_chain_tip(inflated).unwrap();
        clock_at(&mut db, created - Duration::days(2));
        assert!(db.is_expired_for_history(&txid, inflated));
        assert_eq!(balance(&db), released);

        // Nothing of this is stored: a wallet with a clock and a ceiling writes the bytes it
        // read.
        let (_, mut db) = golden();
        clock_at(&mut db, created + Duration::minutes(10));
        db.set_tip_ceiling(Some(inflated));
        let mut again = vec![];
        db.encode(&mut again).unwrap();
        assert!(again == bytes, "the golden blob re-encodes byte for byte with a clock and a ceiling set");
    }

    /// A transaction the wallet did not build keeps today's rule with a clock too: the
    /// fixture's unmined send with its creation time removed (as a rescan, or another device
    /// with the same seed, knows it) expires by height alone.
    #[test]
    fn a_send_the_wallet_did_not_build_keeps_the_height_rule() {
        let (_, mut db) = golden();
        let tx = pending(&db);
        let txid = tx.txid();
        let inflated = BlockHeight::from(tx.target_height().unwrap()) + 121;
        db.tx_table.get_mut(&txid).unwrap().created = None;
        clock_at(&mut db, tx.created().unwrap() + Duration::minutes(10));
        db.update_chain_tip(inflated).unwrap();
        assert!(db.is_expired_for_history(&txid, inflated));
        assert!(!inputs_spent(&db, &txid, inflated), "its inputs are released by the height, as before");
    }
}
