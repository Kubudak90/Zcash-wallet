// Password vault for the wallet secret (seed phrase or viewing key) and the
// wallet database. Everything stored in the browser goes through here:
// PBKDF2-SHA256 derives 256 bits from the password, and each blob carries its own
// random IV plus a purpose label as associated data so that ciphertexts cannot be
// swapped between slots.
//
// Keys (review round 7, VAULT-1). The database key, which the controller keeps while
// the wallet is unlocked, is the PBKDF2 output imported as a non-extractable AES-GCM
// key. A version 1 vault seals the secret under that same key, so whoever holds the
// key in an unlocked tab (DevTools, an injected script) can open the secret without the
// password. A version 2 vault seals it under a second key derived from the same bits
// with HKDF ('celari/secret/v2'), which the database key cannot stand in for and which
// is dropped as soon as the secret is open; the database key, and so every stored
// database blob, stays as it is. New vaults are written in version 2 (VAULT_WRITE_VERSION),
// and a version 1 vault is sealed again in version 2 on its next unlock (review round 8,
// K-01). Version 1 is still read. Round 7 kept writing version 1 for a rollback to a build
// that read only version 1; app.celariwallet.com has never served such a build (its first
// deployment, f92daa1, reads both), and each origin has its own storage.
//
// Version 3 (audit 2026-11-14, M1.1), read but not written yet. The database key of versions 1
// and 2 is the raw PBKDF2 output, which also seals a version 1 secret: code in an unlocked tab
// can use it to seal a version 1 vault holding its own phrase, and a database to match, and the
// victim's password then opens both (M1). Version 3 never imports the raw bits: the database key
// is HKDF-SHA256 of them ('celari/db/v3', blobs labelled 'celari/db/v3'), the secret is sealed
// under the version 2 secret key with the label 'celari/secret/v3', and neither key opens or
// seals what the other does. The live build (8de9946) cannot open a version 3 vault, nor a
// database sealed under the version 3 key, so this release keeps writing version 2
// (VAULT_WRITE_VERSION) and only reads version 3; with write version 3, unlockVault hands out
// the database re-seal (dbUpgrade) that the controller stores with the vault in one
// transaction. The release after it, once this one is the rollback target, sets
// VAULT_WRITE_VERSION to 3 (M1.4).

import { fromBase64, toBase64 } from './bytes';

export const KDF_ITERATIONS = 600_000; // OWASP 2023 recommendation for PBKDF2-SHA256
/** The length under which passwordStrength() calls a password weak (and new vaults needed before 2026-11). */
export const MIN_PASSWORD_LENGTH = 8;
/**
 * The least length of a new vault's password (audit 2026-11-14, PW). Only createVault checks it:
 * unlockVault never looks at the length, so every existing password keeps unlocking.
 */
export const MIN_NEW_PASSWORD_LENGTH = 12;

const AAD_SECRET_V1 = 'celari/secret/v1';
const AAD_SECRET_V2 = 'celari/secret/v2';
const AAD_SECRET_V3 = 'celari/secret/v3';
const AAD_DB_V1 = 'celari/db/v1';
const AAD_DB_V3 = 'celari/db/v3';
/** HKDF info of the secret key of versions 2 and 3. */
const SECRET_KEY_INFO = 'celari/secret/v2';
/** HKDF info of the version 3 database key. */
const DB_KEY_INFO_V3 = 'celari/db/v3';

export type VaultVersion = 1 | 2 | 3;

/**
 * The key that seals the wallet database blobs, with the scheme it belongs to: v 1, the raw
 * PBKDF2 key of vaults 1 and 2 (label 'celari/db/v1'); v 3, the HKDF key of vault 3 (label
 * 'celari/db/v3').
 */
export interface DbKey {
  readonly key: CryptoKey;
  readonly v: 1 | 3;
}

/** The database blobs sealed again from `from` to `to`, with the vault (see unlockVault). */
export interface DbUpgrade {
  from: DbKey;
  to: DbKey;
}

/**
 * The version new vaults are written in and older ones are upgraded to on unlock (see above).
 * Stays 2 until the release after the one that first reads version 3 (audit 2026-11-14, M1.4).
 */
export const VAULT_WRITE_VERSION: VaultVersion = 2;

