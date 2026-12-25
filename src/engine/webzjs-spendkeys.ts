// How a seed's account gets into the WebZjs wallet without the seed going there (audit
// 2026-11-14, L11.1). Kept apart from the adapter (./webzjs.ts), which loads the wasm packages,
// so the rule can be unit-tested with stand-ins for their classes.
//
// WebZjs is two wasm modules: webzjs-wallet, which talks to the lightwalletd server, and
// webzjs-keys, which derives keys and signs and never touches the network. An account used to
// be added with `WebWallet.create_account(name, phrase, …)`, which derived the spending key
// from the seed phrase inside the wallet module, the network-facing one. Now the keys module
// derives the account's unified full viewing key and the seed's fingerprint, and only those
// two, which the wallet database stores anyway, go to the wallet module
// (`create_account_ufvk`). The account stored is the same, byte for byte
// (patches/webzjs/0006, tests/addresses.rs: seed_and_ufvk_accounts_encode_identically), so
// wallets created either way are not told apart, and existing ones are not touched.

/** The key classes of the keys module (webzjs-keys) that deriving an account needs. */
export interface KeysModule {
  UnifiedSpendingKey: new (
    network: string,
    seed: Uint8Array,
    hdIndex: number,
  ) => { to_unified_full_viewing_key(): { encode(network: string): string; free(): void }; free(): void };
  SeedFingerprint: new (seed: Uint8Array) => { to_bytes(): Uint8Array; free(): void };
}

/** What the wallet module (webzjs-wallet) is asked for: its own fingerprint class and the account call. */
export interface WalletAccounts<Fingerprint> {
  /** Objects cannot cross wasm modules: the fingerprint is rebuilt from its 32 bytes. */
  fingerprintFromBytes(bytes: Uint8Array): Fingerprint;
  createAccountUfvk(name: string, ufvk: string, fingerprint: Fingerprint, hdIndex: number, birthday: number): Promise<number>;
}

/**
 * The viewing key (encoded for `network`) and the seed fingerprint (32 bytes) of account
 * `hdIndex` of `seed`, derived in the keys module. `seed` is zero-filled before this returns,
 * and the module's key objects are freed.
 */
export function seedAccountKeys(
  keys: KeysModule,
  seed: Uint8Array,
  network: string,
  hdIndex: number,
): { ufvk: string; fingerprint: Uint8Array } {
  try {
    // wasm-bindgen copies the bytes into the keys module's memory on each call.
    const usk = new keys.UnifiedSpendingKey(network, seed, hdIndex);
    try {
      const viewingKey = usk.to_unified_full_viewing_key();
      try {
        const fp = new keys.SeedFingerprint(seed);
        try {
          return { ufvk: viewingKey.encode(network), fingerprint: fp.to_bytes() };
        } finally {
          fp.free();
        }
      } finally {
        viewingKey.free();
      }
    } finally {
      usk.free();
    }
  } finally {
    seed.fill(0);
  }
}

/**
 * Adds account `hdIndex` of `seed` to the wallet: the wallet module gets the account's viewing
 * key, the seed's fingerprint, the index and the birthday, and nothing of the seed. Resolves to
 * the account id. `seed` is zero-filled.
 */
export function addSeedAccount<Fingerprint>(
  keys: KeysModule,
  wallet: WalletAccounts<Fingerprint>,
  account: { name: string; network: string; seed: Uint8Array; hdIndex: number; birthday: number },
): Promise<number> {
  const { ufvk, fingerprint } = seedAccountKeys(keys, account.seed, account.network, account.hdIndex);
  return wallet.createAccountUfvk(account.name, ufvk, wallet.fingerprintFromBytes(fingerprint), account.hdIndex, account.birthday);
}
