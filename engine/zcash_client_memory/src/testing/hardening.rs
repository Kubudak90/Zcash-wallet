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
pub(super) fn golden_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("testdata/golden").join(name)
}

pub(super) const GOLDEN_MAINNET: &str = "wallet-v1-mainnet-0ac25a7.bin";
pub(super) const GOLDEN_FUNDED: &str = "wallet-v1-funded-0ac25a7.bin";

/// The network of the funded fixture: upstream's test network with NU6 through NU6.3 active
/// from Sapling activation, so that the wallet can hold Ironwood notes.
pub(super) fn funded_network() -> LocalNetwork {
    let activation = BlockHeight::from_u32(100_000);
    LocalNetwork {
        nu6: Some(activation),
        nu6_1: Some(activation),
        nu6_2: Some(activation),
        nu6_3: Some(activation),
        ..zcash_client_backend::data_api::testing::TestBuilder::<(), ()>::DEFAULT_NETWORK
    }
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
    use std::convert::Infallible;

    use ::transparent::{
        bundle::{OutPoint, TxOut},
        keys::TransparentKeyScope,
    };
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
                &usk,
                &[taddr],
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
