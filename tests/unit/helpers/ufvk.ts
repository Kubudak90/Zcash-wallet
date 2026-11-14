// Synthetic unified full viewing keys for tests: ZIP 316 encoding (typecode/length items, the
// HRP as padding, F4Jumble, bech32m) over made-up key bytes. They decode like real ones in
// src/lib/viewingKey.ts; no engine would accept them as keys.

import { bech32m } from '@scure/base';
import { blake2b } from '@noble/hashes/blake2';
import { sha256 } from '@noble/hashes/sha256';

const encoder = new TextEncoder();

/** F4Jumble (ZIP 316), the inverse of src/lib/address.ts's f4Unjumble. */
export function f4Jumble(m: Uint8Array): Uint8Array {
  const tag = (name: string, i: number, j = 0) => {
    const p = new Uint8Array(16);
    p.set(encoder.encode(`UA_F4Jumble_${name}`));
    p.set([i, j & 0xff, j >> 8], 13);
    return p;
  };
  const left = Math.min(64, Math.floor(m.length / 2));
  const right = m.length - left;
  const h = (i: number, u: Uint8Array) => blake2b(u, { dkLen: left, personalization: tag('H', i) });
  const g = (i: number, u: Uint8Array) => {
    const out: number[] = [];
    for (let j = 0; out.length < right; j++) out.push(...blake2b(u, { dkLen: 64, personalization: tag('G', i, j) }));
    return Uint8Array.from(out.slice(0, right));
  };
  const xor = (a: Uint8Array, b: Uint8Array) => a.map((v, k) => v ^ b[k]!);
  const x = xor(m.subarray(left), g(0, m.subarray(0, left)));
  const y = xor(m.subarray(0, left), h(0, x));
  const d = xor(x, g(1, y));
  const c = xor(y, h(1, d));
  return new Uint8Array([...c, ...d]);
}

/** The item lengths of a UFVK (ZIP 316): P2PKH 65, Sapling 128, Orchard 96. */
const LENGTH: Record<number, number> = { 0x00: 65, 0x02: 128, 0x03: 96 };

/** Bytes for item `typecode` of the key `seed`; equal seeds give equal items. */
export function itemBytes(seed: string, typecode: number): Uint8Array {
  const length = LENGTH[typecode] ?? 32;
  const out: number[] = [];
  for (let n = 0; out.length < length; n++) out.push(...sha256(encoder.encode(`${seed}/${typecode}/${n}`)));
  return Uint8Array.from(out.slice(0, length));
}

/** A UFVK of the given items, each [typecode, bytes], in that order. */
export function encodeUfvk(items: [number, Uint8Array][], hrp = 'uview'): string {
  const body = items.flatMap(([typecode, bytes]) => [typecode, bytes.length, ...bytes]);
  const padding = [...encoder.encode(hrp), ...new Array<number>(16 - hrp.length).fill(0)];
  return bech32m.encode(hrp, bech32m.toWords(f4Jumble(Uint8Array.from([...body, ...padding]))), false);
}

/** The UFVK of the made-up key `seed`, with P2PKH, Sapling and Orchard items unless `typecodes` says otherwise. */
export function syntheticUfvk(seed: string, typecodes: number[] = [0x00, 0x02, 0x03]): string {
  return encodeUfvk(typecodes.map((t) => [t, itemBytes(seed, t)]));
}
