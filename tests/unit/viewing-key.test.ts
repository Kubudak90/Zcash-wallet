import { describe, expect, it } from 'vitest';

import { sameViewingKey, ufvkItems, viewingKeysMatch } from '../../src/lib/viewingKey';
import { encodeUfvk, itemBytes, syntheticUfvk } from './helpers/ufvk';

// Audit 2026-11-14, M1.2: the wallet database opened on unlock must belong to the secret the
// vault opened. The two sides are compared by their viewing keys' items.
describe('ufvkItems', () => {
  it('decodes the items of a unified full viewing key', () => {
    const items = ufvkItems(syntheticUfvk('a'));
    expect([...items!.keys()]).toEqual([0x00, 0x02, 0x03]);
    expect(items!.get(0x03)).toHaveLength(96 * 2);
  });

  it('decodes a real mainnet viewing key (the example of zcash_address 0.14, unified/fvk.rs)', () => {
    const real =
      'uview1cgrqnry478ckvpr0f580t6fsahp0a5mj2e9xl7hv2d2jd4ldzy449mwwk2l9yeuts85wjls6hjtghdsy5vhhvmjdw3jxl3cxhrg3vs296a3czazrycrr5cywjhwc5c3ztfyjdhmz0exvzzeyejamyp0cr9z8f9wj0953fzht0m4lenk94t70ruwgjxag2tvp63wn9ftzhtkh20gyre3w5s24f6wlgqxnjh40gd2lxe75sf3z8h5y2x0atpxcyf9t3em4h0evvsftluruqne6w4sm066sw0qe5y8qg423grple5fftxrqyy7xmqmatv7nzd7tcjadu8f7mqz4l83jsyxy4t8pkayytyk7nrp467ds85knekdkvnd7hqkfer8mnqd7pv';
    const items = ufvkItems(real);
    expect(items).not.toBeNull();
    expect(items!.size).toBeGreaterThan(0);
    expect(viewingKeysMatch(real, real.toUpperCase())).toBe('match');
  });

  it('refuses what is not one', () => {
    expect(ufvkItems('uview1stub')).toBeNull();
    expect(ufvkItems('')).toBeNull();
    // A unified address, not a viewing key.
    expect(ufvkItems(encodeUfvk([[0x03, itemBytes('a', 3)]], 'u'))).toBeNull();
    // A typecode twice is not a valid encoding.
    expect(ufvkItems(encodeUfvk([[0x02, itemBytes('a', 2)], [0x02, itemBytes('b', 2)]]))).toBeNull();
  });
});

