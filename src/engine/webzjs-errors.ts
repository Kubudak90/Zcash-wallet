// Which errors of the vendored WebZjs mean what. Kept apart from the adapter
// (./webzjs.ts), which loads the wasm packages, so the rules can be unit-tested.
//
// WebZjs hands errors to JavaScript as plain Error objects whose message is the
// Rust error's Display text (webzjs-wallet error.rs: `js_sys::Error::new(…)`). The errors the
// app must tell apart also carry a `code` property (the send refusals; since patches/webzjs/0005
// the wallet database's TreeConflict and ValueOutOfRange, and AddressMismatch; since the review
// of the audit fixes ServerDataRefused and the refusal TipNotScanned): those are matched by the
// code. For the rest the message is all there is to match. The texts come from
// engine/zcash_client_memory/src/error.rs (`Error::UnsupportedFormat(Option<u32>)`), and
// tests/unit/webzjs-errors.test.ts checks that source still says them.

import {
  AddressMismatchError,
  NewerDatabaseFormatError,
  OldDatabaseFormatError,
  RepairableWalletError,
  ServerDataRefusedError,
  SpendRefusedError,
} from './types';
import { WEBZJS_UPGRADES, floorReachesAt } from './webzjs-upgrades';

/**
 * `MemoryWalletDb::decode_new` (serialization.rs) refuses a blob that does not start
 * with its magic as UnsupportedFormat(None): the protobuf format the WebZjs before the
 * port wrote. A blob with the magic but another format version is UnsupportedFormat(Some(v)):
 * version 1 is the first of this format, so any other comes from a newer build.
 */
const UNSUPPORTED_FORMAT = /Unsupported wallet data format \(version (None|Some\((\d+)\))\)/;

/** What an error from `new WebWallet(…, db)` means for Celari; other errors come back unchanged. */
export function openError(e: unknown): unknown {
  const message = e instanceof Error ? e.message : typeof e === 'string' ? e : null;
  const match = message === null ? null : UNSUPPORTED_FORMAT.exec(message);
  if (!match) return e;
  return match[1] === 'None' ? new OldDatabaseFormatError({ cause: e }) : new NewerDatabaseFormatError({ cause: e });
}

/**
 * The send refusals of the vendored WebZjs (webzjs-wallet error.rs, patches/webzjs/0004, round 6;
 * docs/engine-port.md, Decision 23; and patches/webzjs/0006, audit 2026-11-14, M2): an Error
 * whose message starts with "<code>: " and that carries `code` and the error's numbers as
 * properties. All are raised before anything is stored or broadcast.
 */
const REFUSAL =
  /^(UpgradePending|PcztWrongBranch|PcztExpired|WalletTipAhead|TipNotScanned|TipAboveClock|TipTimeImplausible|PcztExpiryTooFar|TipReadTimeout|EarlierSendUnresolved): /;
/** The numbers of UpgradePending in its text, for an Error that lost its properties on the way. */
const UPGRADE_PENDING = /^UpgradePending: Network upgrade at height (\d+) in (\d+) blocks/;
/**
 * zcash_client_backend's InsufficientFunds in the glue's generic error (Debug format), from
 * pczt_create: "An generic error occurred: Failed to propose the transfer (possibly insufficient
 * balance): InsufficientFunds { available: Zatoshis(0), required: Zatoshis(50010000) }", and from
 * pczt_shield: "An generic error occurred: Error when shielding: Change(InsufficientFunds { … })".
 * `required` includes the fee.
 */
const INSUFFICIENT_FUNDS = /\bInsufficientFunds \{ available: Zatoshis\((\d+)\), required: Zatoshis\((\d+)\) \}/;
/**
 * zcash_client_backend's ProposalError::TransactionTooLarge in the same generic error, from
 * pczt_create: "… Failed to propose the transfer (possibly insufficient balance):
 * Proposal(TransactionTooLarge { estimated_size: 350027, limit: 320000, … })".
 */
