# WebZjs patches

`scripts/build-webzjs.sh` checks out the pinned WebZjs commit and applies every
`*.patch` here that is committed to this repository, with `git apply`, in file
name order. A patch that does not apply stops the build, and so does any
uncommitted change in this directory or in `engine/`, so nothing unreviewed
reaches `vendor/`.

The lockfile of the patched workspace is not in the patches: it is
`engine/webzjs.Cargo.lock`, a whole file, which the build script copies into
`.webzjs/` after the patches and before cargo runs with `--locked`. A patch that
changes dependencies goes with a new `engine/webzjs.Cargo.lock` in the same
commit; `--locked` fails the build if the two disagree. (0001 still carries a
`Cargo.lock` hunk against the pinned commit's lockfile; it applies, and the copy
replaces the result.)

The wallet backend, `zcash_client_memory`, is source in `engine/zcash_client_memory`
(see its `UPSTREAM.md`); 0003 points the WebZjs workspace at it by path, through
the symlink `celari-engine` -> `../engine` that 0003 adds (`.webzjs/` and `engine/`
side by side). The symlink keeps the crate inside the workspace's directory: cargo
derives a path package's `-C metadata` from its path relative to the workspace
root, but from its absolute path when it lies outside, and the wasm then depended
on where the checkout was.

Each file starts with a description; the diff follows.

