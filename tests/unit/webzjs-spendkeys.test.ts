// Audit 2026-11-14, L11.1: a seed's account is added to the WebZjs wallet from its viewing key
// and the seed's fingerprint. The seed stays in the keys module; the wallet module, which talks
// to the server, gets neither the phrase nor the seed.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { addSeedAccount, seedAccountKeys, type KeysModule } from '../../src/engine/webzjs-spendkeys';

/** Stand-ins for the keys module's classes that record what they were given and whether they were freed. */
function fakeKeys() {
  const log: string[] = [];
  const seeds: Uint8Array[] = [];
  class UnifiedSpendingKey {
    constructor(
      readonly network: string,
      seed: Uint8Array,
      readonly hdIndex: number,
    ) {
      // wasm-bindgen copies the bytes at the call: what the module holds is its own copy.
      seeds.push(seed.slice());
      log.push(`usk(${network}, ${seed.length} bytes, ${hdIndex})`);
    }
    to_unified_full_viewing_key() {
      return {
        encode: (network: string) => `uview1-${network}-${this.hdIndex}`,
        free: () => void log.push('ufvk.free'),
      };
    }
    free() {
      log.push('usk.free');
    }
  }
  class SeedFingerprint {
    constructor(seed: Uint8Array) {
      seeds.push(seed.slice());
      log.push(`fingerprint(${seed.length} bytes)`);
    }
    to_bytes() {
      return new Uint8Array(32).fill(0xfb);
    }
    free() {
      log.push('fingerprint.free');
    }
  }
  const keys: KeysModule = { UnifiedSpendingKey, SeedFingerprint };
  return { keys, log, seeds };
}

const SEED = () => Uint8Array.from({ length: 64 }, (_, i) => i + 1);

describe('a seed account without the seed in the wallet module', () => {
  it('derives the viewing key and the fingerprint in the keys module and wipes the seed', () => {
    const { keys, log, seeds } = fakeKeys();
    const seed = SEED();
    const derived = seedAccountKeys(keys, seed, 'main', 0);
    expect(derived).toEqual({ ufvk: 'uview1-main-0', fingerprint: new Uint8Array(32).fill(0xfb) });
    // Both classes got the whole seed, then every object was freed and the seed zero-filled.
    expect(seeds).toEqual([SEED(), SEED()]);
    expect(log).toEqual(['usk(main, 64 bytes, 0)', 'fingerprint(64 bytes)', 'fingerprint.free', 'ufvk.free', 'usk.free']);
    expect([...seed].every((b) => b === 0)).toBe(true);
  });

  it('wipes the seed and frees the key when the keys module throws', () => {
    const { keys, log } = fakeKeys();
    const failing: KeysModule = {
      UnifiedSpendingKey: keys.UnifiedSpendingKey,
      SeedFingerprint: class {
        constructor() {
          throw new Error('seed too short');
        }
        to_bytes(): Uint8Array {
          return new Uint8Array();
        }
        free() {}
      },
    };
    const seed = SEED();
    expect(() => seedAccountKeys(failing, seed, 'main', 0)).toThrow('seed too short');
    expect([...seed].every((b) => b === 0)).toBe(true);
    expect(log).toContain('usk.free');
  });

  it('hands the wallet module the viewing key, the fingerprint, the index and the birthday only', async () => {
    const { keys } = fakeKeys();
    const seed = SEED();
    const given: unknown[][] = [];
    const account = await addSeedAccount(
      keys,
      {
        fingerprintFromBytes: (bytes) => {
          given.push(['from_bytes', bytes]);
          return { fingerprint: [...bytes] };
        },
        createAccountUfvk: async (...args) => {
          given.push(['create_account_ufvk', ...args]);
          return 7;
        },
      },
      { name: 'Celari', network: 'main', seed, hdIndex: 0, birthday: 3_533_400 },
    );
    expect(account).toBe(7);
    const fp = new Uint8Array(32).fill(0xfb);
    expect(given).toEqual([
      ['from_bytes', fp],
      ['create_account_ufvk', 'Celari', 'uview1-main-0', { fingerprint: [...fp] }, 0, 3_533_400],
    ]);
    // Nothing the wallet module was given is the seed, holds it, or is as long as it.
    const original = SEED();
    const flat = JSON.stringify(given, (_k, v) => (v instanceof Uint8Array ? [...v] : v));
    expect(flat).not.toContain(JSON.stringify([...original]).slice(1, -1));
    for (const call of given) {
      for (const arg of call) {
        if (arg instanceof Uint8Array) expect(arg.length).toBe(32);
        expect(arg).not.toBe(seed);
      }
    }
    expect([...seed].every((b) => b === 0)).toBe(true);
  });

  it('is what the adapter uses: the phrase is not passed to the wallet module', () => {
    const adapter = readFileSync(new URL('../../src/engine/webzjs.ts', import.meta.url), 'utf8');
    // The call that took the phrase into the network-facing module is gone ...
    expect(adapter).not.toMatch(/\.create_account\(/);
    // ... and the account goes in through the viewing key, as ./webzjs-spendkeys.ts does it.
    expect(adapter).toMatch(/return addSeedAccount\(/);
    expect(adapter).toMatch(/wallet\.create_account_ufvk\(name, ufvk, fingerprint, hdIndex, height\)/);
  });
});
