import { expect, test, type Page } from '@playwright/test';

import type { FakeKnobs } from '../../src/engine/fake';
import { PASSWORD, TIP, createWallet, en, fakeEngine, nav, putStoredEntry, setKnobs, storedEntry } from './helpers';

// The opt-in repair rescan (audit 2026-11-14, REPAIR): a wallet whose data needs one gets an
// offer and nothing else; the repair runs only from its confirmation; the database from before
// is kept until the rescan has reached the tip; and a wallet with no problem never sees any of it.

const status = (page: Page) => page.getByTestId('sync-status');
const lockScreen = (page: Page) => page.getByRole('heading', { name: 'Your wallet is locked' });
const knobs = (page: Page) => page.evaluate(() => (window as unknown as { __fakeEngine?: FakeKnobs }).__fakeEngine ?? {});
const upToDate = `Up to date · block ${en(TIP)}`;

async function unlock(page: Page) {
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Unlock' }).click();
}

/** Locks (a reload once no pass runs) and waits for the lock screen. */
async function lock(page: Page) {
  await page.getByRole('button', { name: 'Lock' }).click();
  await expect(lockScreen(page)).toBeVisible();
}

/** Every trace of the repair in the page: the offer, its confirmation, the rescan notices, the consent. */
async function expectNoRepairUi(page: Page) {
  for (const id of ['repair-offer', 'repair-confirm', 'repair-rescan', 'repair-rescan-locked', 'repair-consent', 'data-problem']) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: /Repair/ })).toHaveCount(0);
}

test('a wallet with no problem never sees any repair UI, and nothing is stored for one', async ({ page }) => {
  await createWallet(page);
  for (const tab of ['Balance', 'Send', 'Receive', 'History', 'Settings']) {
    await nav(page, tab);
    await expectNoRepairUi(page);
  }
  await lock(page);
  await expectNoRepairUi(page);
  await unlock(page);
  await expect(status(page)).toHaveText(upToDate, { timeout: 20_000 });
  await expectNoRepairUi(page);
  expect((await knobs(page)).repairs).toBeUndefined();
  expect(await storedEntry(page, 'db-repair-backup')).toBeUndefined();
});

