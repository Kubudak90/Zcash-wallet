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
        let t = db.received_notes.get(&template).cloned().expect("the template note");
        let note_id = NoteId::new(t.txid(), t.pool(), 40 + u16::from(nf_byte));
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
                .get_received_outputs(*txid, target, ConfirmationsPolicy::MIN)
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
    /// ValueOutOfRange, before anything is written (a sync pass runs it inside
    /// `transactionally`, so the pass stores nothing). MAX_MONEY itself is a valid value.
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
            assert_eq!(err.code(), Some("ValueOutOfRange"), "{err}");
            assert!(err.to_string().starts_with("ValueOutOfRange: "), "{err}");
            assert_eq!(st.wallet().received_notes, notes, "nothing stored");
            assert_eq!(format!("{:?}", st.wallet().addresses), addresses, "no address row written");
        }
        st.wallet_mut()
            .put_received_sapling_note(&output(MAX_MONEY, 6, 0x78), txid, Some(h), None)
            .expect("MAX_MONEY itself is a valid value");
        let stored = st.wallet().received_notes.get(&NoteId::new(txid, ShieldedPool::Sapling, 6)).unwrap();
        assert_eq!(stored.value(), Some(Zatoshis::const_from_u64(MAX_MONEY)));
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
            assert_eq!(err.code(), Some("ValueOutOfRange"), "{pool:?}: {err}");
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
/// cannot hold more than MAX_MONEY for an account; neither can one transaction's outputs. A
/// summary whose sum overflows anyway (phantoms a live build stored across several passes)
/// fails with code ValueOutOfRange, which the app turns into a repair offer.
#[cfg(feature = "transparent-inputs")]
pub(super) mod impossible_amounts {
    use ::transparent::{
        address::TransparentAddress,
        bundle::{OutPoint, TxOut},
        keys::TransparentKeyScope,
    };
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
        assert_value_out_of_range(&e);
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
        assert_value_out_of_range(&st.wallet_mut().put_received_transparent_utxo(&more).unwrap_err());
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
                Some(::transparent::bundle::Bundle {
                    // An input the wallet does not know: the fee (which sums the outputs)
                    // cannot be computed, so nothing upstream adds the outputs up.
                    vin: vec![::transparent::bundle::TxIn::from_parts(
                        OutPoint::new([0xee; 32], 0),
                        taddr.script().into(),
                        u32::MAX,
                    )],
                    vout: values
                        .iter()
                        .map(|v| TxOut::new(Zatoshis::from_u64(*v).unwrap(), taddr.script().into()))
                        .collect(),
                    authorization: ::transparent::bundle::Authorized,
                }),
                None,
                None,
                None,
            )
            .freeze()
            .unwrap()
        };
        let crafted = tx(&[MAX_MONEY, 1]);
        let before = row_counts(st.wallet());
        let e = decrypt_and_store_transaction(&network, st.wallet_mut(), &crafted, Some(h))
            .expect_err("the outputs sum above MAX_MONEY");
        assert_value_out_of_range(&e);
        assert_eq!(row_counts(st.wallet()), before, "nothing stored");
        assert!(st.wallet().tx_table.get(&crafted.txid()).is_none());

        // A transaction paying the wallet MAX_MONEY in all is possible, and stored.
        let possible = tx(&[MAX_MONEY - 5, 5]);
        decrypt_and_store_transaction(&network, st.wallet_mut(), &possible, Some(h)).unwrap();
        assert_eq!(
            st.wallet().transparent.iter().filter(|o| *o.outpoint().txid() == possible.txid()).count(),
            2
        );
    }

    /// The same for a compact block: one transaction's transparent outputs to the wallet
    /// sum above MAX_MONEY. The scan fails with code ValueOutOfRange and stores nothing.
    /// Before: the outputs were stored, and the summary overflowed.
    #[test]
    fn audit_m3_compact_tx_outputs_above_max_money_refused() {
        let (mut st, _, taddr) = wallet();
        let max = Zatoshis::const_from_u64(MAX_MONEY);
        let (h, _, txid) = st.generate_next_block_transparent(&[], &[(taddr, max), (taddr, Zatoshis::const_from_u64(1))]);
        let before = row_counts(st.wallet());
        match st.try_scan_cached_blocks(h, 1) {
            Err(ChainError::Wallet(e)) => assert_value_out_of_range(&e),
            other => panic!("expected the wallet's ValueOutOfRange, got {other:?}"),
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
