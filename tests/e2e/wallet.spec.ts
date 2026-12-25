import { bech32m } from '@scure/base';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { expect, test } from './helpers';

import {
  PASSWORD,
  UA,
  createWallet,
  fakeEngine,
  fillVerification,
  nav,
  putStoredEntry,
  saveServer,
  setHidden,
  setKnobs,
  storedEntry,
} from './helpers';

test('create, receive, send, shield, lock and unlock', async ({ page }) => {
  await createWallet(page);

  await expect(page.getByTestId('balance-total')).toContainText('1.75');
  await expect(page.getByTestId('balance-shielded')).toContainText('1.25');
  await expect(page.getByTestId('balance-transparent')).toContainText('0.50');

  // Receive: shielded unified address by default, transparent on request.
  await nav(page, 'Receive');
  await expect(page.getByTestId('receive-address')).toHaveText(/^u1/);
  await page.getByRole('button', { name: 'Show transparent address' }).click();
  await expect(page.getByTestId('receive-address')).toHaveText(/^t1/);

  // Send: client-side validation first.
  await nav(page, 'Send');
  await page.getByLabel('Recipient address').fill('u1notarealaddress');
  await page.getByLabel('Amount (ZEC)').fill('5');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByText('This is not a valid Zcash address.')).toBeVisible();
  await expect(page.getByText('does not cover this amount plus the fee')).toBeVisible();

  // A zcash: payment link fills both fields.
  await page.getByLabel('Recipient address').fill(`zcash:${UA}?amount=0.5`);
  await expect(page.getByLabel('Amount (ZEC)')).toHaveValue('0.5');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByTestId('confirm-amount')).toHaveText('0.50 ZEC');

  await page.getByLabel('Enter your password to confirm').fill('wrong-password');
  await page.locator('form').getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('Wrong password.')).toBeVisible();

  await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
  await page.locator('form').getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('.stages').getByText('Generating zero-knowledge proofs')).toBeVisible();
  await expect(page.getByRole('heading', { name: '0.50 ZEC sent' })).toBeVisible({ timeout: 10_000 });

  await nav(page, 'History');
  const history = page.getByTestId('history');
  await expect(history.locator('.tx').first()).toContainText('Sent');
  await expect(history.locator('.tx').first()).toContainText(/[-\u2212]0\.50002/);
  await expect(history).toContainText('Received');

  // Shield the transparent balance.
  await nav(page, 'Balance');
  await expect(page.getByText('You have a transparent balance')).toBeVisible();
  await page.getByRole('button', { name: 'Shield funds' }).click();
  await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
  await page.getByRole('button', { name: 'Shield', exact: true }).click();
  await expect(page.getByRole('heading', { name: '0.50 ZEC is being shielded' })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByTestId('balance-transparent')).toContainText('0.00');

  // Lock, then unlock: state survives through the encrypted database.
  await page.getByRole('button', { name: 'Lock' }).click();
  await expect(page.getByRole('heading', { name: 'Your wallet is locked' })).toBeVisible();
  await page.getByLabel('Password').fill('nope-nope-nope');
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.getByText('Wrong password.')).toBeVisible();
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.getByTestId('balance-shielded')).toContainText('0.74998');
});

test('nothing secret is stored in plaintext', async ({ page }) => {
  const words = await createWallet(page);
  const dump = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('celari');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction('kv', 'readonly');
    const all = await new Promise<unknown[]>((resolve) => {
      const req = tx.objectStore('kv').getAll();
      req.onsuccess = () => resolve(req.result);
    });
    return JSON.stringify(all);
  });
  expect(dump).toContain('"kdf"');
  // Single words prove nothing: BIP39 words such as "seed", "salt" or "secret"
  // are also field names and values here. A stored phrase, as text or as a
  // JSON array, always contains two of its words side by side.
  for (let i = 0; i + 1 < words.length; i++) {
    const [a, b] = [words[i], words[i + 1]];
    expect(dump).not.toContain(`${a} ${b}`);
    expect(dump).not.toContain(`"${a}","${b}"`);
  }
});