test('a tree conflict is offered a repair: notice, confirmation, rescan, then the notice is gone', async ({ page }) => {
  test.slow();
  await createWallet(page);
  const vault = (await storedEntry(page, 'vault')) as { kdf: { salt: string } };
  const meta = (await storedEntry(page, 'meta')) as { birthday: number };
  // From the next load on, every pass fails as the engine's does on a poisoned tree.
  await fakeEngine(page, { walletData: 'TreeConflict' });
  await lock(page);
  await unlock(page);

  const offer = page.getByTestId('repair-offer');
  await expect(offer).toBeVisible();
  await expect(offer).toHaveAttribute('data-reason', 'conflict');
  await expect(offer).toContainText('Celari cannot sync this wallet');
  await expect(status(page)).toHaveAttribute('data-sync', 'error');
  // The balance from before is still shown: only the sync fails.
  await expect(page.getByTestId('balance-total')).toContainText('1.75');
  const stored = await storedEntry(page, 'db');

  // Only an offer: another failed pass later (the retry is 10 s) nothing was repaired or stored.
  await page.waitForTimeout(11_000);
  await expect(offer).toBeVisible();
  expect((await knobs(page)).repairs).toBeUndefined();
  expect(await storedEntry(page, 'db-repair-backup')).toBeUndefined();
  expect(await storedEntry(page, 'db')).toEqual(stored);

  // The confirmation says what is kept, what is dropped and from where it rescans.
  const open = page.getByRole('button', { name: 'Repair this wallet…' });
  await open.click();
  const confirm = page.getByTestId('repair-confirm');
  await expect(confirm.getByRole('heading', { name: 'Repair this wallet?' })).toBeFocused();
  await expect(confirm).toContainText(`from block ${en(meta.birthday)}. Nothing changes until you confirm.`);
  await expect(confirm).toContainText('Kept: your accounts and addresses, the payments you sent with their memos');
  await expect(confirm).toContainText('Dropped, and rebuilt by the rescan: the payments you received and your balances');
  await expect(confirm).toContainText('Your balance reads zero at first');
  await expect(confirm).toContainText('Transparent funds come back with the first sync.');
  await expect(confirm).toContainText('Sending and shielding wait until the rescan is done.');
  // Cancel changes nothing and gives focus back to the button.
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(open).toBeFocused();
  expect((await knobs(page)).repairs).toBeUndefined();
  expect(await storedEntry(page, 'db')).toEqual(stored);

  // Confirmed, with the rescan's pass held so the state in between can be looked at.
  await setKnobs(page, { holdPass: true });
  await open.click();
  await confirm.getByRole('button', { name: 'Repair and rescan' }).click();
  const rescan = page.getByTestId('repair-rescan');
  await expect(rescan).toBeVisible();
  await expect(rescan).toBeFocused();
  await expect(rescan).toContainText(`scanned again from block ${en(meta.birthday)}`);
  await expect(offer).toHaveCount(0);
  await expect(confirm).toHaveCount(0);
  expect((await knobs(page)).repairs).toBe(1);
  // The repaired database, and the one from before under the new key, with the vault's salt.
  expect(await storedEntry(page, 'db')).not.toEqual(stored);
  const copy = (await storedEntry(page, 'db-repair-backup')) as Record<string, string>;
  expect(Object.keys(copy).sort()).toEqual(['ct', 'iv', 'salt']);
  expect(copy.salt).toBe(vault.kdf.salt);
  // No balance until the rescan finds it again.
  await expect(page.getByTestId('balance-total')).toHaveText('Your balance appears as the sync goes on');

  await setKnobs(page, { holdPass: false });
  await expect(status(page)).toHaveText(upToDate, { timeout: 20_000 });
  await expect(rescan).toHaveCount(0);
  await expect.poll(() => storedEntry(page, 'db-repair-backup')).toBeUndefined();
  await expect(page.getByTestId('balance-total')).toContainText('1.75');
  await nav(page, 'History');
  await expect(page.getByText('Hoş geldin!')).toBeVisible();
  expect((await knobs(page)).repairs).toBe(1);

  // Repaired for good: the next unlock syncs, with no offer.
  await lock(page);
  await unlock(page);
  await expect(status(page)).toHaveText(upToDate, { timeout: 20_000 });
  await expectNoRepairUi(page);
});

test('amounts no chain holds: the balance notice offers the repair, in Turkish, and a reload mid-rescan goes on', async ({ page }) => {
  await createWallet(page);
  await fakeEngine(page, { walletData: 'ValueOutOfRange' });
  await lock(page);
  await page.getByRole('button', { name: 'Türkçe' }).click();
  await page.getByLabel('Şifre').fill(PASSWORD);
  await page.getByRole('button', { name: 'Kilidi aç' }).click();

  // The wallet opens without its balance (audit 2026-11-14, M3), and the notice has a way on.
  const offer = page.getByTestId('repair-offer');
  await expect(offer).toHaveAttribute('data-reason', 'range');
  await expect(page.getByTestId('data-problem')).toContainText('geçerli hiçbir Zcash zincirinde bulunamayacak tutarlar var');
  await expect(page.getByTestId('data-problem')).toHaveCount(1);
  await expect(page.getByTestId('balance-total')).not.toContainText('1,75');
  expect((await knobs(page)).repairs).toBeUndefined();

  await setKnobs(page, { holdPass: true });
  await page.getByRole('button', { name: 'Bu cüzdanı onar…' }).click();
  const confirm = page.getByTestId('repair-confirm');
  await expect(confirm.getByRole('heading', { name: 'Bu cüzdan onarılsın mı?' })).toBeFocused();
  await expect(confirm).toContainText('Korunur: hesapların ve adreslerin');
  await expect(confirm).toContainText('Gönderme ve gizliye aktarma, tarama bitene kadar bekler.');
  await confirm.getByRole('button', { name: 'Onar ve yeniden tara' }).click();
  await expect(page.getByTestId('repair-rescan')).toContainText('Bu cüzdan onarıldı');
  await expect(offer).toHaveCount(0);
  await expect(page.getByTestId('data-problem')).toHaveCount(0);
  expect((await knobs(page)).repairs).toBe(1);
  expect(await storedEntry(page, 'db-repair-backup')).toBeDefined();

  // Reloaded before the rescan's pass has ended: the copy is still there, the lock screen says
  // the wallet is being scanned again, and the repaired database opens from the account in the
  // metadata (it has no summary yet).
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Cüzdanın kilitli' })).toBeVisible();
  await expect(page.getByTestId('repair-rescan-locked')).toContainText('Bu cüzdan onarıldı');
  expect(await storedEntry(page, 'db-repair-backup')).toBeDefined();
  await page.getByLabel('Şifre').fill(PASSWORD);
  await page.getByRole('button', { name: 'Kilidi aç' }).click();
  await expect(status(page)).toHaveText(`Güncel · blok ${TIP.toLocaleString('tr-TR')}`, { timeout: 20_000 });
  await expect(page.getByTestId('repair-rescan')).toHaveCount(0);
  await expect.poll(() => storedEntry(page, 'db-repair-backup')).toBeUndefined();
  await expect(page.getByTestId('balance-total')).toContainText('1,75');
  // Not repaired a second time on the way.
  expect((await knobs(page)).repairs).toBeUndefined();
  await expect(page.getByTestId('repair-offer')).toHaveCount(0);
});