describe('viewingKeysMatch', () => {
  it('the same key matches', () => {
    expect(viewingKeysMatch(syntheticUfvk('a'), syntheticUfvk('a'))).toBe('match');
  });

  it('a different Orchard item is another wallet', () => {
    const a = syntheticUfvk('a');
    const b = encodeUfvk([
      [0x00, itemBytes('a', 0)],
      [0x02, itemBytes('a', 2)],
      [0x03, itemBytes('b', 3)],
    ]);
    expect(viewingKeysMatch(a, b)).toBe('mismatch');
  });

  it('another seed is another wallet', () => {
    expect(viewingKeysMatch(syntheticUfvk('a'), syntheticUfvk('b'))).toBe('mismatch');
  });

  // viewingKeysMatch(secretKey, dbKey): the secret's key is the reference.
  it('an item the database account leaves out is tolerated', () => {
    expect(viewingKeysMatch(syntheticUfvk('a'), syntheticUfvk('a', [0x02, 0x03]))).toBe('match');
    expect(viewingKeysMatch(syntheticUfvk('a'), syntheticUfvk('a', [0x03]))).toBe('match');
  });

  // Reviewer finding on M1.2: a forged account with the secret's items plus one of its own
  // passed, and Receive then showed an address with the forger's receiver in that pool.
  it('an item the database account has and the secret\'s key lacks is another wallet', () => {
    const POOLS = [0x00, 0x02, 0x03];
    for (const added of POOLS) {
      const own = POOLS.filter((t) => t !== added);
      // The secret's items, and a foreign one in the pool the secret's key has no item for.
      const forged = encodeUfvk(
        POOLS.map((t) => [t, itemBytes(t === added ? 'attacker' : 'a', t)] as [number, Uint8Array]),
      );
      expect(viewingKeysMatch(syntheticUfvk('a', own), forged), `added 0x0${added}`).toBe('mismatch');
      // Even the secret's own missing item counts: the secret cannot vouch for it.
      expect(viewingKeysMatch(syntheticUfvk('a', own), syntheticUfvk('a')), `own 0x0${added}`).toBe('mismatch');
    }
    expect(viewingKeysMatch(syntheticUfvk('a', [0x03]), syntheticUfvk('a', [0x02, 0x03]))).toBe('mismatch');
  });

  it('every honest wallet matches its own database account: a seed\'s full key and each subset a viewing key can have', () => {
    const subsets = [[0x00, 0x02, 0x03], [0x02, 0x03], [0x00, 0x03], [0x00, 0x02], [0x03], [0x02], [0x00]];
    for (const subset of subsets) {
      const key = syntheticUfvk('a', subset);
      // The account as the engine encodes it: the same items, in another case here.
      expect(viewingKeysMatch(key, syntheticUfvk('a', subset)), String(subset)).toBe('match');
      expect(viewingKeysMatch(key, syntheticUfvk('a', subset).toUpperCase()), String(subset)).toBe('match');
      expect(viewingKeysMatch(` ${key}\n`, syntheticUfvk('a', subset)), String(subset)).toBe('match');
    }
  });

  it('the same key in another encoding matches: an item this code does not compare, on either side', () => {
    const base: [number, Uint8Array][] = [0x00, 0x02, 0x03].map((t) => [t, itemBytes('a', t)]);
    const withUnknown = encodeUfvk([...base, [0x7f, itemBytes('x', 0x7f)]]);
    expect(viewingKeysMatch(syntheticUfvk('a'), withUnknown)).toBe('match');
    expect(viewingKeysMatch(withUnknown, syntheticUfvk('a'))).toBe('match');
  });

  it('no item in common is a mismatch', () => {
    expect(viewingKeysMatch(syntheticUfvk('a', [0x00]), syntheticUfvk('a', [0x02, 0x03]))).toBe('mismatch');
  });

  it('a side that does not decode is unknown, unless both are the same text', () => {
    expect(viewingKeysMatch(syntheticUfvk('a'), 'garbage')).toBe('unknown');
    expect(viewingKeysMatch('uview1stub', syntheticUfvk('a'))).toBe('unknown');
    expect(viewingKeysMatch(syntheticUfvk('a'), encodeUfvk([[0x03, itemBytes('a', 3)]], 'uviewtest'))).toBe('unknown');
    expect(viewingKeysMatch('uview1stub', ' uview1stub ')).toBe('match');
  });

  it('reads the keys trimmed', () => {
    expect(viewingKeysMatch(`  ${syntheticUfvk('a')}\n`, syntheticUfvk('a', [0x03]))).toBe('match');
    expect(viewingKeysMatch(`  ${syntheticUfvk('a')}\n`, syntheticUfvk('b'))).toBe('mismatch');
  });
});

// isBoundSecret (in-session binding): two keys of the secret itself, so nothing may be left out.
describe('sameViewingKey', () => {
  it('the same key matches, in any case and trimmed', () => {
    expect(sameViewingKey(syntheticUfvk('a'), syntheticUfvk('a'))).toBe('match');
    expect(sameViewingKey(syntheticUfvk('a'), ` ${syntheticUfvk('a').toUpperCase()} `)).toBe('match');
    expect(sameViewingKey(syntheticUfvk('a', [0x03]), syntheticUfvk('a', [0x03]).toUpperCase())).toBe('match');
  });

  it('an item on one side only is another key, whichever side', () => {
    expect(sameViewingKey(syntheticUfvk('a'), syntheticUfvk('a', [0x02, 0x03]))).toBe('mismatch');
    expect(sameViewingKey(syntheticUfvk('a', [0x02, 0x03]), syntheticUfvk('a'))).toBe('mismatch');
    expect(sameViewingKey(syntheticUfvk('a', [0x03]), syntheticUfvk('a', [0x02]))).toBe('mismatch');
  });

  it('a differing item is another key', () => {
    expect(sameViewingKey(syntheticUfvk('a'), syntheticUfvk('b'))).toBe('mismatch');
  });

  it('a side that does not decode is unknown, unless both are the same text', () => {
    expect(sameViewingKey(syntheticUfvk('a'), 'garbage')).toBe('unknown');
    expect(sameViewingKey('uview1stub', ' uview1stub ')).toBe('match');
  });
});
