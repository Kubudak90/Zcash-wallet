import { describe, expect, it } from 'vitest';

import { fromBase64, toBase64 } from '../../src/lib/bytes';
import {
  MIN_NEW_PASSWORD_LENGTH,
  UnsupportedVaultError,
  VAULT_WRITE_VERSION,
  WrongPasswordError,
  createVault,
  decryptDb,
  encryptDb,
  passwordStrength,
  sealedBirthday,
  unlockVault,
  type EncryptedBlob,
  type VaultRecord,
} from '../../src/lib/vault';
import * as live from '../fixtures/live-8de9946/vault';

// Low iteration count keeps the tests fast; production uses KDF_ITERATIONS.
const FAST = 1_000;
const phrase =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';

describe('vault', () => {
  it('round-trips the secret with the right password', async () => {
    const { record } = await createVault('correct horse', { kind: 'seed', phrase }, FAST);
    const { secret } = await unlockVault(record, 'correct horse');
    expect(secret).toEqual({ kind: 'seed', phrase });
  });

  it('does not store the secret in plaintext', async () => {
    const { record } = await createVault('correct horse', { kind: 'seed', phrase }, FAST);
    expect(JSON.stringify(record)).not.toContain('abandon');
  });

  it('rejects a wrong password', async () => {
    const { record } = await createVault('correct horse', { kind: 'ufvk', ufvk: 'uview1xyz' }, FAST);
    await expect(unlockVault(record, 'wrong horse')).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it('rejects short passwords', async () => {
    await expect(createVault('short', { kind: 'seed', phrase }, FAST)).rejects.toThrow();
  });

  it('uses a fresh salt and IV each time', async () => {
    const a = await createVault('correct horse', { kind: 'seed', phrase }, FAST);
    const b = await createVault('correct horse', { kind: 'seed', phrase }, FAST);
    expect(a.record.kdf.salt).not.toBe(b.record.kdf.salt);
    expect(a.record.secret.iv).not.toBe(b.record.secret.iv);
  });

  it('encrypts the wallet database with the unlocked key', async () => {
    const { record, key } = await createVault('correct horse', { kind: 'seed', phrase }, FAST);
    const db = new Uint8Array([1, 2, 3, 250, 251, 252]);
    const blob = await encryptDb(key, db);

    const unlocked = await unlockVault(record, 'correct horse');
    expect(await decryptDb(unlocked.key, blob)).toEqual(db);
  });

  it('refuses to open a database blob in the secret slot', async () => {
    const { record, key } = await createVault('correct horse', { kind: 'seed', phrase }, FAST);
    const swapped = { ...record, secret: await encryptDb(key, new TextEncoder().encode('{}')) };
    await expect(unlockVault(swapped, 'correct horse')).rejects.toBeInstanceOf(WrongPasswordError);
  });
});

const enc = new TextEncoder();

/** The vault code before review round 7: one PBKDF2 deriveKey for the secret and the database. */
async function vaultV1(password: string, plaintext: string, db: Uint8Array) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const material = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: FAST },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const seal = async (bytes: Uint8Array, aad: string): Promise<EncryptedBlob> => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, bytes);
    return { iv: toBase64(iv), ct: toBase64(new Uint8Array(ct)) };
  };
  const record: VaultRecord = {
    v: 1,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: FAST, salt: toBase64(salt) },
    secret: await seal(enc.encode(plaintext), 'celari/secret/v1'),
  };
  return { record, dbBlob: await seal(db, 'celari/db/v1') };
}

/** Opens a sealed secret with `key` directly, without the password, under either secret label. */
async function openWith(key: CryptoKey, blob: EncryptedBlob): Promise<string[]> {
  const opened: string[] = [];
  for (const aad of ['celari/secret/v1', 'celari/secret/v2']) {
    try {
      const pt = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: fromBase64(blob.iv), additionalData: enc.encode(aad) },
        key,
        fromBase64(blob.ct),
      );
      opened.push(new TextDecoder().decode(pt));
    } catch {
      // Refused, as it should be for a version 2 vault.
    }
  }
  return opened;
}