test('a database the engine refuses to open is repaired from the lock screen, with the password asked again', async ({ page }) => {
  await createWallet(page);
  const vault = (await storedEntry(page, 'vault')) as { kdf: { salt: string } };
  const meta = (await storedEntry(page, 'meta')) as { birthday: number };
  await lock(page);
  const stored = (await storedEntry(page, 'db')) as { iv: string; ct: string };
  // In this page only: the wallet rebuilt below must open again after the next reload.
  await setKnobs(page, { openRefused: 'ValueOutOfRange', holdPass: true });
  await unlock(page);

  const consent = page.getByTestId('repair-consent');
  await expect(consent).toContainText('it holds amounts that no valid Zcash chain contains');
  await expect(consent).toContainText(`from block ${en(meta.birthday)}`);
  await expect(consent).toContainText('If you did not expect this, someone may have replaced this wallet');
  // Nothing was written. The consent takes the lock form's place: one password field, its own, empty.
  expect(await storedEntry(page, 'db')).toEqual(stored);
  expect(await storedEntry(page, 'db-repair-backup')).toBeUndefined();
  await expect(page.getByRole('button', { name: 'Unlock' })).toHaveCount(0);
  await expect(page.getByLabel('Password')).toHaveCount(1);
  await expect(consent.getByLabel('Password')).toHaveValue('');
  await expect(consent.getByLabel('Password')).toBeFocused();

  // Cancel goes back to the lock screen, its field empty and focused.
  await consent.getByLabel('Password').fill('typed, then cancelled');
  await consent.getByRole('button', { name: 'Cancel' }).click();
  await expect(consent).toHaveCount(0);
  await expect(page.getByLabel('Password')).toHaveValue('');
  await expect(page.getByLabel('Password')).toBeFocused();
  await unlock(page);
  await expect(consent).toBeVisible();
  await consent.getByLabel('Password').fill('wrong password here');
  await consent.getByRole('button', { name: 'Repair and open' }).click();
  await expect(consent.getByText('Wrong password.')).toBeVisible();
  await expect(consent.getByLabel('Password')).toHaveValue('');
  expect(await storedEntry(page, 'db')).toEqual(stored);

  await consent.getByLabel('Password').fill(PASSWORD);
  await consent.getByRole('button', { name: 'Repair and open' }).click();
  await expect(page.getByTestId('repair-rescan')).toContainText(`scanned again from block ${en(meta.birthday)}`);
  // The stored database, byte for byte, is the copy; a rebuilt one took its place.
  expect(await storedEntry(page, 'db-repair-backup')).toEqual({ salt: vault.kdf.salt, iv: stored.iv, ct: stored.ct });
  expect(await storedEntry(page, 'db')).not.toEqual(stored);

  await setKnobs(page, { holdPass: false });
  await expect(status(page)).toHaveText(upToDate, { timeout: 20_000 });
  await expect(page.getByTestId('repair-rescan')).toHaveCount(0);
  await expect.poll(() => storedEntry(page, 'db-repair-backup')).toBeUndefined();
  await expect(page.getByTestId('balance-total')).toContainText('1.75');

  await lock(page);
  await unlock(page);
  await expect(status(page)).toHaveText(upToDate, { timeout: 20_000 });
  await expectNoRepairUi(page);
});

