// Comparing two unified full viewing keys (ZIP 316) by their key items, without the engine.
//
// Unlocking opens the vault and the wallet database separately, and both are stored where any
// script of the origin can write them. A database another wallet wrote, sealed under the
// session's database key and put in place of the honest one, opened without complaint, and
// Celari then showed and saved the attacker's account under the victim's password (audit
// 2026-11-14, M1). The controller compares the database's accounts with the viewing key of the
// secret the vault opened, here.

import { unifiedItems } from './address';

/** The mainnet viewing key prefix. */
const UFVK_HRP = 'uview';

/** The items compared: transparent P2PKH, Sapling and Orchard keys (ZIP 316 typecodes). */
const COMPARED = [0x00, 0x02, 0x03] as const;

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * The items of a mainnet unified full viewing key (read trimmed), by typecode, as hex; null when
 * it does not decode, is not a mainnet viewing key, or names a typecode twice.
 */
export function ufvkItems(encoded: string): Map<number, string> | null {
  const decoded = unifiedItems(encoded.trim());
  if (!decoded || decoded.prefix !== UFVK_HRP) return null;
  const items = new Map<number, string>();
  for (const [typecode, bytes] of decoded.items) {
    if (items.has(typecode)) return null;
    items.set(typecode, hex(bytes));
  }
  return items;
}

/**
 * Whether two viewing keys belong to the same account:
 * - 'match': the same text, or every compared item both have is equal (an item on one side
 *   only is tolerated: an engine may leave one out);
 * - 'mismatch': a compared item both have differs, or they have none in common;
 * - 'unknown': one side does not decode. The caller logs it and does not refuse: a key this
 *   code cannot read is no evidence of a swap, and refusing it could lock an honest wallet out.
 */
export function viewingKeysMatch(a: string, b: string): 'match' | 'mismatch' | 'unknown' {
  if (a.trim() === b.trim()) return 'match';
  const left = ufvkItems(a);
  const right = ufvkItems(b);
  if (!left || !right) return 'unknown';
  let common = 0;
  for (const typecode of COMPARED) {
    const x = left.get(typecode);
    const y = right.get(typecode);
    if (x === undefined || y === undefined) continue;
    if (x !== y) return 'mismatch';
    common++;
  }
  return common > 0 ? 'match' : 'mismatch';
}
