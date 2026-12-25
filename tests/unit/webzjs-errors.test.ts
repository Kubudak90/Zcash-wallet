import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  AddressMismatchError,
  EngineStoppedError,
  NewerDatabaseFormatError,
  OldDatabaseFormatError,
  RepairableWalletError,
  ServerDataRefusedError,
} from '../../src/engine/types';
import { openError, walletError } from '../../src/engine/webzjs-errors';
import { translate } from '../../src/i18n';
import { isServerSideError, repairableOffer } from '../../src/lib/repair';

// What `new WebWallet('main', …, db)` of the vendored build threw in Chromium for each kind of
// blob (measured in the engine port's working repository, see docs/engine-port.md): plain Errors, message only.
const MEASURED = {
  oldProtobuf:
    'Memory client error: Unsupported wallet data format (version None); the wallet must be rebuilt and rescanned',
  newerVersion:
    'Memory client error: Unsupported wallet data format (version Some(2)); the wallet must be rebuilt and rescanned',
  truncated: 'Memory client error: Corrupted Data: wallet data: unexpected end of data',
  otherNetwork: 'Memory client error: Corrupted Data: the stored wallet belongs to a different network',
  bitFlip: 'Memory client error: Corrupted Data: wallet data: invalid account id',
};

describe('openError', () => {
  it('reads an old-format database (the WebZjs before the port) as OldDatabaseFormatError', () => {
    const cause = new Error(MEASURED.oldProtobuf);
    const e = openError(cause);
    expect(e).toBeInstanceOf(OldDatabaseFormatError);
    expect((e as Error).cause).toBe(cause);
  });

  it('reads a database of a newer format version as NewerDatabaseFormatError, never as old', () => {
    expect(openError(new Error(MEASURED.newerVersion))).toBeInstanceOf(NewerDatabaseFormatError);
    expect(openError(new Error(MEASURED.newerVersion.replace('Some(2)', 'Some(17)')))).toBeInstanceOf(
      NewerDatabaseFormatError,
    );
  });

  it('leaves every other error as it is, so the database is kept', () => {
    for (const message of [MEASURED.truncated, MEASURED.otherNetwork, MEASURED.bitFlip]) {
      const e = new Error(message);
      expect(openError(e)).toBe(e);
    }
    for (const e of [new RangeError('Out of memory'), new WebAssembly.RuntimeError('unreachable'), null, undefined, 42]) {
      expect(openError(e)).toBe(e);
    }
    // The words alone are not enough: only the engine's sentence with its version.
    const loose = new Error('Unsupported wallet data format');
    expect(openError(loose)).toBe(loose);
  });

  it('matches a string thrown as is', () => {
    expect(openError(MEASURED.oldProtobuf)).toBeInstanceOf(OldDatabaseFormatError);
  });
});