test('a sync that fails the same way for 30 minutes first points to another server, then offers the repair (reviewer D4-R9)', async ({
  page,
}) => {
  await page.clock.install();
  await createWallet(page);
  // Every pass fails from here, with an error that is not the connection's; the tip still answers.
  await setKnobs(page, { failPass: true });
  /** A minute at a time, with a key pressed so the wallet does not auto-lock, and room for the pass to fail. */
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await page.keyboard.press('Shift');
      await page.clock.fastForward(60_000);
      await page.waitForTimeout(200);
    }
  };
  const offer = page.getByTestId('repair-offer');
  await minutes(29);
  await expect(status(page)).toHaveAttribute('data-sync', 'error');
  // Far more than a handful of failed passes, but not 30 minutes of them yet.
  await expect(offer).toHaveCount(0);
  await minutes(4);
  await expect(offer).toHaveAttribute('data-reason', 'stuck');
  await expect(offer).toContainText('first choose another server you trust in Settings');
  expect((await knobs(page)).repairs).toBeUndefined();
  // The way to another server comes first; the repair is the second button.
  const actions = page.locator('.repair-actions').getByRole('button');
  await expect(actions).toHaveText(['Open Settings', 'Repair this wallet…']);
  await actions.first().click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();

  // A pass that goes through takes the offer back.
  await setKnobs(page, { failPass: false });
  await minutes(1);
  await expect(offer).toHaveCount(0);
  await expect(status(page)).toHaveText(upToDate);
  expect((await knobs(page)).repairs).toBeUndefined();
});

test('"Remove wallet" during the rescan removes the copy too', async ({ page }) => {
  await createWallet(page);
  await fakeEngine(page, { walletData: 'TreeConflict' });
  await lock(page);
  await unlock(page);
  await setKnobs(page, { holdPass: true });
  await page.getByRole('button', { name: 'Repair this wallet…' }).click();
  await page.getByTestId('repair-confirm').getByRole('button', { name: 'Repair and rescan' }).click();
  await expect(page.getByTestId('repair-rescan')).toBeVisible();
  expect(await storedEntry(page, 'db-repair-backup')).toBeDefined();

  await nav(page, 'Settings');
  await page.getByLabel('Type DELETE to confirm').fill('DELETE');
  await page.getByRole('button', { name: 'Remove wallet from this browser' }).click();
  await expect(page.getByRole('button', { name: 'Create a new wallet' })).toBeVisible();
  for (const key of ['vault', 'meta', 'db', 'db-repair-backup']) expect(await storedEntry(page, key)).toBeUndefined();
});

test('a copy left by another wallet is dropped when the page loads; the wallet\'s own is kept until its rescan is done', async ({
  page,
}) => {
  await createWallet(page);
  const vault = (await storedEntry(page, 'vault')) as { kdf: { salt: string } };
  const stored = (await storedEntry(page, 'db')) as { iv: string; ct: string };
  await lock(page);
  // As a wallet removed by a build that did not know the key would leave it.
  await putStoredEntry(page, 'db-repair-backup', { salt: 'c29tZSBvdGhlciBzYWx0', iv: 'bGVmdG92ZXI=', ct: 'AAAA' });
  await page.reload();
  await expect(lockScreen(page)).toBeVisible();
  await expect(page.getByTestId('repair-rescan-locked')).toHaveCount(0);
  expect(await storedEntry(page, 'db-repair-backup')).toBeUndefined();

  // The stored vault's own copy: a rescan after a repair that the last session did not finish.
  const own = { salt: vault.kdf.salt, ...stored };
  await putStoredEntry(page, 'db-repair-backup', own);
  await page.reload();
  await expect(page.getByTestId('repair-rescan-locked')).toBeVisible();
  expect(await storedEntry(page, 'db-repair-backup')).toEqual(own);
  await unlock(page);
  await expect(status(page)).toHaveText(upToDate, { timeout: 20_000 });
  await expect.poll(() => storedEntry(page, 'db-repair-backup')).toBeUndefined();
  await expect(page.getByTestId('repair-rescan')).toHaveCount(0);
});