| Patch | What it changes | Used by |
| --- | --- | --- |
| `0001-sync-progress.patch` | `WebWallet.sync_progress()`: lock-free block counters for the running sync pass. Also fixes a possible deadlock in `get_transaction_history` (a second `db.read()` while holding the first one). | `WebzjsEngine.syncProgress()`, the Home sync bar |
| `0002-memo.patch` | `WebWallet.pczt_create(account, to, value, memo?)`: an optional UTF-8 text memo (at most 512 bytes) for shielded recipients. A memo to a transparent or TEX address is rejected, as ZIP 321 requires. | `WebzjsEngine.send(..., memo)` |
| `0003-librustzcash-2026-10.patch` | Manifests, toolchain and cargo configuration: the librustzcash crates of 2026-10 from crates.io (NU6.2, NU6.3 Ironwood, NU7), `zcash_client_memory` from `../engine`, wasm-bindgen 0.2.129 and tonic-web-wasm-client 0.9.2, `nightly-2026-10-28`, the shared-memory linker flags. Builds only together with 0004. | the whole engine |
| `0004-ironwood-nu7.patch` | The Rust side of the same move: Ironwood balances, spends (proposal, PCZT, signing, proving with the branch's Orchard circuit, extraction), change to Ironwood from NU6.3, v6 transactions from NU7; per-pool counts in `sync_progress()`. Review round 3: NU7 boundary rules for building and sending PCZTs, history of rescanned sends, sync passes that free each batch and end after a time budget (`set_sync_pass_seconds`, `sync_progress().ended_early`), serving of the wallet's transaction data requests after each pass (`pending_data_requests()`), `AccountBalance.unshielded_pending`, `get_next_shielded_address`. Review round 5: batches bounded by the bytes of their compact blocks (`sync_progress().batch_blocks`, `batches_abandoned`, `largest_batch_bytes`), the tip read again under the database lock before a PCZT is stored, no build or send for an upgrade's activation block, `GetStatus` answers checked against the requested txid, an exactly sized `db_to_bytes`. Round 6: what is left to scan without waiting for a pass (`sync_progress().unscanned_blocks`, `wallet_tip`, `unscanned_visited`, from the memory backend's scan queue observer), history enhancement that can be turned off (`set_history_enhancement`) and status checks spaced out (`set_status_check_seconds`, default 300 s; `sync_progress().data_requests_skipped`), and the send refusals with a stable `code` (`UpgradePending`, `PcztWrongBranch`, `PcztExpired`; also the start of the message). Round 7: no `tracing-web` performance layer (its `performance.mark()`/`measure()` entries, several per scanned block, stayed in the browser until a reload) and one sync worker for every `sync()` call instead of a new Web Worker per call that was never closed. Native tests in `crates/webzjs-wallet/src/tests/`. | `WebzjsEngine` (balances, send, shield, sync loop, Receive), the network check |
| `0005-audit-2026-11.patch` | Security audit of 2026-11-14, glue part (`webzjs-wallet` only, no new dependency). The wallet database's coded errors reach JavaScript with a `code` property and the code at the start of the message, like the send refusals: `TreeConflict` and `ValueOutOfRange` (from `sync`, also across the sync worker, `get_wallet_summary` and every other database call). `WebWallet.reset_for_rescan()`, the opt-in repair rescan for those two (refused with code `WalletBusy` while a pass or a payment holds the database; it does not sync). `WebWallet.get_account_ufvks()`: every account id with its viewing key, also for a database that has never synced. `get_current_address`, `get_current_address_transparent` and `get_next_shielded_address` hand out an address only if the account's viewing key derives it at its recorded index (code `AddressMismatch` otherwise). The history leaves out a note above the money supply instead of panicking, and a fetched transaction holding such a note is not stored. | `WebzjsEngine.repair()`, `accountViewingKeys()`, `addresses()`, `walletError` (`src/engine/webzjs-errors.ts`), the unlock check in `src/state/controller.ts` |
| `0006-audit-2026-11-m2.patch` | Security audit of 2026-11-14, M2 (a server's chain tip made an unsent payment look expired), with the engine's part in `engine/zcash_client_memory` (`webzjs-wallet` only, no new dependency). A transaction the wallet built counts as expired (History status, its inputs spendable again) only once the tip has passed its expiry height **and** a wait has passed on the wallet's clock since it was built (`runtime::WalletClock`; about 6.8 hours after NU7 as 0006 made it, the height rule's own time, about 50 minutes, since 0008). `WebWallet.set_tip_ceiling(height?)`: the wallet's chain tip is not raised above the height the device's clock allows; `sync_progress().tip_deferred` counts the server's blocks above it. Build and send refusals with a `code`, before anything is stored or broadcast: `WalletTipAhead`, `TipAboveClock`, `TipTimeImplausible` (`pczt_create`, `pczt_shield`), `TipAboveClock`, `PcztExpiryTooFar` (`pczt_send`). **Open (the residual of M2, closed by 0008's conflict rule):** the expiry wait is long enough only for a tip at most about 850 blocks above the real chain. A wallet that was offline for D seconds and then syncs from a server serving made-up blocks 13 s apart can be built on a tip D / 25 s + 576 blocks above it, so from about two hours offline the wait is too short (ten hours offline: minable for about 14.8 hours, released after 6.8); a server that also gave false block times is bounded by the tip ceiling only. INFO-1: the tip read `pczt_send` makes while it holds the database is bounded (15 s, `TipReadTimeout`). L11.1: `create_account_ufvk` stores the account `create_account` stores (compared byte for byte), so the app keeps the seed phrase out of this module. | `WebzjsEngine.sync()`, `send()`, `shield()` (`set_tip_ceiling`), `syncProgress().tipDeferred`, `addSeedAccount()` (`src/engine/webzjs-spendkeys.ts`), `buildError`/`sendError` (`src/engine/webzjs-errors.ts`), the History status behind `src/lib/resend.ts` |
| `0007-audit-2026-11-review.patch` | Review of the fixes for the audit of 2026-11-14 (`webzjs-wallet` only, no new dependency; with the engine's part in `engine/zcash_client_memory`). M2, "tip lie, no blocks": a server's `GetLatestBlock` answer becomes the wallet's chain tip before a block of it arrives, and stayed when the pass failed; the next payment was built on it, 3,000 blocks above the real chain. `pczt_create` and `pczt_shield` now build only on a chain tip the wallet has scanned up to: a catch-up pass (one pass, with the pass budget) if it has not, and the refusal `TipNotScanned` if it still has not (an honest wallet meets it only while it is still syncing). The engine's time check behind `TipTimeImplausible` now holds the tip against every scanned block, also across a gap of unscanned blocks (a few made-up blocks far above the real tip). The engine's code `ServerDataRefused` (a server's answer no chain can hold, refused instead of stored) reaches JavaScript apart from `ValueOutOfRange` (the stored wallet needs a repair); documented, the conversion is generic. Tests for these, for a pending send across a repair, and one that asserts the M2 residual as it is today. | `buildError` (`TipNotScanned` -> `stillSyncing`), `walletError` (`ServerDataRefused` -> `ServerDataRefusedError`) in `src/engine/webzjs-errors.ts`; `src/lib/spendRefusal.ts` |
| `0008-audit-2026-11-m2-conflict.patch` | Security audit of 2026-11-14, M2, the conflict rule (`webzjs-wallet` only, no new dependency; with the engine's part in `engine/zcash_client_memory/src/earlier_sends.rs`). Once the wall-clock wait of an earlier send of the wallet's own (shown as expired) is over, and until it is mined or the app's clock floor reaches its expiry height, every new payment that pays out spends one of its inputs, or an output of a transaction this wallet built that spent one of them (proven from the wallet's own bytes, never from what a server's blocks say), so that the two cannot both be mined, whatever tip the earlier send was built on. The switch is the clock: a tip moved back below the expiry height does not end it. The wait (engine, `TransactionEntry::expiry_wait`) is now the height rule's own time from the tip the send was built on (3,025 s, about 50 minutes, after NU7; 3,075 s before; 30 to 60 days for a ZIP 318 crossing), no longer 6.8 hours: it is the rule's switch, not a protection of its own, and not zero, or a server could show a send as expired and move the tip back as the user pays again at any moment after the build. The wallet database refuses to store a payment that does not (code `EarlierSendUnresolved` with `expiry_height`, also from `pczt_send` and `create_proposed_transactions`); `pczt_create` and `propose_transfer` propose from one pool that can rule out every earlier send first, and refuse with `EarlierSendUnresolved` (`expiry_height`, `blocked`) before anything is built where none can. `WebWallet.set_chain_floor(height?)`. Costs: an input spent by a transaction the wallet did not build (another device, a server's claim) blocks payments until the floor passes the expiry (`blocked` 1); while the tip is below the expiry height of an earlier send whose wait is over, payments that pay out are refused with `blocked` 0 (an honest chain running late against the wait passes it within minutes; a server that moved the tip back, for as long as it keeps it there). What may happen: a server can have an earlier send shown as expired as soon as its wait is over (about 50 minutes after the build), however far the real chain is from its expiry height; the user may pay again, and only one of the two is mined, the server choosing which. Open: a server that had the earlier send mined and hides it until the floor passes its expiry; a copy of the wallet elsewhere that has no record of it; a server that shows the earlier send as expired and then, by a reorg, as mined just as the user pays again (a send reported as mined is no longer followed: it shows as confirmed). | `WebzjsEngine.sync()`, `send()`, `shield()` (`set_chain_floor`), `buildError`/`sendError` (`EarlierSendUnresolved` -> `earlierSendUnresolved`, `blocked`, `resumesAt` from `floorReachesAt`) in `src/engine/webzjs-errors.ts`; `src/lib/spendRefusal.ts` |
| `0009-history-recipients.patch` | The transaction history names the recipients of the wallet's payments (`webzjs-wallet` only, no new dependency; nothing in `engine/` changes and nothing stored changes: it reads the `to_address` the wallet database keeps for each sent output). `TransactionHistoryEntry.recipients`: for a `Sent` entry the recorded address of each output outside the account (change and outputs back to the account are not recipients), each once, in byte order, at most 16 (`RECIPIENTS_MAX`, the app's `RECIPIENT_TAGS_MAX`); an empty list for every other entry and for a payment whose outputs the wallet does not know. Collected in the pass the history already makes over the account's sent outputs; no address is logged. For a payment this wallet built, the address it was paid to as given (lower-case for unified and Sapling addresses); a unified or Sapling address in capitals is not parsed by `pczt_create`, so never paid or recorded. After a restore from the seed (history enhancement on), the receiver the payment went to, as an address: the address paid only where it had one receiver (a unified address of an Orchard receiver alone, a Sapling address, a transparent address); a repair keeps the addresses paid. | `historyFrom` (`recipients`) in `src/engine/webzjs-history.ts`; the confirm step's earlier payments to the same address (`src/lib/earlierPayments.ts`) |
| `0010-nu8.patch` | The librustzcash releases of 2026-12, which know NU8 (`webzjs-keys` and `webzjs-wallet`; new dependency versions, with `engine/` and both lockfiles). The upgrade rules of 0004 hold at NU8 without a change; tests at mainnet's activation height. An address in capitals is now taken, as its lower-case form. Transactions stay version 6; the stored wallet does not change. | `WEBZJS_UPGRADES` in `src/engine/webzjs-upgrades.ts`; `unpayableReason` in `src/lib/address.ts` (no payment to Sapling, ZIP 219) |

