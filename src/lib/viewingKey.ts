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

export type KeyMatch = 'match' | 'mismatch' | 'unknown';

/**
 * The compared items of `reference` and `other`, side by side. `strict`: an item only one of
 * them has is a mismatch; otherwise only one `other` has and `reference` lacks is.
 */
function compareKeys(reference: string, other: string, strict: boolean): KeyMatch {
  if (reference.trim() === other.trim()) return 'match';
  const left = ufvkItems(reference);
  const right = ufvkItems(other);
  if (!left || !right) return 'unknown';
  let common = 0;
  for (const typecode of COMPARED) {
    const x = left.get(typecode);
    const y = right.get(typecode);
    if (x === undefined && y === undefined) continue;
    if (y === undefined) {
      if (strict) return 'mismatch';
      continue;
    }
    // An item the reference cannot vouch for, or another one than its own.
    if (x !== y) return 'mismatch';
    common++;
  }
  return common > 0 ? 'match' : 'mismatch';
}

/**
 * Whether a database account's viewing key (`dbKey`) is the account of the secret's viewing key
 * (`secretKey`). The secret's key is the reference, and the order of the arguments matters:
 * - 'match': the same text, or every compared item the database account has is the secret's own
 *   (an item the account lacks is tolerated: an engine may leave one out, and then only shows
 *   fewer addresses);
 * - 'mismatch': a compared item differs, they have none in common, or the account has a compared
 *   item the secret's key lacks. The last one is not tolerated: a view-only wallet whose key has
 *   no Sapling, Orchard or transparent item would otherwise open an account that adds a
 *   forger's item in that pool, and Receive would show an address with the forger's receiver
 *   (audit 2026-11-14, M1.2, review of the fix);
 * - 'unknown': one side does not decode. The caller logs it and does not refuse: a key this
 *   code cannot read is no evidence of a swap, and refusing it could lock an honest wallet out.
 */
export function viewingKeysMatch(secretKey: string, dbKey: string): KeyMatch {
  return compareKeys(secretKey, dbKey, false);
}

/**
 * Whether two viewing keys of a secret are the same key: as viewingKeysMatch, but an item only
 * one of them has is a mismatch too. For the secret a later password check opens against the
 * one unlock opened (the controller's isBoundSecret): both are the secret's own key, read the
 * same way, so nothing accounts for a missing item but another secret.
 */
export function sameViewingKey(a: string, b: string): KeyMatch {
  return compareKeys(a, b, true);
}
