//! The transaction id of an outpoint. zcash_transparent 0.13 gives only its bytes.

use ::transparent::bundle::OutPoint;
use zcash_protocol::TxId;

pub(crate) trait OutPointExt {
    /// The id of the transaction that created the output.
    fn txid(&self) -> TxId;
}

impl OutPointExt for OutPoint {
    fn txid(&self) -> TxId {
        TxId::from_bytes(*self.hash())
    }
}