test('settings: reveal recovery phrase and viewing key, then wipe', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const words = await createWallet(page);
  await nav(page, 'Settings');

  // The server field and the auto-lock select are named by their headings.
  const server = page.getByLabel('Server (lightwalletd gRPC-web proxy)');
  await expect(server).toHaveValue(/^https:/);
  await expect(server).toHaveAccessibleDescription(/can see your IP address/);
  // Verifier finding V-6: fetching the wallet's own transactions tells the server which are its.
  await expect(server).toHaveAccessibleDescription(/so it can tell which transactions are yours/);
  await server.fill('http://insecure.example');
  await expect(server).toHaveAttribute('aria-invalid', 'true');
  await expect(server).toHaveAccessibleDescription(/valid address starting with https/);
  // A fragment, a query or a user name would break every request to it (review round 8, A-4).
  for (const bad of ['https://other.example/#x', 'https://other.example/?a=1', 'https://me@other.example']) {
    await server.fill(bad);
    await expect(server, bad).toHaveAttribute('aria-invalid', 'true');
  }
  await page.getByRole('button', { name: 'Reset to default' }).click();
  await expect(server).toHaveAttribute('aria-invalid', 'false');
  // The saved server typed again with a space or a slash is the same server: nothing to save or trust.
  const saved = await server.inputValue();
  await server.fill(` ${saved}/ `);
  await expect(server).toHaveAttribute('aria-invalid', 'false');
  await expect(page.getByRole('button', { name: 'Save and restart' })).toBeDisabled();
  // What a server can fake, in the help and before another server than the default is saved
  // (review round 7, PLAT-4): the first "Save and restart" only says so.
  await expect(server).toHaveAccessibleDescription(/a dishonest server can show payments that never happened/);
  await server.fill('https://other.example');
  const save = page.getByRole('button', { name: 'Save and restart', exact: true });
  await save.click();
  const trust = page.locator('.notice', { has: page.getByTestId('server-trust') });
  await expect(trust).toContainText('Celari believes what this server says about the chain');
  // Focus moves to the note, so a screen reader reads it; Save stays focusable but inert
  // meanwhile, and the button that saves says what it confirms (4 November 2026).
  await expect(page.getByTestId('server-trust')).toBeFocused();
  expect(await save.evaluate((b) => (b as HTMLButtonElement).disabled)).toBe(false);
  await expect(save).toHaveAttribute('aria-disabled', 'true');
  const trustSave = trust.getByRole('button', { name: 'I trust this server, save and restart' });
  await expect(trustSave).toHaveAccessibleDescription(/Celari believes what this server says about the chain/);
  // Playwright waits on aria-disabled; force clicks it anyway, and nothing happens.
  await save.click({ force: true });
  await expect(page.getByTestId('server-trust')).toHaveCount(1);
  await trust.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByTestId('server-trust')).toHaveCount(0);
  await expect(save).toBeFocused();
  // Typing in the field closes the note and leaves the focus where the typing is.
  await save.click();
  await expect(page.getByTestId('server-trust')).toBeFocused();
  // Collapse the selection at the end. On macOS, End can leave the caret at the start.
  await server.selectText();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('x');
  await expect(page.getByTestId('server-trust')).toHaveCount(0);
  await expect(server).toBeFocused();
  await expect(server).toHaveValue('https://other.examplex');
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await page.getByRole('button', { name: 'Reset to default' }).click();
  await page.getByLabel('Auto-lock').selectOption('30');
  await expect(page.getByLabel('Auto-lock')).toHaveValue('30');

  const security = page.locator('.settings-group', { has: page.getByRole('heading', { name: 'Security' }) });
  await page.getByRole('button', { name: 'Show recovery phrase' }).click();
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Reveal' }).click();
  await expect(page.locator('[data-testid="seed-grid"] .seed-word').first()).toHaveText(words[0]!);
  // The onboarding warnings come with the phrase here too.
  await expect(security.locator('.notice-warn')).toContainText('Never share them');
  await expect(security.locator('.notice-warn')).toContainText('Do not screenshot them');
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(security.locator('.notice-warn')).toBeHidden();

  await page.getByRole('button', { name: 'Show viewing key' }).click();
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Reveal' }).click();
  await expect(page.getByTestId('viewing-key')).toHaveText(/^uview1/);
  await expect(security).toContainText('It cannot be revoked');
  await expect(security).not.toContainText('accountant');
  await security.getByRole('button', { name: 'Copy' }).click();
  await expect(security.getByRole('button', { name: 'Copied' })).toBeVisible();
  const key = await page.getByTestId('viewing-key').textContent();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(key);

  const wipe = page.getByRole('button', { name: 'Remove wallet from this browser' });
  await expect(wipe).toBeDisabled();
  await page.getByLabel('Type DELETE to confirm').fill('delete');
  await wipe.click();
  await expect(page.getByRole('button', { name: 'Create a new wallet' })).toBeVisible();
});

