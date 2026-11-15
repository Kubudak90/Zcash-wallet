use std::{array::TryFromSliceError, convert::Infallible};

use shardtree::error::{InsertionError, ShardTreeError};
use transparent::address::TransparentAddress;
use zcash_address::ConversionError;
use zcash_keys::{
    encoding::TransparentCodecError,
    keys::{AddressGenerationError, DerivationError},
};
use zcash_primitives::transaction::TxId;
use zcash_protocol::{ShieldedPool, consensus::BlockHeight, memo};

use crate::AccountId;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Account not found: {0:?}")]
    AccountUnknown(AccountId),
    #[error("Account out of range.")]
    AccountOutOfRange,
    #[error("Address Conversion error: {0}")]
    ConversionError(ConversionError<&'static str>),
    #[error("Address not recognized: {0:?}")]
    AddressNotRecognized(TransparentAddress),
    #[error("Error generating address: {0}")]
    AddressGeneration(AddressGenerationError),
    #[error("Balance error: {0}")]
    Balance(#[from] zcash_protocol::value::BalanceError),
    #[error(
        "An error occurred while processing an account due to a failure in deriving the account's keys: {0}"
    )]
    BadAccountData(String),
    #[error("Error converting byte vec to array: {0:?}")]
    ByteVecToArrayConversion(Vec<u8>),
    #[error("Chain height unknown")]
    ChainHeightUnknown,
    #[error("Conflicting Tx Locator map entry")]
    ConflictingTxLocator,
    #[error("Corrupted Data: {0}")]
    CorruptedData(String),
    #[error("Error deriving key: {0}")]
    KeyDerivation(DerivationError),
    #[error("Failed to convert between integer types")]
    IntegerConversion(#[from] std::num::TryFromIntError),
    #[error("Infallible")]
    Infallible(#[from] Infallible),
    #[error("Invalid scan range start {0}, end {1}: {2}")]
    InvalidScanRange(BlockHeight, BlockHeight, String),
    #[error("Seed must be between 32 and 252 bytes in length.")]
    InvalidSeedLength,
    #[error("Io Error: {0}")]
    Io(std::io::Error),
    #[error("Memo decryption failed: {0}")]
    MemoDecryption(memo::Error),
    #[error("Expected field missing: {0}")]
    Missing(String),
    #[error("Note not found")]
    NoteNotFound,
    #[error("Blocks are non sequental")]
    NonSequentialBlocks,
    #[error("Orchard specific code was called without the 'orchard' feature enabled")]
    OrchardNotEnabled,
    #[error("Other error: {0}")]
    Other(String),
    #[error("Requested rewind to invalid block height. Safe height: {0:?}, requested height {1:?}")]
    RequestedRewindInvalid(Option<BlockHeight>, BlockHeight),
    #[cfg(feature = "transparent-inputs")]
    #[error("Requested gap limit {1} reached for account {0:?}")]
    ReachedGapLimit(AccountId, u32),
    #[error("ShardTree error: {0}")]
    ShardTree(ShardTreeError<Infallible>),
    #[error("String Conversion error: {0}")]
    StringConversion(#[from] std::string::FromUtf8Error),
    #[error("Transaction not in table: {0}")]
    TransactionNotFound(TxId),
    #[error("Error converting transparent address: {0}")]
    TransparentCodec(#[from] TransparentCodecError),
    #[cfg(feature = "transparent-inputs")]
    #[error("Transparent derivation: {0}")]
    TransparentDerivation(bip32::Error),
    /// The stored wallet is not in this build's format (an old protobuf blob, or another
    /// format version). The wallet must be rebuilt from its keys and rescanned.
    #[error("Unsupported wallet data format (version {0:?}); the wallet must be rebuilt and rescanned")]
    UnsupportedFormat(Option<u32>),
    #[error("Error converting nullifier from slice: {0}")]
    NullifierFromSlice(#[from] TryFromSliceError),
    #[error("Error decoding ufvk string: {0}")]
    UfvkDecodeError(String),
    #[error("Viewing key not found for account: {0:?}")]
    ViewingKeyNotFound(AccountId),
    #[error("Error parsing zcash address: {0}")]
    ParseZcashAddress(zcash_address::ParseError),
    #[error("Unknown zip32 derivation error")]
    UnknownZip32Derivation,

    #[error("Error converting int to zip32: {0}")]
    Zip32FromInt(zip32::TryFromIntError),

    /// The wallet's STORED notes and outputs sum to what no valid chain can hold: above
    /// MAX_MONEY (audit 2026-11-14, M3/M8). Code `ValueOutOfRange`; the app offers a repair
    /// rescan, the only thing that clears it. Raised by the summary alone
    /// (`get_wallet_summary`), never for arithmetic overflow elsewhere (that stays `Balance`,
    /// without a code), and never for what a server sends: that is [`Self::ServerDataRefused`].
    #[error("ValueOutOfRange: {0}")]
    ValueOutOfRange(String),
    /// Something the server sent in this pass that no valid chain can hold, refused instead
    /// of stored (review of the audit fixes, item 3): a note above MAX_MONEY in a compact
    /// block or a fetched transaction (M8), one transaction's transparent outputs or one UTXO
    /// response summing above MAX_MONEY (M3). Code `ServerDataRefused`.
    ///
    /// Nothing impossible entered the wallet, so there is nothing for a repair to cure: the
    /// app must NOT offer the repair rescan for this code (a server could otherwise send one
    /// impossible amount to a healthy wallet and talk its user into wiping good state and
    /// rescanning against that same server). It is a failed pass whose cure is another server.
    ///
    /// What is stored: for a block or a fetched transaction, nothing of it (the write is rolled
    /// back). For a UTXO response, not the output that crosses MAX_MONEY nor any after it; the
    /// outputs before it are stored, each a possible amount, as any output a server reports is
    /// (the wallet cannot check one against the chain). The summary goes on working.
    #[error("ServerDataRefused: {0}")]
    ServerDataRefused(String),
    /// A note commitment tree conflicts with what the server reports (audit 2026-11-14, M9).
    /// Code `TreeConflict`; the app offers a repair rescan, but only after the same conflict
    /// has shown with another server.
    ///
    /// Why not at once: the conflict is between a node the wallet holds and one that came in
    /// (a subtree root the server reports, or the note commitments of scanned blocks), and
    /// nothing in the wallet says which of the two is wrong. A wrong root an earlier server
    /// had the wallet store (M9 proper) fails every later pass, against every server, until a
    /// repair rescan clears the tree: truncation keeps the cap. A wrong root, or made-up
    /// blocks, sent to a wallet whose tree is right fails the pass in the same place with the
    /// same error and stores nothing: that wallet needs another server, not a rescan. Both
    /// sides are a server's word (the stored root, the scanned blocks, the frontier of the
    /// birthday), so the code cannot tell the two apart; what can is whether the conflict
    /// stays when the server changes.
    #[error("TreeConflict: the {pool:?} note commitment tree conflicts with {what}; the wallet needs a repair rescan")]
    TreeConflict {
        pool: Option<ShieldedPool>,
        what: String,
    },
    /// A transaction to be stored spends nothing of an earlier send of this wallet that the
    /// wallet no longer counts but the chain may still mine (audit 2026-11-14, M2, the conflict
    /// rule; `MemoryWalletDb::unresolved_sends`): both could be mined, and the user, who sees
    /// the earlier one as expired, may be paying the same recipient again. Code
    /// `EarlierSendUnresolved`. Nothing was stored, so nothing can be broadcast.
    #[error("EarlierSendUnresolved: an earlier payment of this wallet ({txid}), shown as expired, can still be mined up to height {expiry_height}, and this transaction spends none of its funds, so both could be mined. Nothing was stored or sent.")]
    EarlierSendUnresolved {
        txid: TxId,
        expiry_height: BlockHeight,
    },
}

impl Error {
    /// A stable code for the errors the app handles specially, or `None` (audit 2026-11-14,
    /// ERR-codes). The glue copies it to the `code` property of the JavaScript error; the app
    /// matches on that, never on the text.
    ///
    /// `Error::ShardTree` holding an insert conflict is classified as `TreeConflict` with its
    /// text unchanged; that covers conflicts raised by `put_blocks` and by truncation's
    /// `reset_pool_to_subtree_roots`. A generic `Balance(Overflow)` gets no code: it also
    /// comes from honest arithmetic (e.g. proposal note metadata), which a repair would not fix.
    ///
    /// What each code says about the stored wallet: `ValueOutOfRange`, it holds amounts no
    /// chain can (repair); `ServerDataRefused`, it is as it was and the server's answer was
    /// refused (another server, never a repair); `TreeConflict`, either of the two (another
    /// server first, repair if it stays: see [`Error::TreeConflict`]).
    pub fn code(&self) -> Option<&'static str> {
        match self {
            Error::ValueOutOfRange(_) => Some("ValueOutOfRange"),
            Error::ServerDataRefused(_) => Some("ServerDataRefused"),
            Error::TreeConflict { .. } => Some("TreeConflict"),
            Error::EarlierSendUnresolved { .. } => Some("EarlierSendUnresolved"),
            Error::ShardTree(e) if is_tree_conflict(e) => Some("TreeConflict"),
            _ => None,
        }
    }
}

impl Error {
    /// The numbers of an error with a [`code`](Self::code), for the glue to hand to JavaScript
    /// with the code: `expiry_height` for `EarlierSendUnresolved` (the height up to which the
    /// earlier payment can be mined, from which the app estimates when the chain floor reaches
    /// it); none for the others.
    pub fn details(&self) -> Vec<(&'static str, u32)> {
        match self {
            Error::EarlierSendUnresolved { expiry_height, .. } => vec![("expiry_height", u32::from(*expiry_height))],
            _ => vec![],
        }
    }
}

/// Whether a note commitment tree error is a conflict between a stored node and one being
/// inserted (audit 2026-11-14, M9): a subtree root or block range the server reports that
/// differs from what the tree holds. `put_*_subtree_roots` returns `ShardTreeError` itself
/// (sync's `Error::WalletTrees`), so the glue classifies it with this function.
pub fn is_tree_conflict<S>(e: &ShardTreeError<S>) -> bool {
    matches!(e, ShardTreeError::Insert(InsertionError::Conflict(_)))
}

impl From<zcash_address::ParseError> for Error {
    fn from(e: zcash_address::ParseError) -> Self {
        Error::ParseZcashAddress(e)
    }
}

#[cfg(feature = "transparent-inputs")]
impl From<bip32::Error> for Error {
    fn from(value: bip32::Error) -> Self {
        Error::TransparentDerivation(value)
    }
}
impl From<ConversionError<&'static str>> for Error {
    fn from(value: ConversionError<&'static str>) -> Self {
        Error::ConversionError(value)
    }
}

impl From<DerivationError> for Error {
    fn from(value: DerivationError) -> Self {
        Error::KeyDerivation(value)
    }
}

impl From<AddressGenerationError> for Error {
    fn from(value: AddressGenerationError) -> Self {
        Error::AddressGeneration(value)
    }
}

impl From<memo::Error> for Error {
    fn from(value: memo::Error) -> Self {
        Error::MemoDecryption(value)
    }
}

impl From<std::io::Error> for Error {
    fn from(value: std::io::Error) -> Self {
        Error::Io(value)
    }
}

impl From<ShardTreeError<Infallible>> for Error {
    fn from(value: ShardTreeError<Infallible>) -> Self {
        Error::ShardTree(value)
    }
}

impl From<Vec<u8>> for Error {
    fn from(value: Vec<u8>) -> Self {
        Error::ByteVecToArrayConversion(value)
    }
}

impl From<zip32::TryFromIntError> for Error {
    fn from(value: zip32::TryFromIntError) -> Self {
        Error::Zip32FromInt(value)
    }
}

#[cfg(feature = "transparent-inputs")]
impl From<zcash_keys::keys::transparent::gap_limits::GapAddressesError<Error>> for Error {
    fn from(e: zcash_keys::keys::transparent::gap_limits::GapAddressesError<Error>) -> Self {
        use zcash_keys::keys::transparent::gap_limits::GapAddressesError;
        match e {
            GapAddressesError::Storage(e) => e,
            GapAddressesError::AddressGeneration(e) => Error::AddressGeneration(e),
            GapAddressesError::AccountUnknown => {
                Error::Other("gap address generation for an unknown account".into())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use incrementalmerkletree::{Address, Level};
    use shardtree::error::{InsertionError, QueryError, ShardTreeError};
    use zcash_protocol::{ShieldedPool, value::BalanceError};

    use super::*;

    /// The codes the glue and the app match on (audit 2026-11-14, ERR-codes): the coded
    /// variants' texts start with "<code>: ", a tree insert conflict is classified without
    /// changing its text, and every other error, generic balance overflow included, has no
    /// code and keeps its text.
    #[test]
    fn codes_are_stable() {
        let e = Error::ValueOutOfRange("received note value".into());
        assert_eq!(e.code(), Some("ValueOutOfRange"));
        assert_eq!(e.to_string(), "ValueOutOfRange: received note value");

        // What the server sent was refused and nothing stored: its own code, so that the app
        // never offers to repair a wallet for it (review of the fixes, item 3).
        let e = Error::ServerDataRefused("received note value above MAX_MONEY".into());
        assert_eq!(e.code(), Some("ServerDataRefused"));
        assert_eq!(e.to_string(), "ServerDataRefused: received note value above MAX_MONEY");

        let e = Error::TreeConflict {
            pool: Some(ShieldedPool::Sapling),
            what: "blocks 10..12".into(),
        };
        assert_eq!(e.code(), Some("TreeConflict"));
        assert!(e.to_string().starts_with("TreeConflict: "), "{e}");

        let conflict: ShardTreeError<Infallible> =
            ShardTreeError::Insert(InsertionError::Conflict(Address::from_parts(Level::from(16), 0)));
        assert!(is_tree_conflict(&conflict));
        let text = Error::ShardTree(conflict.clone()).to_string();
        assert_eq!(text, format!("ShardTree error: {conflict}"), "the text is unchanged");
        assert_eq!(Error::ShardTree(conflict).code(), Some("TreeConflict"));

        let other: ShardTreeError<Infallible> = ShardTreeError::Insert(InsertionError::TreeFull);
        assert!(!is_tree_conflict(&other));
        assert_eq!(Error::ShardTree(other).code(), None);
        let query: ShardTreeError<Infallible> = ShardTreeError::Query(QueryError::NotContained(
            Address::from_parts(Level::from(16), 0),
        ));
        assert!(!is_tree_conflict(&query));
        assert!(is_tree_conflict::<String>(&ShardTreeError::Insert(InsertionError::Conflict(
            Address::from_parts(Level::from(0), 3)
        ))));

        // Generic overflow also comes from honest arithmetic (proposal metadata): no code.
        assert_eq!(Error::Balance(BalanceError::Overflow).code(), None);

        // Texts the app already reads (tests/unit/webzjs-errors.test.ts) are unchanged.
        let e = Error::CorruptedData("wallet data: unexpected end of data".into());
        assert_eq!(e.code(), None);
        assert_eq!(e.to_string(), "Corrupted Data: wallet data: unexpected end of data");
        let e = Error::UnsupportedFormat(Some(2));
        assert_eq!(e.code(), None);
        assert_eq!(
            e.to_string(),
            "Unsupported wallet data format (version Some(2)); the wallet must be rebuilt and rescanned"
        );
    }
}