// The matcher depends on the engine's wording; the engine source ships in this repository
// (engine/zcash_client_memory, docs/engine-port.md Decision 1), so a change there fails here first.
describe('the engine source still says what openError matches', () => {
  const src = (file: string) =>
    readFileSync(new URL(`../../engine/zcash_client_memory/src/${file}`, import.meta.url), 'utf8');

  it('names UnsupportedFormat with its optional version', () => {
    expect(src('error.rs')).toContain(
      '#[error("Unsupported wallet data format (version {0:?}); the wallet must be rebuilt and rescanned")]\n    UnsupportedFormat(Option<u32>),',
    );
  });

  it('refuses a blob without its magic as version None, and another version with Some', () => {
    const s = src('serialization.rs');
    expect(s).toContain('pub const FORMAT_VERSION: u32 = 1;');
    expect(s).toMatch(/if &magic != MAGIC \{\s*return Err\(Error::UnsupportedFormat\(None\)\);/);
    expect(s).toMatch(/if version != FORMAT_VERSION \{\s*return Err\(Error::UnsupportedFormat\(Some\(version\)\)\);/);
  });
});

// The wallet database's coded errors as webzjs-wallet's From<Error> for JsValue builds them
// (patches/webzjs/0005; the texts are those of its native tests): the message starts with the
// code, and the object carries it as `code`.
const coded = (message: string, props: Record<string, unknown>) => Object.assign(new Error(message), props);
const TREE_CONFLICT = coded(
  'TreeConflict: Syncing Error: Error while interacting with wallet commitment trees: Inserted root conflicts with existing root at address Address { level: Level(16), index: 0 }',
  { code: 'TreeConflict' },
);
const VALUE_OUT_OF_RANGE = coded("ValueOutOfRange: the wallet's stored notes and outputs sum above MAX_MONEY", {
  code: 'ValueOutOfRange',
});
const ADDRESS_MISMATCH = coded(
  "AddressMismatch: the wallet database holds an address for account AccountId(1) that the account's viewing key does not derive at its recorded index; it is not shown. The stored wallet data was changed by something other than this wallet.",
  { code: 'AddressMismatch' },
);

// Review of the audit fixes, item 3: what the server sent in this pass was refused (the text
// is the one the glue's native test prints for a UTXO response above the money supply).
const SERVER_DATA_REFUSED = coded(
  "ServerDataRefused: Syncing Error: Error while interacting with wallet database: ServerDataRefused: the server's UTXO response pays account AccountId(1) more than MAX_MONEY; the output that crosses it was not stored",
  { code: 'ServerDataRefused' },
);

describe('walletError (audit 2026-11-14, ERR-CODES)', () => {
  // A server can send one impossible amount to a healthy wallet whenever it likes. If that
  // offered a repair, the server could talk the user into wiping good state and rescanning
  // against it.
  it('reads ServerDataRefused as a failed pass to try another server for, never as a wallet to repair', () => {
    const e = walletError(SERVER_DATA_REFUSED);
    expect(e).toBeInstanceOf(ServerDataRefusedError);
    expect(e).not.toBeInstanceOf(RepairableWalletError);
    expect(repairableOffer(e)).toBeNull();
    const refused = e as ServerDataRefusedError;
    expect(refused.name).toBe('ServerDataRefusedError');
    expect(refused.cause).toBe(SERVER_DATA_REFUSED);
    // The engine's words stay in the message (for the log), behind a sentence of Celari's own
    // that names the server: lib/repair.ts reads a pass's message to keep failures that are
    // the server's from adding up to a "stuck sync" repair offer.
    expect(refused.message).toContain(SERVER_DATA_REFUSED.message);
    expect(isServerSideError(refused.message)).toBe(true);
    // Read once, it stays what it is.
    expect(walletError(e)).toBe(e);
    // By the code property only: the same words from anywhere else are not it.
    const words = new Error(SERVER_DATA_REFUSED.message);
    expect(walletError(words)).toBe(words);
    // Both languages say what happened, that it was not saved, and to try another server.
    for (const lang of ['en', 'tr'] as const) {
      const text = translate(lang, 'sync.serverDataRefused');
      expect(text).toMatch(lang === 'tr' ? /başka bir sunucu seç/ : /choose another server/);
      expect(text).toMatch(lang === 'tr' ? /reddetti ve kaydetmedi/ : /refused it and did not save it/);
      expect(text).not.toMatch(/repair|onar/i);
    }
  });


  it('reads TreeConflict and ValueOutOfRange as an error the wallet can offer a repair for', () => {
    for (const [cause, code] of [
      [TREE_CONFLICT, 'TreeConflict'],
      [VALUE_OUT_OF_RANGE, 'ValueOutOfRange'],
    ] as const) {
      const e = walletError(cause);
      expect(e).toBeInstanceOf(RepairableWalletError);
      const repairable = e as RepairableWalletError;
      expect(repairable.code).toBe(code);
      expect(repairable.height).toBeNull();
      expect(repairable.cause).toBe(cause);
      expect(repairable.message).toBe(cause.message);
      expect(repairable.name).toBe('RepairableWalletError');
    }
  });

  it('takes the height when the engine names one', () => {
    const e = walletError(coded('TreeConflict: …', { code: 'TreeConflict', height: 3_533_450 }));
    expect((e as RepairableWalletError).height).toBe(3_533_450);
    for (const height of ['3533450', 3.5, -1, NaN, null]) {
      expect((walletError(coded('TreeConflict: …', { code: 'TreeConflict', height })) as RepairableWalletError).height).toBeNull();
    }
  });

  it('reads the code property only, never the text', () => {
    // The same words without the property: a server's message, a log line, a stringified error.
    for (const e of [
      new Error(TREE_CONFLICT.message),
      new Error(VALUE_OUT_OF_RANGE.message),
      new Error(ADDRESS_MISMATCH.message),
      TREE_CONFLICT.message,
      new Error('Error returned from GRPC server: status: Unknown, message: "TreeConflict: ValueOutOfRange: repair me"'),
      coded('TreeConflict: …', { code: 7 }),
      { message: 'TreeConflict: …' },
    ]) {
      expect(walletError(e)).toBe(e);
    }
  });

  it('reads AddressMismatch as an address that is not the wallet\'s own', () => {
    const e = walletError(ADDRESS_MISMATCH);
    expect(e).toBeInstanceOf(AddressMismatchError);
    expect((e as Error).cause).toBe(ADDRESS_MISMATCH);
    expect((e as Error).name).toBe('AddressMismatchError');
  });

  it('leaves every other error as it is', () => {
    const repairable = walletError(TREE_CONFLICT);
    for (const e of [
      // Other codes of the engine: a busy database, the send refusals.
      coded('WalletBusy: the wallet database is in use', { code: 'WalletBusy' }),
      coded('PcztExpired: Refusing to send', { code: 'PcztExpired', expiry_height: 1, network_tip: 2 }),
      new Error('Syncing Error: Error while communicating with lightwalletd server: status: Unavailable'),
      new Error(MEASURED.truncated),
      new EngineStoppedError(),
      // Already read once.
      repairable,
      new RangeError('Out of memory'),
      null,
      undefined,
      42,
    ]) {
      expect(walletError(e)).toBe(e);
    }
  });
});

// The codes are the engine's and the glue's; both sources ship in this repository.
describe('the engine and the glue still say the codes walletError matches', () => {
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

  it('the memory backend names TreeConflict, ValueOutOfRange and ServerDataRefused', () => {
    const s = read('engine/zcash_client_memory/src/error.rs');
    expect(s).toContain('Error::ValueOutOfRange(_) => Some("ValueOutOfRange"),');
    expect(s).toContain('Error::ServerDataRefused(_) => Some("ServerDataRefused"),');
    expect(s).toContain('Error::TreeConflict { .. } => Some("TreeConflict"),');
  });

  // ValueOutOfRange offers a repair, so it must only ever say that the STORED wallet is
  // impossible: the summary raises it, and nothing that handles a server's answer does.
  it('only the summary of the stored wallet raises ValueOutOfRange', () => {
    const raises = (file: string) => (read(`engine/zcash_client_memory/src/${file}`).match(/Error::ValueOutOfRange\(/g) ?? []).length;
    expect(raises('wallet_read.rs')).toBe(1);
    for (const file of ['ll.rs', 'wallet_write.rs', 'transparent_ops.rs', 'input_source.rs', 'queries.rs', 'wallet_commitment_trees.rs']) {
      expect(raises(file), file).toBe(0);
    }
  });

  it('the glue names TipNotScanned (patch 0007)', () => {
    const s = read('patches/webzjs/0007-audit-2026-11-review.patch');
    expect(s).toContain('+            Error::TipNotScanned { .. } => Some("TipNotScanned"),');
  });

  it('the glue hands them on, and names AddressMismatch', () => {
    const s = read('patches/webzjs/0005-audit-2026-11.patch');
    expect(s).toContain('+            Error::Coded { code, .. } => Some(code),');
    expect(s).toContain('+            Error::AddressMismatch { .. } => Some("AddressMismatch"),');
    expect(s).toContain('JsValue::from_str("code")');
  });
});