test('Settings links the licence notices of the engine, and the app serves them', async ({ page }) => {
  // Final review F6: the wasm carries ~270 crates under MIT / Apache-2.0 and others, whose
  // copyright and permission notices must go with the copies Celari distributes.
  await createWallet(page);
  await nav(page, 'Settings');
  const link = page.getByRole('link', { name: 'Third-party licences (wallet engine)' });
  await expect(link).toHaveAttribute('href', '/THIRD_PARTY_LICENSES.txt');
  const res = await page.request.get('/THIRD_PARTY_LICENSES.txt');
  expect(res.status()).toBe(200);
  const text = await res.text();
  for (const s of ['webzjs-wallet 0.1.0 (MIT OR Apache-2.0)', 'zcash_client_backend 0.26.0', 'orchard 0.17.', 'Copyright (c) 2024 ChainSafe Systems', 'Copyright (c) 2013 Pieter Wuille']) {
    expect(text).toContain(s);
  }
  await page.getByRole('button', { name: 'Türkçe' }).click();
  await expect(page.getByRole('link', { name: 'Üçüncü taraf lisansları (cüzdan motoru)' })).toBeVisible();

  // The self-hosted typefaces are under the SIL OFL, whose notice must go with the font files.
  const fonts = page.getByRole('link', { name: 'Yazı tipi lisansları' });
  await expect(fonts).toHaveAttribute('href', '/FONT_LICENSES.txt');
  const fontRes = await page.request.get('/FONT_LICENSES.txt');
  expect(fontRes.status()).toBe(200);
  const fontText = await fontRes.text();
  for (const s of [
    'SIL OPEN FONT LICENSE Version 1.1',
    'Copyright 2024 The Geist Project Authors',
    'Copyright 2020 The Fraunces Project Authors',
    '@fontsource-variable/geist-mono 5.3.0',
    // The wordmark is drawn from Outfit, credited with the fonts.
    'Copyright 2021 The Outfit Project Authors',
  ]) {
    expect(fontText).toContain(s);
  }
});

test('restore view-only wallet from a viewing key', async ({ page }) => {
  const ufvk = bech32m.encode('uview', bech32m.toWords(new Uint8Array(120).fill(9)), false);
  await page.goto('/');
  await page.getByRole('button', { name: 'Restore an existing wallet' }).click();

  await page.getByRole('textbox').fill('one two three');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('This is not a valid recovery phrase.')).toBeVisible();

  await page.getByRole('tab', { name: 'View only' }).click();
  await page.getByRole('textbox').fill(ufvk);
  await page.getByRole('button', { name: 'Continue' }).click();

  await page.getByLabel('Month').fill('2025-03');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText(/Sync will start at block/)).toBeVisible();
  // The browser can delete the wallet on its own (review round 7, VAULT-6): said before it is created.
  await expect(page.getByTestId('storage-note')).toContainText('the browser can delete it on its own');

  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Password (again)').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create wallet' }).click();

  await expect(page.getByText('View only', { exact: true })).toBeVisible();
  await expect(page.getByText('You have a transparent balance')).toBeHidden();
  // Born before NU6.3, the wallet holds Orchard funds: what that means, without spending advice.
  await expect(page.getByTestId('orchard-note')).toHaveText(
    '1.25 ZEC of this balance is in the Orchard pool. New shielded funds now go to the Ironwood pool; when Orchard funds move into it, the amount that crosses is visible on chain (the ZIP 318 turnstile).',
  );
  await expect(page.getByText('restore your recovery phrase')).toHaveCount(0);
  await nav(page, 'Send');
  await expect(page.getByText('You are in view-only mode')).toBeVisible();
});

test('Turkish interface', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Türkçe' }).click();
  await expect(page.getByRole('button', { name: 'Yeni cüzdan oluştur' })).toBeVisible();
  await expect(page.getByText('Açık kaynak · Token yok · Airdrop vaadi yok')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'tr');
});