## Native tests

The engine's own tests run on the host (not in the browser), with the dependency
versions this repository pins (`cargo --locked`), through
`scripts/test-engine-native.sh`:

```sh
scripts/test-engine-native.sh            # the backend: engine/zcash_client_memory (~15 min)
bash scripts/build-webzjs.sh && scripts/test-engine-native.sh glue   # the patched webzjs-wallet glue (~5 min)
scripts/test-engine-native.sh -- mainnet_blocks --nocapture          # a filter, as with cargo test
```

- The backend suite is the main evidence for the code that holds the funds: the memory
  backend under zcash_client_backend's backend-independent test suite (the same tests
  zcash_client_sqlite runs), the PCZT tests, and real mainnet blocks with Ironwood actions
  from `engine/zcash_client_memory/testdata/`. The crate is not a member of the WebZjs
  workspace, so it has its own lockfile, `engine/zcash_client_memory/Cargo.lock`:
  `engine/webzjs.Cargo.lock` pruned by cargo to this crate, plus its test-only
  dev-dependencies. Before testing, the script checks that every crate the tests compile
  is at the version and checksum `engine/webzjs.Cargo.lock` ships (or is test-only). After
  a change to `engine/webzjs.Cargo.lock`, `scripts/test-engine-native.sh --refresh-lock`
  regenerates it; commit the two together.