/**
 * What a vault seals. `birthday`: the wallet's birthday height, sealed with the secret by vaults
 * created from 2026-11 on (audit 2026-11-14, L4.4), because the plaintext meta.birthday can be
 * raised by anyone who can write the origin's storage, and a rebuild from a raised birthday
 * never finds the payments below it. Older vaults have none (read it with sealedBirthday). The
 * live build (8de9946) parses the sealed JSON and reads only kind and phrase or ufvk, so the
 * extra field does not change what it opens (tests/unit/vault.test.ts).
 *
 * Residual (audit 2026-11-14, L4.4, accepted): a vault created before this build has no sealed
 * birthday and never gets one. An unlock that upgrades such a vault seals the same secret again,
 * as it is; adding the birthday then would only seal whatever meta.birthday holds at that moment,
 * the value this is meant not to trust, and would rewrite version 2 vaults that an unlock
 * otherwise leaves untouched. So for those wallets a rebuild still starts from meta.birthday
 * (the controller's openDatabase says what the user sees of it).
 */
export type Secret =
  | { kind: 'seed'; phrase: string; birthday?: number }
  | { kind: 'ufvk'; ufvk: string; birthday?: number };

/**
 * The birthday sealed in `secret`, or null when there is none or it is not a block height. Null
 * for every vault created before 2026-11: callers fall back to the plaintext meta.birthday (see
 * the residual above).
 */
export function sealedBirthday(secret: Secret): number | null {
  const b: unknown = secret.birthday;
  return typeof b === 'number' && Number.isSafeInteger(b) && b >= 0 && b <= 0xffff_ffff ? b : null;
}

export interface EncryptedBlob {
  iv: string;
  ct: string;
}

export interface VaultRecord {
  v: VaultVersion;
  kdf: { name: 'PBKDF2'; hash: 'SHA-256'; iterations: number; salt: string };
  secret: EncryptedBlob;
}

export class WrongPasswordError extends Error {
  constructor() {
    super('wrong password');
    this.name = 'WrongPasswordError';
  }
}

/** A vault record of a version this Celari does not know (a newer one wrote it). Not a wrong password. */
export class UnsupportedVaultError extends Error {
  constructor(version: unknown) {
    super(`unsupported vault version ${String(version)}`);
    this.name = 'UnsupportedVaultError';
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface VaultKeys {
  /**
   * The PBKDF2 output itself, non-extractable: the database key of vaults 1 and 2, and the key
   * of a version 1 secret. Never made for a version 3 vault.
   */
  raw: CryptoKey | null;
  /** Opens a version 2 or 3 secret: HKDF-SHA256 of the same bits, non-extractable. */
  secret: CryptoKey;
  /** The version 3 database key (HKDF 'celari/db/v3'): for a version 3 vault, or one to be upgraded to it. */
  dbV3: CryptoKey | null;
}

/**
 * The PBKDF2 bits as the keys the vault of `version` needs, and those of `writeVersion` when it
 * is to be sealed again in that one. `raw` is the key PBKDF2 deriveKey made before version 2
 * (deriveKey is deriveBits of the key length, imported raw), so every database blob of
 * versions 1 and 2 opens with it. The bits are zeroed once imported.
 */
async function deriveKeys(
  password: string,
  salt: Uint8Array,
  iterations: number,
  version: VaultVersion,
  writeVersion: VaultVersion,
): Promise<VaultKeys> {
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, 256),
  );
  try {
    const base = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    const hkdf = (info: string) =>
      crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode(info) },
        base,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
    const secret = await hkdf(SECRET_KEY_INFO);
    const dbV3 = version === 3 || writeVersion === 3 ? await hkdf(DB_KEY_INFO_V3) : null;
    // A version 3 vault never has the raw bits as a key: nothing it holds opens with them.
    const raw =
      version === 3 ? null : await crypto.subtle.importKey('raw', bits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    return { raw, secret, dbV3 };
  } finally {
    bits.fill(0);
  }
}

/** The key and label a secret of `version` is sealed with. */
function secretSlot(keys: VaultKeys, version: VaultVersion): { key: CryptoKey; aad: string } {
  if (version === 1) {
    if (!keys.raw) throw new Error('no version 1 key');
    return { key: keys.raw, aad: AAD_SECRET_V1 };
  }
  return { key: keys.secret, aad: version === 2 ? AAD_SECRET_V2 : AAD_SECRET_V3 };
}

/** The database key of a vault of `version`. */
function dbKeyOf(keys: VaultKeys, version: VaultVersion): DbKey {
  if (version === 3) return { key: keys.dbV3!, v: 3 };
  if (!keys.raw) throw new Error('no version 1 key');
  return { key: keys.raw, v: 1 };
}