// Review round 7, VAULT-1, and round 8, K-01: the database key the controller keeps while
// unlocked must not open the stored secret. Version 2 vaults seal it under a separate HKDF
// key; new vaults are written in version 2, and version 1 ones are still read and upgraded.
describe('vault versions', () => {
  const seed = { kind: 'seed', phrase } as const;
  const db = new Uint8Array([7, 7, 7, 0, 1, 2]);

  it('opens a version 1 vault and database written by the code before version 2', async () => {
    const { record, dbBlob } = await vaultV1('correct horse', JSON.stringify(seed), db);
    const { secret, key } = await unlockVault(record, 'correct horse', 1);
    expect(secret).toEqual(seed);
    expect(await decryptDb(key, dbBlob)).toEqual(db);
    await expect(unlockVault(record, 'wrong horse')).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it('writes version 2 by default: the key kept while unlocked cannot open a new wallet\'s secret', async () => {
    expect(VAULT_WRITE_VERSION).toBe(2);
    const { record, key } = await createVault('correct horse', seed, FAST);
    expect(record.v).toBe(2);
    expect(await openWith(key.key, record.secret)).toEqual([]);
  });

  it('upgrades a version 1 vault on a default unlock', async () => {
    const { record, dbBlob } = await vaultV1('correct horse', JSON.stringify(seed), db);
    const { key, upgraded } = await unlockVault(record, 'correct horse');
    expect(upgraded?.v).toBe(2);
    expect(upgraded?.kdf).toEqual(record.kdf);
    expect(await openWith(key.key, upgraded!.secret)).toEqual([]);
    expect(await decryptDb(key, dbBlob)).toEqual(db);
  });

  it('hands out a database key that cannot open the secret of a version 2 vault', async () => {
    const created = await createVault('correct horse', seed, FAST, 2);
    expect(created.record.v).toBe(2);
    expect(await openWith(created.key.key, created.record.secret)).toEqual([]);

    const unlocked = await unlockVault(created.record, 'correct horse');
    expect(unlocked.secret).toEqual(seed);
    expect(unlocked.upgraded).toBeNull();
    expect(await openWith(unlocked.key.key, created.record.secret)).toEqual([]);
    // The two keys open the same database blobs.
    expect(await decryptDb(unlocked.key, await encryptDb(created.key, db))).toEqual(db);
    await expect(unlockVault(created.record, 'wrong horse')).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it('a version 1 vault (the gap) opens with its database key', async () => {
    const { record, key } = await createVault('correct horse', seed, FAST, 1);
    expect(await openWith(key.key, record.secret)).toEqual([JSON.stringify(seed)]);
  });

  it('upgrades a version 1 vault on unlock when told to write version 2, keeping the database key', async () => {
    const { record, dbBlob } = await vaultV1('correct horse', JSON.stringify(seed), db);
    const { key, upgraded } = await unlockVault(record, 'correct horse', 2);
    expect(upgraded).not.toBeNull();
    expect(upgraded!.v).toBe(2);
    expect(upgraded!.kdf).toEqual(record.kdf);
    // The database stays as it is: same key.
    expect(await decryptDb(key, dbBlob)).toEqual(db);
    // The upgraded secret opens with the password, not with the key that stays in memory.
    expect(await openWith(key.key, upgraded!.secret)).toEqual([]);
    const again = await unlockVault(upgraded!, 'correct horse', 2);
    expect(again.secret).toEqual(seed);
    expect(again.upgraded).toBeNull();
    expect(await decryptDb(again.key, dbBlob)).toEqual(db);
    // And a build that writes version 1 still opens it (the round 7 release).
    expect((await unlockVault(upgraded!, 'correct horse', 1)).secret).toEqual(seed);
  });

  it('refuses a vault version it does not know without calling it a wrong password', async () => {
    const { record } = await createVault('correct horse', seed, FAST);
    const newer = { ...record, v: 4 } as unknown as VaultRecord;
    await expect(unlockVault(newer, 'correct horse')).rejects.toBeInstanceOf(UnsupportedVaultError);
  });
});

// Audit 2026-11-14, PW: new vaults need at least 12 characters; every existing password keeps
// unlocking, whatever its length (unlockVault never checks it).
describe('password length', () => {
  const seed = { kind: 'seed', phrase } as const;

  it('refuses a new vault with a password under 12 characters', async () => {
    expect(MIN_NEW_PASSWORD_LENGTH).toBe(12);
    await expect(createVault('elevenchars', seed, FAST)).rejects.toThrow(/too short/);
    expect((await createVault('twelve chars', seed, FAST)).record.v).toBe(2);
  });

  it('still unlocks a vault an older Celari made with an 8-character password', async () => {
    const db = new Uint8Array([1, 2, 3]);
    const { record, dbBlob } = await vaultV1('abcdefgh', JSON.stringify(seed), db);
    const { secret, key } = await unlockVault(record, 'abcdefgh');
    expect(secret).toEqual(seed);
    expect(await decryptDb(key, dbBlob)).toEqual(db);
  });
});

describe('passwordStrength', () => {
  it('grades passwords', () => {
    expect(passwordStrength('abc')).toBe('weak');
    expect(passwordStrength('abcdefgh')).toBe('weak');
    expect(passwordStrength('abcdefgh12')).toBe('fair');
    expect(passwordStrength('Kırmızı-Elma-2026')).toBe('strong');
  });
});

// Audit 2026-11-14, L4.4: the wallet's birthday is plaintext metadata that a rebuild trusted;
// new vaults seal it with the secret, inside the same version 2 blob.
describe('the birthday sealed with the secret', () => {
  const seed = { kind: 'seed', phrase } as const;

  it('comes back from a vault created with one', async () => {
    const { record } = await createVault('correct horse', { ...seed, birthday: 3_500_000 }, FAST);
    const { secret } = await unlockVault(record, 'correct horse');
    expect(secret).toEqual({ ...seed, birthday: 3_500_000 });
    expect(sealedBirthday(secret)).toBe(3_500_000);
  });

  it('is absent from a vault created without one', async () => {
    const { record } = await createVault('correct horse', seed, FAST);
    const { secret } = await unlockVault(record, 'correct horse');
    expect(secret.birthday).toBeUndefined();
    expect(sealedBirthday(secret)).toBeNull();
  });

  it('is ignored when it is not a block height', () => {
    for (const birthday of [-1, 1.5, Number.NaN, '3500000', null, 2 ** 40]) {
      expect(sealedBirthday({ ...seed, birthday } as never), String(birthday)).toBeNull();
    }
  });

  it('survives the version 1 to 2 upgrade', async () => {
    const { record } = await createVault('correct horse', { ...seed, birthday: 3_500_000 }, FAST, 1);
    const { upgraded } = await unlockVault(record, 'correct horse');
    const { secret } = await unlockVault(upgraded!, 'correct horse');
    expect(sealedBirthday(secret)).toBe(3_500_000);
  });

  it('does not stop the live build (8de9946) from opening the vault and its database', async () => {
    const db = new Uint8Array([9, 8, 7]);
    const { record, key } = await createVault('correct horse', { ...seed, birthday: 3_500_000 }, FAST);
    const opened = await live.unlockVault(record as live.VaultRecord, 'correct horse');
    expect(opened.upgraded).toBeNull();
    // It reads kind and phrase only (the extra field rides along in the parsed object).
    expect(opened.secret.kind).toBe('seed');
    expect(opened.secret.kind === 'seed' && opened.secret.phrase).toBe(phrase);
    expect(await live.decryptDb(opened.key, await encryptDb(key, db))).toEqual(db);
  });
});

/** Seals `plaintext` under `key` with the associated data `aad`, as a forger holding the key would. */
async function sealWith(key: CryptoKey, plaintext: string, aad: string): Promise<EncryptedBlob> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(plaintext));
  return { iv: toBase64(iv), ct: toBase64(new Uint8Array(ct)) };
}

// Audit 2026-11-14, M1.1: version 3 derives the database key with HKDF ('celari/db/v3') too, so
// the key a session keeps can seal neither a secret nor a version 1 database. This release reads
// version 3 and keeps writing version 2 (the live build, 8de9946, cannot open version 3).
describe('vault version 3 (read only in this release)', () => {
  const seed = { kind: 'seed', phrase } as const;
  const attacker = JSON.stringify({ kind: 'seed', phrase: 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong' });
  const db = new Uint8Array([3, 3, 3, 0, 1, 2]);

  it('reads a version 3 vault and its database', async () => {
    const created = await createVault('correct horse', seed, FAST, 3);
    expect(created.record.v).toBe(3);
    expect(created.key.v).toBe(3);
    const unlocked = await unlockVault(created.record, 'correct horse');
    expect(unlocked.secret).toEqual(seed);
    expect(unlocked.upgraded).toBeNull();
    expect(unlocked.dbUpgrade).toBeNull();
    expect(unlocked.key.v).toBe(3);
    expect(await decryptDb(unlocked.key, await encryptDb(created.key, db))).toEqual(db);
    await expect(unlockVault(created.record, 'wrong horse')).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it('the key kept while a version 3 vault is open cannot seal a version 1 or 2 vault', async () => {
    const created = await createVault('correct horse', seed, FAST, 3);
    for (const [v, aad] of [
      [1, 'celari/secret/v1'],
      [2, 'celari/secret/v2'],
      [3, 'celari/secret/v3'],
    ] as const) {
      const forged: VaultRecord = { v, kdf: created.record.kdf, secret: await sealWith(created.key.key, attacker, aad) };
      await expect(unlockVault(forged, 'correct horse'), `v${v}`).rejects.toBeInstanceOf(WrongPasswordError);
    }
    // Nor can it open the secret.
    expect(await openWith(created.key.key, created.record.secret)).toEqual([]);
  });

  it('open until version 3 is written: the key of a version 2 session can still seal a version 1 vault', async () => {
    // What stays open in this release (the spec's M1.4): it flips to WrongPasswordError once
    // VAULT_WRITE_VERSION is 3 and the vault has been sealed again in version 3.
    expect(VAULT_WRITE_VERSION).toBe(2);
    const created = await createVault('correct horse', seed, FAST);
    const forged: VaultRecord = { v: 1, kdf: created.record.kdf, secret: await sealWith(created.key.key, attacker, 'celari/secret/v1') };
    expect((await unlockVault(forged, 'correct horse')).secret).toEqual(JSON.parse(attacker));
  });

  it('version 1 and version 3 database blobs do not open under each other\'s key', async () => {
    const v2 = await createVault('correct horse', seed, FAST, 2);
    const v3 = await createVault('correct horse', seed, FAST, 3);
    expect(v2.key.v).toBe(1);
    await expect(decryptDb(v3.key, await encryptDb(v2.key, db))).rejects.toThrow();
    await expect(decryptDb(v2.key, await encryptDb(v3.key, db))).rejects.toThrow();
    // The same password and salt: the database label alone keeps them apart.
    const opened = await unlockVault(v2.record, 'correct horse', 3);
    const relabelled = { key: opened.dbUpgrade!.to.key, v: 1 } as const;
    await expect(decryptDb(relabelled, await encryptDb(opened.dbUpgrade!.to, db))).rejects.toThrow();
  });

  it('unlocking under write version 3 hands out the database upgrade; the default unlock does not', async () => {
    const { record, dbBlob } = await vaultV1('correct horse', JSON.stringify(seed), db);
    const v2 = await createVault('correct horse', seed, FAST, 2);
    for (const r of [record, v2.record]) {
      const opened = await unlockVault(r, 'correct horse', 3);
      expect(opened.key.v).toBe(1);
      expect(opened.dbUpgrade?.from.v).toBe(1);
      expect(opened.dbUpgrade?.to.v).toBe(3);
      expect(opened.upgraded?.v).toBe(3);
      expect(opened.upgraded?.kdf).toEqual(r.kdf);
      // The upgraded vault opens as version 3, with the database key `to`.
      const again = await unlockVault(opened.upgraded!, 'correct horse', 3);
      expect(again.secret).toEqual(seed);
      expect(again.key.v).toBe(3);
      expect(await decryptDb(again.key, await encryptDb(opened.dbUpgrade!.to, db))).toEqual(db);
      // The database key of the version 3 session cannot open the upgraded secret.
      expect(await openWith(again.key.key, opened.upgraded!.secret)).toEqual([]);
      expect((await unlockVault(r, 'correct horse')).dbUpgrade).toBeNull();
    }
    expect(await decryptDb((await unlockVault(record, 'correct horse', 3)).dbUpgrade!.from, dbBlob)).toEqual(db);
  });

  it('a vault this release writes still opens in the live build (8de9946)', async () => {
    const created = await createVault('correct horse', seed, FAST);
    expect(created.record.v).toBe(2);
    const opened = await live.unlockVault(created.record as live.VaultRecord, 'correct horse');
    expect(opened.secret).toEqual(seed);
    expect(await live.decryptDb(opened.key, await encryptDb(created.key, db))).toEqual(db);
    // And what the live build writes opens here.
    const fromLive = await live.createVault('correct horse', seed, FAST);
    const here = await unlockVault(fromLive.record as VaultRecord, 'correct horse');
    expect(here.secret).toEqual(seed);
    expect(await decryptDb(here.key, await live.encryptDb(fromLive.key, db))).toEqual(db);
  });
});
