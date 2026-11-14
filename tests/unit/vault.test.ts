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
    expect(await openWith(key, record.secret)).toEqual([]);
  });

  it('upgrades a version 1 vault on a default unlock', async () => {
    const { record, dbBlob } = await vaultV1('correct horse', JSON.stringify(seed), db);
    const { key, upgraded } = await unlockVault(record, 'correct horse');
    expect(upgraded?.v).toBe(2);
    expect(upgraded?.kdf).toEqual(record.kdf);
    expect(await openWith(key, upgraded!.secret)).toEqual([]);
    expect(await decryptDb(key, dbBlob)).toEqual(db);
  });

  it('hands out a database key that cannot open the secret of a version 2 vault', async () => {
    const created = await createVault('correct horse', seed, FAST, 2);
    expect(created.record.v).toBe(2);
    expect(await openWith(created.key, created.record.secret)).toEqual([]);

    const unlocked = await unlockVault(created.record, 'correct horse');
    expect(unlocked.secret).toEqual(seed);
    expect(unlocked.upgraded).toBeNull();
    expect(await openWith(unlocked.key, created.record.secret)).toEqual([]);
    // The two keys open the same database blobs.
    expect(await decryptDb(unlocked.key, await encryptDb(created.key, db))).toEqual(db);
    await expect(unlockVault(created.record, 'wrong horse')).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it('a version 1 vault (the gap) opens with its database key', async () => {
    const { record, key } = await createVault('correct horse', seed, FAST, 1);
    expect(await openWith(key, record.secret)).toEqual([JSON.stringify(seed)]);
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
    expect(await openWith(key, upgraded!.secret)).toEqual([]);
    const again = await unlockVault(upgraded!, 'correct horse', 2);
    expect(again.secret).toEqual(seed);
    expect(again.upgraded).toBeNull();
    expect(await decryptDb(again.key, dbBlob)).toEqual(db);
    // And a build that writes version 1 still opens it (the round 7 release).
    expect((await unlockVault(upgraded!, 'correct horse', 1)).secret).toEqual(seed);
  });

  it('refuses a vault version it does not know without calling it a wrong password', async () => {
    const { record } = await createVault('correct horse', seed, FAST);
    const newer = { ...record, v: 3 } as unknown as VaultRecord;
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