/** Seals the secret as a vault of `version`. */
function sealSecret(keys: VaultKeys, plaintext: Uint8Array, version: VaultVersion): Promise<EncryptedBlob> {
  const { key, aad } = secretSlot(keys, version);
  return seal(key, plaintext, aad);
}

async function seal(key: CryptoKey, plaintext: Uint8Array, aad: string): Promise<EncryptedBlob> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
    key,
    plaintext,
  );
  return { iv: toBase64(iv), ct: toBase64(new Uint8Array(ct)) };
}

async function open(key: CryptoKey, blob: EncryptedBlob, aad: string): Promise<Uint8Array> {
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(blob.iv), additionalData: encoder.encode(aad) },
    key,
    fromBase64(blob.ct),
  );
  return new Uint8Array(pt);
}

export async function createVault(
  password: string,
  secret: Secret,
  iterations = KDF_ITERATIONS,
  version: VaultVersion = VAULT_WRITE_VERSION,
): Promise<{ record: VaultRecord; key: DbKey }> {
  if (password.length < MIN_NEW_PASSWORD_LENGTH) throw new Error('password too short');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keys = await deriveKeys(password, salt, iterations, version, version);
  const sealed = await sealSecret(keys, encoder.encode(JSON.stringify(secret)), version);
  return {
    record: {
      v: version,
      kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: toBase64(salt) },
      secret: sealed,
    },
    // Only the database key leaves: for a version 2 or 3 vault it cannot open the secret.
    key: dbKeyOf(keys, version),
  };
}

/**
 * Derives the keys from the password and decrypts the secret. Throws WrongPasswordError on
 * mismatch, UnsupportedVaultError for a version this Celari does not know. `key` is the
 * database key that opens the stored database blobs now. `upgraded`: the same vault with the
 * secret sealed again in `writeVersion` (same salt and password), for the caller to store; null
 * when it is in that version already. `dbUpgrade`: when that upgrade is to version 3, the
 * database blobs must be sealed again from `from` to `to` and stored with it in one
 * transaction (a version 3 vault opens its database with `to` only); null otherwise.
 */
export async function unlockVault(
  record: VaultRecord,
  password: string,
  writeVersion: VaultVersion = VAULT_WRITE_VERSION,
): Promise<{ secret: Secret; key: DbKey; upgraded: VaultRecord | null; dbUpgrade: DbUpgrade | null }> {
  const version: unknown = record.v;
  if (version !== 1 && version !== 2 && version !== 3) throw new UnsupportedVaultError(version);
  const keys = await deriveKeys(password, fromBase64(record.kdf.salt), record.kdf.iterations, version, writeVersion);
  let plaintext: Uint8Array;
  try {
    const { key, aad } = secretSlot(keys, version);
    plaintext = await open(key, record.secret, aad);
  } catch {
    throw new WrongPasswordError();
  }
  const key = dbKeyOf(keys, version);
  const upgraded =
    version < writeVersion ? { ...record, v: writeVersion, secret: await sealSecret(keys, plaintext, writeVersion) } : null;
  const dbUpgrade = version < 3 && writeVersion === 3 ? { from: key, to: dbKeyOf(keys, 3) } : null;
  const secret = JSON.parse(decoder.decode(plaintext)) as Secret;
  plaintext.fill(0);
  return { secret, key, upgraded, dbUpgrade };
}

const dbLabel = (key: DbKey) => (key.v === 3 ? AAD_DB_V3 : AAD_DB_V1);

export function encryptDb(key: DbKey, bytes: Uint8Array): Promise<EncryptedBlob> {
  return seal(key.key, bytes, dbLabel(key));
}

export function decryptDb(key: DbKey, blob: EncryptedBlob): Promise<Uint8Array> {
  return open(key.key, blob, dbLabel(key));
}

export type PasswordStrength = 'weak' | 'fair' | 'strong';

export function passwordStrength(password: string): PasswordStrength {
  if (password.length < MIN_PASSWORD_LENGTH) return 'weak';
  const classes = [/[a-zçğıöşü]/, /[A-ZÇĞİÖŞÜ]/, /\d/, /[^A-Za-z0-9çğıöşüÇĞİÖŞÜ]/].filter((re) =>
    re.test(password),
  ).length;
  if (password.length >= 14 && classes >= 3) return 'strong';
  if (password.length >= 10 && classes >= 2) return 'fair';
  return 'weak';
}