test('"I don’t know" the month means a full scan from Sapling activation (review round 7, SYNC-3)', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Restore an existing wallet' }).click();
  await page.getByRole('textbox').fill(generateMnemonic(wordlist, 256));
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('I don’t know').check();
  await expect(page.getByText(/scan from Sapling activation in October 2018, so no payment is missed/)).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Sync will start at block 419,200.')).toBeVisible();
});

test('"Remove wallet" puts the server back to the default and keeps the other settings (audit 2026-11-14, L4.3)', async ({
  page,
}) => {
  await createWallet(page);
  await saveServer(page, 'https://lightd.example.com');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await nav(page, 'Settings');
  await page.getByLabel('Auto-lock').selectOption('30');
  // The confirmation says the server goes back to the default.
  await expect(page.getByTestId('wipe-server')).toContainText('zcash-mainnet.chainsafe.dev');
  await page.getByLabel('Type DELETE to confirm').fill('DELETE');
  await page.getByRole('button', { name: 'Remove wallet from this browser' }).click();
  await expect(page.getByRole('button', { name: 'Create a new wallet' })).toBeVisible();
  expect(await storedEntry(page, 'settings')).toMatchObject({
    serverUrl: 'https://zcash-mainnet.chainsafe.dev',
    autoLockMinutes: 30,
  });

  await createWallet(page);
  await nav(page, 'Settings');
  await expect(page.getByLabel('Server (lightwalletd gRPC-web proxy)')).toHaveValue('https://zcash-mainnet.chainsafe.dev');
  await expect(page.getByLabel('Auto-lock')).toHaveValue('30');
});

// Review of the L5 fix: a settings change in this tab reads back what another tab stored, and
// Home then named a server this page's engine was not using.
test('a server another tab chose shows as waiting for a reload, and Home names the one in use', async ({ page }) => {
  await createWallet(page);
  const card = page.locator('.privacy-card');
  await expect(card).toContainText('zcash-mainnet.chainsafe.dev');
  await expect(page.getByTestId('server-pending')).toBeHidden();

  // Another tab (a lock screen's "Use the default server", or Settings elsewhere) stored a server.
  await nav(page, 'Settings');
  await page.getByLabel('Auto-lock').selectOption('30');
  await expect.poll(async () => ((await storedEntry(page, 'settings')) as { autoLockMinutes?: number })?.autoLockMinutes).toBe(30);
  await putStoredEntry(page, 'settings', {
    ...((await storedEntry(page, 'settings')) as object),
    serverUrl: 'https://lightd.example.com',
  });
  // An unrelated change here reads the stored settings back.
  await page.getByLabel('Auto-lock').selectOption('60');

  const pending = page.getByTestId('server-pending');
  await expect(pending).toContainText('lightd.example.com');
  await expect(pending).toContainText('zcash-mainnet.chainsafe.dev');
  await nav(page, 'Balance');
  await expect(pending).toBeVisible();
  // The server this page syncs through, not the one it will use after a reload.
  await expect(card).toContainText('zcash-mainnet.chainsafe.dev');
  await expect(card).not.toContainText('lightd.example.com');

  await pending.locator('..').getByRole('button', { name: 'Reload Celari' }).click();
  await expect(page.getByRole('heading', { name: 'Your wallet is locked' })).toBeVisible();
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(card).toContainText('lightd.example.com');
  await expect(page.getByTestId('server-pending')).toBeHidden();
});