const TOO_LARGE = /\bTransactionTooLarge \{ estimated_size: \d+, limit: \d+/;
/**
 * zcash_client_backend's Error::RecipientAddressExpiry (Debug format), from pczt_create: "Failed to
 * create Pczt: RecipientAddressExpiry { payment_index: 0, error: HeightExpired { … } }". Whichever
 * AddressExpiryError it holds: the address expired by height or by time, or expires before the
 * transaction would.
 */
const ADDRESS_EXPIRED = /\bRecipientAddressExpiry \{ payment_index: \d+, error: /;

function messageOf(e: unknown): string | null {
  return e instanceof Error ? e.message : typeof e === 'string' ? e : null;
}

/** The properties of a thrown value (an Error's own, such as `code`); none for a string or null. */
function propsOf(e: unknown): Record<string, unknown> {
  return typeof e === 'object' && e !== null ? (e as Record<string, unknown>) : {};
}

/**
 * The refusal `e` is, if it is one. `trustText`: an error without a `code` property counts by
 * the start of its message too (one that was stringified on its way). Only where a wrong yes
 * costs nothing: see buildError and sendError.
 */
function refusal(e: unknown, message: string, trustText: boolean): SpendRefusedError | null {
  const props = propsOf(e);
  const code = typeof props.code === 'string' ? props.code : trustText ? REFUSAL.exec(message)?.[1] : undefined;
  const num = (name: string, fallback: string | undefined) => {
    const v =
      typeof props[name] === 'number' ? (props[name] as number) : fallback === undefined || !trustText ? NaN : Number(fallback);
    return Number.isSafeInteger(v) ? v : null;
  };
  switch (code) {
    case 'UpgradePending': {
      const text = UPGRADE_PENDING.exec(message);
      const activationHeight = num('activation_height', text?.[1]);
      const upgrade = WEBZJS_UPGRADES.find((u) => u.activation === activationHeight)?.name ?? null;
      return new SpendRefusedError(
        { reason: 'upgradePending', activationHeight, blocksLeft: num('blocks_left', text?.[2]), upgrade },
        { cause: e },
      );
    }
    case 'PcztWrongBranch':
      return new SpendRefusedError({ reason: 'wrongBranch' }, { cause: e });
    case 'PcztExpired':
      return new SpendRefusedError({ reason: 'expired' }, { cause: e });
    // Audit 2026-11-14, M2 (patches/webzjs/0006): raised before anything is built, stored or broadcast.
    case 'WalletTipAhead':
      return new SpendRefusedError({ reason: 'walletTipAhead' }, { cause: e });
    // Review of the M2 fix (patches/webzjs/0007): the wallet has not scanned up to its chain tip.
    case 'TipNotScanned':
      return new SpendRefusedError({ reason: 'stillSyncing' }, { cause: e });
    case 'TipAboveClock':
      return new SpendRefusedError({ reason: 'tipAboveClock' }, { cause: e });
    case 'TipTimeImplausible':
      return new SpendRefusedError({ reason: 'tipTimeImplausible' }, { cause: e });
    case 'PcztExpiryTooFar':
      return new SpendRefusedError({ reason: 'expiryTooFar' }, { cause: e });
    // Audit 2026-11-14, INFO-1: the server did not report its tip while pczt_send held the database.
    case 'TipReadTimeout':
      return new SpendRefusedError({ reason: 'serverNotAnswering' }, { cause: e });
    // Audit 2026-11-14, M2, the conflict rule (patches/webzjs/0008): an earlier payment that was
    // not confirmed may still be mined, and this one cannot spend anything of it right now (from
    // pczt_create before anything is built; from pczt_send before anything is stored).
    case 'EarlierSendUnresolved': {
      // `blocked` 1 (pczt_create): nothing of the earlier payment can be spent until the chain
      // floor reaches its expiry height, so say when that is (an estimate, from chainFloor's
      // inverse). 0 or absent (the store's refusal from pczt_send has no `blocked`): it may go
      // through in a few minutes (a payment's change confirms, or the chain passes the earlier
      // payment's expiry height and its funds come back), or with a smaller amount.
      const expiryHeight = num('expiry_height', undefined);
      const blocked = props.blocked === 1;
      return new SpendRefusedError(
        {
          reason: 'earlierSendUnresolved',
          blocked,
          expiryHeight,
          resumesAt: blocked && expiryHeight !== null ? floorReachesAt(expiryHeight) : null,
        },
        { cause: e },
      );
    }
    default:
      return null;
  }
}

/**
 * What an error from pczt_create or pczt_shield means: a SpendRefusedError for the refusals, for
 * a balance that does not cover the payment, for a payment of too many notes and for an expired
 * address (nothing was built), else the error unchanged.
 * Neither call broadcasts, so a refusal is also read from the text of an error that lost its
 * `code` on the way.
 */
export function buildError(e: unknown): unknown {
  const message = messageOf(e);
  if (message === null) return e;
  const refused = refusal(e, message, true);
  if (refused) return refused;
  if (TOO_LARGE.test(message)) return new SpendRefusedError({ reason: 'tooLarge' }, { cause: e });
  if (ADDRESS_EXPIRED.test(message)) return new SpendRefusedError({ reason: 'addressExpired' }, { cause: e });
  const funds = INSUFFICIENT_FUNDS.exec(message);
  if (!funds) return e;
  return new SpendRefusedError(
    { reason: 'insufficientFunds', availableZats: BigInt(funds[1]!), requiredZats: BigInt(funds[2]!) },
    { cause: e },
  );
}

/**
 * What an error from pczt_send means: a SpendRefusedError only for the refusals raised
 * before the transaction is stored or broadcast; any other error comes back unchanged, since
 * the transaction may have reached the network.
 *
 * Only the `code` property counts here, never the text (audit 2026-11-14, INFO-2): the engine
 * sets it on every refusal, and the adapter rethrows the engine's own object. A message that
 * merely starts like a refusal (a node's or a server's words passed on after the broadcast)
 * would otherwise tell the user that nothing went out when something may have.
 */
export function sendError(e: unknown): unknown {
  const message = messageOf(e);
  return (message !== null && refusal(e, message, false)) || e;
}

/**
 * What an error from sync, the summary, opening the database or the address calls means
 * (audit 2026-11-14, ERR-CODES; the codes of patches/webzjs/0005): a RepairableWalletError for
 * `TreeConflict` and `ValueOutOfRange`, an AddressMismatchError for `AddressMismatch`, a
 * ServerDataRefusedError for `ServerDataRefused`, else the error unchanged. Read from the `code`
 * property only, never from the text: an offer to rescan the whole wallet must not hang on words
 * a server can put into an error.
 *
 * `ServerDataRefused` is deliberately not a RepairableWalletError (review of the audit fixes,
 * item 3): the engine raises it for what a server sent and it refused, with nothing stored, so
 * the wallet needs another server, not a rescan. `ValueOutOfRange` is left for the one case
 * where the stored wallet itself is impossible (the summary).
 */
export function walletError(e: unknown): unknown {
  if (e instanceof RepairableWalletError || e instanceof AddressMismatchError || e instanceof ServerDataRefusedError) return e;
  const { code, height } = propsOf(e);
  switch (code) {
    case 'ServerDataRefused':
      return new ServerDataRefusedError({ cause: e });
    case 'TreeConflict':
    case 'ValueOutOfRange':
      return new RepairableWalletError(
        code,
        typeof height === 'number' && Number.isSafeInteger(height) && height >= 0 ? height : null,
        { cause: e },
      );
    case 'AddressMismatch':
      return new AddressMismatchError({ cause: e });
    default:
      return e;
  }
}