// The storage writes of the repair over the browser's IndexedDB, loaded from the dev server like
// the app's own copy (the unit tests run them over a mock).
test('the repair is stored in one transaction guarded by the vault\'s salt, and its copy never outlives the wallet', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Create a new wallet' })).toBeVisible();
  const SALT = 'c2FsdCBvZiB0aGUgdmF1bHQ=';
  const blob = (tag: string) => ({ iv: `${tag}-iv`, ct: `${tag}-ct` });
  type Storage = (typeof import('../../src/lib/storage'))['storage'];
  const call = <T>(run: keyof Storage, ...args: unknown[]) =>
    page.evaluate(
      async ([path, name, rest]) => {
        const { storage } = (await import(/* @vite-ignore */ path)) as { storage: Record<string, (...a: unknown[]) => Promise<unknown>> };
        return storage[name]!(...rest);
      },
      ['/src/lib/storage.ts', run, args] as const,
    ) as Promise<T>;

  // A new wallet is never stored next to an earlier one's copy.
  await putStoredEntry(page, 'db-repair-backup', { salt: 'c29tZSBvdGhlciBzYWx0', ...blob('leftover') });
  const vault = { v: 2, kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 1, salt: SALT }, secret: blob('secret') };
  const meta = { kind: 'seed', birthday: TIP - 10, createdAt: 1_800_000_000_000 };
  await call('saveWallet', vault, meta, blob('db'));
  expect(await storedEntry(page, 'db-repair-backup')).toBeUndefined();

  // Another vault's salt: nothing is written.
  expect(await call('saveRepair', blob('repaired'), blob('before'), 'YW5vdGhlciBzYWx0', 7)).toBe(false);
  expect(await storedEntry(page, 'db')).toEqual(blob('db'));
  expect(await storedEntry(page, 'meta')).toEqual(meta);
  expect(await storedEntry(page, 'db-repair-backup')).toBeUndefined();

  // This vault's: the database, the copy with the salt, and the account in the metadata.
  expect(await call('saveRepair', blob('repaired'), blob('before'), SALT, 7)).toBe(true);
  expect(await storedEntry(page, 'db')).toEqual(blob('repaired'));
  expect(await storedEntry(page, 'db-repair-backup')).toEqual({ salt: SALT, ...blob('before') });
  expect(await storedEntry(page, 'meta')).toEqual({ ...meta, accountId: 7 });
  expect(await storedEntry(page, 'vault')).toEqual(vault);
  expect(await call('pruneRepairBackup')).toBe(true);

  // A second repair keeps the first copy, the original.
  expect(await call('saveRepair', blob('repaired-again'), blob('half-rescanned'), SALT, 7)).toBe(true);
  expect(await storedEntry(page, 'db')).toEqual(blob('repaired-again'));
  expect(await storedEntry(page, 'db-repair-backup')).toEqual({ salt: SALT, ...blob('before') });

  // Dropped only for its own vault.
  await call('dropRepairBackup', 'YW5vdGhlciBzYWx0');
  expect(await storedEntry(page, 'db-repair-backup')).toBeDefined();
  await call('dropRepairBackup', SALT);
  expect(await storedEntry(page, 'db-repair-backup')).toBeUndefined();
  expect(await call('pruneRepairBackup')).toBe(false);

  // Removing the wallet removes its copy with it.
  expect(await call('saveRepair', blob('repaired'), blob('before'), SALT, 7)).toBe(true);
  expect(await call('wipeWallet', SALT)).toBe(true);
  for (const key of ['vault', 'meta', 'db', 'db-repair-backup']) expect(await storedEntry(page, key)).toBeUndefined();
});