- The glue suite (`crates/webzjs-wallet/src/tests/` after 0004) tests the history, the
  NU7 boundary rules, the sync passes and the serving of data requests against a mock
  lightwalletd and the same test vectors (read as
  `../../../engine/zcash_client_memory/testdata/` from the crate); after 0005 also the
  error codes, the repair rescan and the address check, the last one over the golden
  wallets in `testdata/golden/`; after 0006 the audit's M2 scenario (a mock that takes
  `SendTransaction`, relays nothing and serves made-up blocks; `tests/expiry.rs`); after 0007
  a server that names a tip without serving its blocks, a pending send across a repair, and
  the M2 residual (since 0008 `residual_ten_hours_offline_no_longer_double_pays`); after 0008
  the conflict rule (`tests/earlier_sends.rs`); after 0009 the recipients in the history
  (`tests/recipients.rs`); after 0010 the pause, sending and shielding
  around NU8 (`tests/boundary.rs`, `tests/nu7_pipeline.rs`).
- Both build into `.webzjs/target/native-tests` (a few GB; remove it when done).
- CI does not run them yet (see `docs/engine-port.md`, Deferred).

0001 and 0002 are meant to go upstream to ChainSafe/WebZjs; drop a patch once
the pinned commit contains the change. 0003 and 0004 move WebZjs off
ChainSafe's librustzcash fork, which stops at NU6.1.

To change a patch or add one, work in the checkout the build script leaves in
`.webzjs/`:

```sh
bash scripts/build-webzjs.sh            # checkout + patches + lockfile + build
cd .webzjs
git add -A && git commit -qm base       # the current patches as one commit
# ...edit...
git add -A                               # new files count too
git diff --cached -- . ':!Cargo.lock' > ../patches/webzjs/0006-something.patch   # then put a description on top
cp Cargo.lock ../engine/webzjs.Cargo.lock                            # if dependencies changed
```

Commit the new or edited patch (and lockfile) before the next build: the build
script refuses to run with uncommitted changes here or in `engine/`. It then
resets `.webzjs/` to the pinned commit and applies the patches again, so a patch
that only applies on top of local edits is caught there.
