# Golden wallet blobs (serialization format version 1)

Stored-format fixtures for the in-memory wallet (security audit of 2026-11-14, PRE-golden).
Both were written by `MemoryWalletDb::encode` at commit 0ac25a7, whose engine is the one the
live wallet build ships, before any engine change of the audit fixes. They contain no user
data: test seeds only.

- `wallet-v1-mainnet-0ac25a7.bin`: the mainnet wallet of `src/testing/mainnet_blocks.rs`
  (seed `[7; 32]`, birthday 3533399) with every real Sapling, Orchard and Ironwood subtree
  root from `../mainnet-3533400/`, the 109 real blocks scanned, and one transparent output
  reported by a UTXO query. Generator: `write_golden_mainnet_v1`.
- `wallet-v1-funded-0ac25a7.bin`: a wallet built through zcash_client_backend's test
  framework (`TestState`, regtest-like local network with NU6.3 active): received notes in all
  three pools, a received memo, change, spent notes, a wallet-created send with sent outputs
  and memos, a shielded and an unspent transparent output, an unmined send with a status
  request, an enhancement request, an output lock, spend maps and raw transactions.
  Generator: `write_golden_funded_v1` (in `src/testing/hardening.rs`).

`golden_v1_blobs_decode_and_reencode_identically` checks on every test run that both decode,
re-encode byte for byte, have a wallet summary and the row counts recorded at generation.
Do not regenerate them to make a change pass: a change that needs new fixtures changes what
existing wallets have stored. The generators are deterministic (a second run writes the same
bytes).