test.describe('idle on the setup screens (audit 2026-11-14, L10)', () => {
  /** Create, up to the password step. */
  async function toPasswordStep(page: import('@playwright/test').Page) {
    await page.goto('/');
    await page.getByRole('button', { name: 'Create a new wallet' }).click();
    await page.getByRole('button', { name: 'Reveal words' }).click();
    const words = await page.locator('[data-testid="seed-grid"] .seed-word').allTextContents();
    await page.getByLabel('I wrote the words down in order').check();
    await page.getByRole('button', { name: 'Continue' }).click();
    await fillVerification(page, words);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByLabel('Password (again)').fill(PASSWORD);
  }

  test('a password typed and left in a background tab is cleared', async ({ page }) => {
    await page.clock.install();
    await toPasswordStep(page);
    await setHidden(page, true);
    await page.clock.fastForward(61_000);
    await setHidden(page, false);
    await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('Password (again)')).toHaveValue('');
    // Still on the password step: the phrase was written down, only the passwords go.
    await expect(page.getByRole('button', { name: 'Create wallet' })).toBeVisible();
  });

  test('Create left idle goes back to Welcome and drops the phrase', async ({ page }) => {
    await page.clock.install();
    await toPasswordStep(page);
    await page.clock.fastForward(15 * 60_000 + 15_000);
    await expect(page.getByRole('button', { name: 'Create a new wallet' })).toBeVisible();
    expect(await storedEntry(page, 'vault')).toBeUndefined();
  });

  // Review of the fix: the return to Welcome could fire while the wallet was being created (a
  // server that holds a request open, or a device that sleeps right after Finish), and a second
  // flow then ran into the first.
  test('Create does not go back to Welcome while the wallet is being created', async ({ page }) => {
    await page.clock.install();
    // The network check that the new wallet's birthday waits for does not answer.
    await fakeEngine(page, { holdNetworkCheck: true });
    await toPasswordStep(page);
    await page.getByRole('button', { name: 'Create wallet' }).click();
    await expect(page.getByText('Creating wallet…')).toBeVisible();
    await page.clock.fastForward(15 * 60_000 + 15_000);
    await expect(page.getByText('Creating wallet…')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create a new wallet' })).toBeHidden();
    // The server answers at last: the wallet the flow was for opens.
    await setKnobs(page, { holdNetworkCheck: false });
    await page.clock.fastForward(1_000);
    await expect(page.getByTestId('sync-status')).toBeVisible({ timeout: 20_000 });
    expect(await storedEntry(page, 'vault')).toBeDefined();
  });

  test('Restore does not go back to Welcome while the wallet is being created', async ({ page }) => {
    await page.clock.install();
    await page.goto('/');
    await page.getByRole('button', { name: 'Restore an existing wallet' }).click();
    await page.getByRole('textbox').fill(generateMnemonic(wordlist, 256));
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Month', { exact: true }).fill('2025-03');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByLabel('Password (again)').fill(PASSWORD);
    // The server holds the request the new account waits for.
    await setKnobs(page, { holdAccount: true });
    await page.getByRole('button', { name: 'Create wallet' }).click();
    await expect(page.getByText('Creating wallet…')).toBeVisible();
    // The creation is past the tab lock (its wait is a timer too) and waits for the server.
    await expect.poll(() => page.evaluate(async () => (await navigator.locks.query()).held?.length)).toBe(1);
    // Asleep overnight right after Finish: the timers stood still, the wall clock did not.
    await page.clock.setSystemTime((await page.evaluate(() => Date.now())) + 8 * 3600_000);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.clock.fastForward(15 * 60_000 + 15_000);
    await expect(page.getByText('Creating wallet…')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create a new wallet' })).toBeHidden();
    await setKnobs(page, { holdAccount: false });
    await page.clock.fastForward(1_000);
    await expect(page.getByTestId('sync-status')).toBeVisible({ timeout: 20_000 });
  });

  test('a creation that failed starts the idle time again, on the password step', async ({ page }) => {
    await page.clock.install();
    await fakeEngine(page, { networkUnreachable: true });
    await toPasswordStep(page);
    await page.getByRole('button', { name: 'Create wallet' }).click();
    await expect(page.getByText(/has not created the wallet yet/)).toBeVisible();
    await page.clock.fastForward(15 * 60_000 + 15_000);
    await expect(page.getByRole('button', { name: 'Create a new wallet' })).toBeVisible();
    expect(await storedEntry(page, 'vault')).toBeUndefined();
  });

  test('Restore left idle goes back to Welcome and drops what was typed', async ({ page }) => {
    await page.clock.install();
    await page.goto('/');
    await page.getByRole('button', { name: 'Restore an existing wallet' }).click();
    await page.getByRole('textbox').fill(generateMnemonic(wordlist, 256));
    await page.clock.fastForward(15 * 60_000 + 15_000);
    await expect(page.getByRole('button', { name: 'Create a new wallet' })).toBeVisible();
    await page.getByRole('button', { name: 'Restore an existing wallet' }).click();
    await expect(page.getByRole('textbox')).toHaveValue('');
  });
});
