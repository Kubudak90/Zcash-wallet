# zcash_client_memory: origin

This crate is Celari's port of the in-memory wallet backend that ChainSafe
WebZjs uses.

- Origin: https://github.com/ChainSafe/librustzcash-nu61, branch
  `feat/snap-nu61`, commit `52efe30ef39b2d1871be5673d1921ff33472b347`
  (2026-01-27), directory `zcash_client_memory/`. That is the commit ChainSafe
  WebZjs `a50df944c32243cb8da9f86e7d52cb65ac926439` has in its Cargo.lock.
  The fork is upstream librustzcash `main` of 2026-01-10 plus this crate.
- Licence: MIT OR Apache-2.0, as in the origin repository. `LICENSE-MIT` and
  `LICENSE-APACHE` here are that repository's files, unchanged.
- The first commit that adds this directory to the Celari repository is the
  verbatim import of the origin directory; every later change is an ordinary
  commit on top, so `git log -p -- engine/zcash_client_memory` is the full
  record of what Celari changed.

## What Celari changed

- Ported from the fork's librustzcash snapshot (NU6.1) to the crates.io
  releases of 2026-10-21: zcash_client_backend 0.25.0, zcash_primitives 0.31.0,
  zcash_keys 0.17.0, zcash_protocol 0.11.0, orchard 0.16, sapling-crypto 0.9,
  shardtree 0.8. These know NU6.2, NU6.3 (Ironwood) and NU7.
- Then moved to the releases of 2026-12: zcash_client_backend 0.26.0,
  zcash_primitives 0.32.1, zcash_keys 0.18.1, zcash_protocol 0.12.1, orchard
  0.17, sapling-crypto 0.10, which know NU8. The reference for what a backend
  does is zcash_client_sqlite 0.24.0 since; the saved format did not change
  (`docs/engine-port.md`, "NU8", lists what differs from upstream and why).
- The wallet implements zcash_client_backend's low-level traits
  (`data_api::ll::LowLevelWalletRead` / `LowLevelWalletWrite`) and delegates
  block and transaction storage to `data_api::ll::wallet`, so note accounting,
  nullifier tracking for all three shielded pools and anchor retention are
  upstream logic.
- A third shielded pool, Ironwood (Orchard-shaped notes in a separate pool with
  its own note commitment tree and nullifier set).
- `Cargo.toml` names its dependencies directly: the crate is a path dependency
  of the WebZjs workspace, not a member of it.
- Two deliberate departures from zcash_client_sqlite 0.23's `update_chain_tip`
  (review round 7, SYNC-1 and SYNC-2; both worth reporting upstream, which has
  the same code): a tip below the wallet's chain tip, but not below a scanned
  block, drops the scan queue above it, so one inflated `GetLatestBlock` answer
  no longer stays the wallet's tip for good; and a tip below the birthday of a
  wallet that has scanned nothing queues nothing instead of panicking in
  `ScanRange::from_parts`. `Cargo.toml` sets `build = false` (DRIFT-2).
- Three more departures from zcash_client_sqlite 0.23, for a server that lies
  about the chain tip (security audit of 2026-11-14, M2; none changes what is
  stored). With a clock (`set_wall_clock`), a transaction the wallet built
  counts as expired only once the tip has passed its expiry height and the time
  a real chain needs has passed since it was built
  (`TransactionEntry::is_mined_or_unexpired_at` in place of sqlite's
  `tx_unexpired_condition` alone; without a clock, and for every other
  transaction, the height rule as upstream). With a tip ceiling
  (`set_tip_ceiling`), `update_chain_tip` takes a tip above it as the ceiling,
  and the range `scan_complete` extends for a subtree ends there at most.
  `unbuildable_tip` and `implausible_tip_time` have no upstream counterpart:
  what a caller checks before it builds a transaction on the wallet's tip (that
  the tip is a scanned block, and that the times of the scanned blocks can be a
  chain's).
- `reset_for_rescan` (the opt-in repair, no upstream counterpart) queues status
  requests for the kept transactions no rescan finds. Refusals of what a server
  sends (a note or a sum above MAX_MONEY) have the code `ServerDataRefused`,
  apart from `ValueOutOfRange` for stored state (review of the audit fixes).
- Code adapted from upstream zcash_client_backend or zcash_client_sqlite
  (MIT OR Apache-2.0, Electric Coin Company) says so in a comment naming the
  source file and version.
