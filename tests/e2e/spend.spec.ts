import { sha256 } from '@noble/hashes/sha256';
import { base58check, base64urlnopad, bech32m } from '@scure/base';
import { expect, test, type Page } from './helpers';

import { PASSWORD, UA, createWallet, nav, navBar, navTab } from './helpers';

// Send and shield flows on the fake engine. The fake wallet holds 1.25 ZEC
// shielded and 0.50 ZEC transparent after its first sync; sends of 0.0333 and
// 0.0666 ZEC fail while proving and while broadcasting (src/engine/fake.ts).

// Valid-checksum transparent and TEX addresses; neither can receive a memo.
const T1 = base58check(sha256).encode(new Uint8Array([0x1c, 0xb8, ...new Uint8Array(20).fill(7)]));
const TEX = bech32m.encode('tex', bech32m.toWords(new Uint8Array(20).fill(7)), false);
// ZIP 316 Revision 2 addresses, as the engine's own library encodes them (tests/unit/address.test.ts):
// an Orchard receiver, and a post-quantum one alone.
const ZU = 'zu14sq39mn3qlskk3qammfkm6wlsrvryegkxc70fjnkf5qppaeeyleaatlzvfxntsdcs5sxmflswm7vps4tru6frl4ctj5dklq7kqq7mker';
const TU_PQ = 'tu1y6tve9457fnd5c07dhj4r76dzf4tjenyk6yj0k05qtshycrraf0957f6vtvlyq5pcn0v963asprplq5m7u9qy3xj';
/** A ZIP-321 memo value: base64url of the UTF-8 text, without padding. */
const linkMemo = (text: string) => base64urlnopad.encode(new TextEncoder().encode(text));

async function review(page: Page, to: string, amount: string) {
  await page.getByLabel('Recipient address').fill(to);
  await page.getByLabel('Amount (ZEC)').fill(amount);
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByRole('heading', { name: 'Confirm sending' })).toBeVisible();
  await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
}

const sendButton = (page: Page) => page.locator('form').getByRole('button', { name: 'Send', exact: true });

type Knobs = {
  holdStage?: string;
  holdPass?: boolean;
  chainGrowth?: number;
  failPass?: boolean;
  engineFee?: number;
  refuseSpend?: 'UpgradePending' | 'PcztWrongBranch' | 'PcztExpired' | 'TransactionTooLarge' | 'RecipientAddressExpiry';
  rebroadcasts?: string[];
  afterSpend?: { holdPass?: boolean; summaryFails?: boolean };
  incoming?: string[];
  incomingZats?: number;
  sentStatus?: Record<string, 'pending' | 'confirmed' | 'expired'>;
};

/** Changes the fake engine's knobs (src/engine/fake.ts) on the running page. */
async function setKnobs(page: Page, knobs: Knobs) {
  await page.evaluate((k) => {
    const g = globalThis as { __fakeEngine?: Knobs };
    g.__fakeEngine = { ...g.__fakeEngine, ...k };
  }, knobs);
}

test('a running send cannot be left or repeated', async ({ page }) => {
  // The spend stops at proving until released, so nothing below races it.
  await page.addInitScript(() => {
    (globalThis as { __fakeEngine?: Knobs }).__fakeEngine = { holdStage: 'proving' };
  });
  await createWallet(page);
  await nav(page, 'Send');
  await review(page, UA, '0.4');

  // Two submits while the password is still being checked (the field has focus after fill).
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');

  await expect(page.locator('.stages li[aria-current="step"]')).toHaveCount(1);
  await expect(page.getByRole('button', { name: /Back/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Lock' })).toBeDisabled();
  await expect(navTab(page, 'Balance')).toBeDisabled();
  await expect(navTab(page, 'History')).toBeDisabled();

  // While proving, two rows are done, one current and one pending: the labels still line up,
  // and the status region carries the current stage for screen readers.
  await expect(page.locator('.stages li.current')).toContainText('Generating zero-knowledge proofs');
  await expect(page.getByRole('status').filter({ hasText: 'Generating zero-knowledge proofs' })).toHaveCount(1);
  await expect(page.locator('.stages li.done')).toHaveCount(2);
  const xs = await page
    .locator('.stages li > span:last-child')
    .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().x)));
  expect(xs).toHaveLength(4);
  expect(new Set(xs).size).toBe(1);
  await setKnobs(page, { holdStage: undefined });

  const result = page.getByRole('heading', { name: '0.40 ZEC sent' });
  await expect(result).toBeVisible({ timeout: 10_000 });
  await expect(result).toBeFocused();
  await expect(page.locator('.summary')).toContainText(UA.slice(0, 12));
  await expect(page.getByRole('button', { name: 'Lock' })).toBeEnabled();

  await page.getByRole('button', { name: 'View in history' }).click();
  await expect(page.getByRole('heading', { name: 'Transaction history' })).toBeVisible();
  await expect(page.getByTestId('history').locator('.tx-sent')).toHaveCount(1);
});

test('a failed spend says whether it is safe to try again', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');

  // Proving fails: nothing left the wallet, so the retry form stays, and Back keeps the payment.
  await review(page, UA, '0.0333');
  await sendButton(page).click();
  await expect(page.getByText('Nothing was sent. You can try again.')).toBeVisible({ timeout: 10_000 });
  await expect(sendButton(page)).toBeVisible();
  await page.getByRole('button', { name: /Back/ }).click();
  await expect(page.getByLabel('Recipient address')).toHaveValue(UA);
  await expect(page.getByLabel('Amount (ZEC)')).toHaveValue('0.0333');
  // The fee note counts as ZIP 317 does: per shielded pool the larger of the notes spent and
  // created, at least two, not every further note (4 November 2026).
  await expect(page.getByLabel('Amount (ZEC)')).toHaveAccessibleDescription(
    /Network fee at least 0\.00002 ZEC\. ZIP 317 charges 0\.00001 ZEC per step: each shielded pool the payment uses counts the larger of the notes it spends and creates there, and at least two; each transparent output counts one\./,
  );

  // Broadcasting fails: the payment may be out, so no retry is offered and no fix is suggested.
  await page.getByLabel('Amount (ZEC)').fill('0.0666');
  await page.getByLabel('Memo (optional)').fill('one try only');
  await page.getByRole('button', { name: 'Review' }).click();
  await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
  await sendButton(page).click();
  await expect(page.getByText('may have reached the network anyway')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('Lower the amount')).toHaveCount(0);
  await expect(page.getByLabel('Enter your password to confirm')).toHaveCount(0);
  await expect(sendButton(page)).toHaveCount(0);
  await expect(navTab(page, 'Balance')).toBeEnabled();
  await expect(page.getByRole('button', { name: 'View in history' })).toBeVisible();

  // Back does not hand the same payment back for a second try.
  await page.getByRole('button', { name: /Back/ }).click();
  await expect(page.getByRole('heading', { name: 'Send ZEC' })).toBeVisible();
  await expect(page.getByLabel('Recipient address')).toHaveValue('');
  await expect(page.getByLabel('Amount (ZEC)')).toHaveValue('');
  await page.getByLabel('Recipient address').fill(UA);
  await expect(page.getByLabel('Memo (optional)')).toHaveValue('');

  // Like WebZjs, the fake engine stored the transaction before broadcasting it:
  // History shows it at once, and it is saved, so it survives a lock.
  await nav(page, 'History');
  await expect(page.getByRole('heading', { name: 'Transaction history' })).toBeVisible();
  const sent = page.getByTestId('history').locator('.tx-sent');
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText(/[-\u2212]0\.06662/);
  await page.getByRole('button', { name: 'Lock' }).click();
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await nav(page, 'History');
  await expect(sent).toHaveCount(1);
});

test('a balance that does not cover the real fee is explained in ZEC, without the engine text (en, tr)', async ({ page }) => {
  // The engine asks more than the typical fee the form assumes, as for a TEX payment (ZIP 317:
  // 4,000 zatoshis), so "Max" passes the form and the engine refuses it (final review E2E-2).
  await page.addInitScript(() => {
    (globalThis as { __fakeEngine?: Knobs }).__fakeEngine = { engineFee: 4_000 };
  });
  await createWallet(page);
  await nav(page, 'Send');
  await page.getByLabel('Recipient address').fill(UA);
  await page.getByRole('button', { name: 'Max' }).click();
  await expect(page.getByLabel('Amount (ZEC)')).toHaveValue('1.24998');
  await page.getByRole('button', { name: 'Review' }).click();
  await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
  await sendButton(page).click();
  await expect(page.getByTestId('spend-failure')).toHaveText(
    'Nothing was sent: the spendable balance does not cover this payment. It needs 1.25002 ZEC including the network fee; 1.25 ZEC is spendable.',
    { timeout: 10_000 },
  );
  await expect(page.getByText('Sending failed.')).toBeVisible();
  // No English engine text in zatoshis, collapsed or not; the retry form stays.
  await expect(page.getByText('Details')).toHaveCount(0);
  await expect(page.getByText(/InsufficientFunds|Zatoshis/)).toHaveCount(0);
  await expect(sendButton(page)).toBeVisible();

  // The amount that fits, offered, never sent without a new review (review round 7, SPEND-3):
  // the spendable 1.25 less the 0.00004 fee the engine asked for.
  await page.getByRole('button', { name: 'Send 1.24996 ZEC instead' }).click();
  await expect(page.getByLabel('Amount (ZEC)')).toHaveValue('1.24996');
  await expect(page.getByLabel('Recipient address')).toHaveValue(UA);
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByTestId('confirm-amount')).toHaveText('1.24996 ZEC');
  await page.getByRole('button', { name: /Back/ }).click();
  await nav(page, 'Settings');
  await page.getByRole('button', { name: 'Türkçe' }).click();
  await nav(page, 'Gönder');
  await page.getByLabel('Alıcı adresi').fill(UA);
  await page.getByRole('button', { name: 'Tümü' }).click();
  await page.getByRole('button', { name: 'Gözden geçir' }).click();
  await page.getByLabel('Onaylamak için şifreni gir').fill(PASSWORD);
  await page.locator('form').getByRole('button', { name: 'Gönder', exact: true }).click();
  await expect(page.getByTestId('spend-failure')).toHaveText(
    'Hiçbir şey gönderilmedi: harcanabilir bakiye bu ödemeyi karşılamıyor. Gereken (ağ ücreti dahil) 1,25002 ZEC, harcanabilir 1,25 ZEC.',
    { timeout: 10_000 },
  );
  await expect(page.getByText(/InsufficientFunds|Zatoshis/)).toHaveCount(0);
});

test('a send the engine refuses around a network upgrade says that nothing was sent', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  const history = page.getByTestId('history').locator('.tx-sent');

  // While building: the pause before NU7 (the fake's tip is 9,605 blocks below it).
  await setKnobs(page, { refuseSpend: 'UpgradePending' });
  await review(page, UA, '0.1');
  await sendButton(page).click();
  await expect(page.getByTestId('spend-failure')).toHaveText(
    'Nothing was sent. Sending pauses for about 14 minutes around a network upgrade: NU7 activates at block 3,543,405, 9,605 blocks from now. Try again once it is active.',
    { timeout: 10_000 },
  );
  await expect(sendButton(page)).toBeVisible();

  // In pczt_send, after the broadcasting stage began: refused before anything was stored, so
  // this is not "may have reached the network", and trying again is offered.
  for (const [code, line] of [
    ['PcztWrongBranch', 'Nothing was sent: a network upgrade activated while the transaction was being prepared, so it could never be mined. Try again; a new one is built under the new rules.'],
    ['PcztExpired', 'Nothing was sent: the transaction would have expired before it could be mined. Try again; a new one is built.'],
  ] as const) {
    await setKnobs(page, { refuseSpend: code });
    await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
    await sendButton(page).click();
    await expect(page.getByTestId('spend-failure')).toHaveText(line, { timeout: 10_000 });
    await expect(page.getByText('may have reached the network')).toHaveCount(0);
    await expect(page.getByText('Details')).toHaveCount(0);
    await expect(sendButton(page)).toBeVisible();
  }

  // Trying again once the engine accepts it sends it, once.
  await setKnobs(page, { refuseSpend: undefined });
  await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
  await sendButton(page).click();
  await expect(page.getByRole('heading', { name: '0.10 ZEC sent' })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'View in history' }).click();
  await expect(history).toHaveCount(1);
});

test('a payment of too many notes, or to an expired address, says what helps instead of "try again"', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  await review(page, ZU, '0.1');
  for (const [code, line] of [
    ['TransactionTooLarge', /^Nothing was sent: your balance is made of many small payments.*send a smaller amount\.$/],
    ['RecipientAddressExpiry', /^Nothing was sent: this address has expired.*Ask the recipient for a new address\.$/],
  ] as const) {
    await setKnobs(page, { refuseSpend: code });
    await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
    await sendButton(page).click();
    await expect(page.getByTestId('spend-failure')).toHaveText(line, { timeout: 10_000 });
    await expect(page.getByText('You can try again')).toHaveCount(0);
    // The engine's own text is not shown.
    await expect(page.getByText('Details')).toHaveCount(0);
  }
});

test('a zu1 address is paid like a u1 one; a tu1 address with only a post-quantum receiver is refused', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  await page.getByLabel('Recipient address').fill(TU_PQ);
  await expect(page.getByLabel('Recipient address')).toHaveAccessibleDescription(/only has a post-quantum receiver/);
  await page.getByLabel('Amount (ZEC)').fill('0.1');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.locator('.field-error')).toHaveText(/only has a post-quantum receiver/);
  await expect(page.getByRole('heading', { name: 'Confirm sending' })).toHaveCount(0);

  await page.getByLabel('Recipient address').fill(ZU);
  await expect(page.getByLabel('Recipient address')).toHaveAccessibleDescription(/Unified · shielded/);
  await review(page, ZU, '0.1');
  await sendButton(page).click();
  await expect(page.getByRole('heading', { name: '0.10 ZEC sent' })).toBeVisible({ timeout: 10_000 });
});

test('a failed pass keeps spending closed while the wallet is known to be behind', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  await review(page, UA, '0.1');
  // The send kicks off a pass that measures 50 new blocks and then fails before scanning them.
  await setKnobs(page, { chainGrowth: 50, failPass: true });
  await sendButton(page).click();
  await expect(page.getByRole('heading', { name: '0.10 ZEC sent' })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('sync-status')).toHaveText('Connection problem · will retry');

  await page.getByRole('button', { name: 'New payment' }).click();
  await review(page, UA, '0.2');
  await expect(page.getByTestId('spend-wait')).toHaveText(/50 blocks behind/);
  await expect(sendButton(page)).toBeDisabled();

  // The retry 10 s later goes through.
  await setKnobs(page, { failPass: false });
  await expect(page.getByTestId('spend-wait')).toHaveCount(0, { timeout: 20_000 });
  await expect(sendButton(page)).toBeEnabled();
});

test('spending waits while the wallet is catching up', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  await review(page, UA, '0.1');
  // The send kicks off a pass; 50 new blocks make it a catch-up, held open here.
  await setKnobs(page, { chainGrowth: 50, holdPass: true });
  await sendButton(page).click();
  await expect(page.getByRole('heading', { name: '0.10 ZEC sent' })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('sync-status')).toHaveText('Syncing · 50 blocks left');

  // The form has the result's title; focus starts it again at the recipient, not on <body>.
  await page.getByRole('button', { name: 'New payment' }).click();
  await expect(page.getByLabel('Recipient address')).toBeFocused();
  await expect(page.getByLabel('Recipient address')).toHaveValue('');
  await review(page, UA, '0.2');
  await expect(page.getByTestId('spend-wait')).toHaveText(/still syncing \(50 blocks left\)/);
  await expect(sendButton(page)).toBeDisabled();

  await setKnobs(page, { holdPass: false });
  await expect(page.getByTestId('spend-wait')).toHaveCount(0);
  await expect(sendButton(page)).toBeEnabled();
});

test('payment links that cannot be paid as asked are refused', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  const to = page.getByLabel('Recipient address');
  const confirm = page.getByRole('heading', { name: 'Confirm sending' });

  const multi = `zcash:?address=${UA}&amount=0.1&address.1=${UA}&amount.1=0.2`;
  await to.fill(multi);
  await expect(to).toHaveValue(multi);
  await expect(page.getByLabel('Amount (ZEC)')).toHaveValue('');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(to).toHaveAccessibleDescription(/several recipients are not supported/);
  await expect(confirm).toHaveCount(0);

  await to.fill(`zcash:${UA}?amount=0.3&req-futurefeature=1`);
  await expect(page.getByText('uses a feature Celari does not support')).toBeVisible();

  // A memo for a transparent address cannot be honoured, so the link is not paid without it.
  const memoToT1 = `zcash:${T1}?amount=0.2&memo=SGk`;
  await to.fill(memoToT1);
  await expect(to).toHaveValue(memoToT1);
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(to).toHaveAccessibleDescription(/asks for a memo, but its address cannot receive one/);
  await expect(confirm).toHaveCount(0);

  // ZIP-321 asks wallets to refuse a malformed link rather than pick one reading of it.
  for (const link of [
    `zcash:${UA}?amount=0.1&amount=10`,
    `zcash:${UA}?address=${T1}&amount=1`,
    `zcash:${UA}?amount=0.123456789`,
    `zcash:${UA}?memo=SGk=`,
  ]) {
    await to.fill(link);
    await expect(page.getByText('This payment link is not valid.')).toBeVisible();
    await expect(page.getByLabel('Amount (ZEC)')).toHaveValue('');
  }
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(confirm).toHaveCount(0);

  // Typing a link by hand does not wipe it at the colon.
  await to.fill('');
  await to.pressSequentially('zcash:');
  await expect(to).toHaveValue('zcash:');
});

test('a memo goes with a shielded payment and shows in History', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  const to = page.getByLabel('Recipient address');
  const memo = page.getByLabel('Memo (optional)');
  const count = page.getByTestId('memo-count');
  const unavailable = page.getByText('This address cannot receive a memo');

  // No field until the recipient is known to take a memo.
  await expect(memo).toHaveCount(0);
  await to.fill(UA);
  await expect(count).toHaveText('0 / 512 bytes');
  await expect(memo).toHaveAccessibleDescription(/only you and the recipient can read it.*0 \/ 512 bytes/);

  // The counter counts bytes: 29 characters, but "ç", "ş" and "ü" take two each.
  await memo.fill('Fatura #4521 için\nteşekkürler');
  await expect(count).toHaveText('32 / 512 bytes');

  // Transparent and TEX recipients get a note instead of the field.
  for (const address of [T1, TEX]) {
    await to.fill(address);
    await expect(memo).toHaveCount(0);
    await expect(unavailable).toBeVisible();
  }
  await to.fill(UA);
  await expect(unavailable).toHaveCount(0);
  await expect(memo).toHaveValue('Fatura #4521 için\nteşekkürler');

  // Too long is caught before Review, on the field itself.
  await memo.fill('ş'.repeat(257));
  await expect(count).toHaveText('514 / 512 bytes');
  await page.getByLabel('Amount (ZEC)').fill('0.1');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(memo).toBeFocused();
  await expect(memo).toHaveAttribute('aria-invalid', 'true');
  await expect(memo).toHaveAccessibleDescription(/too long: at most 512 bytes/);
  await expect(page.getByRole('heading', { name: 'Confirm sending' })).toHaveCount(0);
  await memo.fill('a\u0000b');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(memo).toHaveAccessibleDescription(/NUL character/);

  // The confirm screen and the result show the memo; History shows it on the sent payment.
  await memo.fill('Fatura #4521 için\nteşekkürler');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByTestId('confirm-memo')).toHaveText('Fatura #4521 için\nteşekkürler');
  await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
  await sendButton(page).click();
  await expect(page.getByRole('heading', { name: '0.10 ZEC sent' })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('confirm-memo')).toHaveText('Fatura #4521 için\nteşekkürler');
  await page.getByRole('button', { name: 'View in history' }).click();
  await expect(page.getByTestId('history').locator('.tx-sent .tx-memo')).toHaveText('“Fatura #4521 için\nteşekkürler”');
});

test('a memo typed for a shielded address is not sent to a transparent one', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  await page.getByLabel('Recipient address').fill(UA);
  await page.getByLabel('Memo (optional)').fill('for the shielded address');
  // The fake engine, like WebZjs, refuses a memo to a transparent address.
  await review(page, T1, '0.1');
  await expect(page.getByTestId('confirm-memo')).toHaveCount(0);
  await sendButton(page).click();
  await expect(page.getByRole('heading', { name: '0.10 ZEC sent' })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'View in history' }).click();
  await expect(page.getByTestId('history').locator('.tx-sent')).toHaveCount(1);
  await expect(page.getByTestId('history').locator('.tx-sent .tx-memo')).toHaveCount(0);
});

test('a payment link fills in its memo, and only for its own recipient', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  const to = page.getByLabel('Recipient address');
  const amount = page.getByLabel('Amount (ZEC)');
  const memo = page.getByLabel('Memo (optional)');
  const amountNote = page.getByText('Amount filled in from the payment link.');
  const memoNote = page.getByText('Memo filled in from the payment link.');

  await to.fill(`zcash:${UA}?amount=0.25&memo=${linkMemo('Sipariş 7781')}&message=thanks`);
  await expect(to).toHaveValue(UA);
  await expect(amount).toHaveValue('0.25');
  await expect(memo).toHaveValue('Sipariş 7781');
  await expect(amountNote).toBeVisible();
  await expect(memoNote).toBeVisible();

  // Max replaces the link's amount, so the note no longer credits the link.
  await page.getByRole('button', { name: 'Max' }).click();
  await expect(amount).toHaveValue('1.24998');
  await expect(amountNote).toHaveCount(0);
  await expect(memoNote).toBeVisible();

  // Another link replaces what the first one filled in, and keeps what was typed.
  await amount.fill('0.3');
  await to.fill(`zcash:${UA}?memo=${linkMemo('Sipariş 9000')}`);
  await expect(amount).toHaveValue('0.3');
  await expect(memo).toHaveValue('Sipariş 9000');
  await to.fill(`zcash:${UA}?amount=0.5`);
  await expect(amount).toHaveValue('0.5');
  await expect(memo).toHaveValue('');
  await expect(memoNote).toHaveCount(0);

  // A different recipient drops the amount a link asked for someone else.
  await to.fill(T1);
  await expect(amount).toHaveValue('');
  await expect(amountNote).toHaveCount(0);

  // The memo link is paid with its memo.
  await to.fill(`zcash:${UA}?amount=0.2&memo=${linkMemo('Sipariş 7781')}`);
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByTestId('confirm-memo')).toHaveText('Sipariş 7781');
  await expect(page.getByTestId('confirm-amount')).toHaveText('0.20 ZEC');
});

test('the form only previews a payment; the confirm step replaces it and shows the payment in full', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  const preview = page.locator('.send-preview');

  // The preview follows the form, with the privacy the address type gives, and is never armed.
  await page.getByLabel('Recipient address').fill(T1);
  await page.getByLabel('Amount (ZEC)').fill('0.1');
  await expect(page.getByLabel('Recipient address')).toHaveAccessibleDescription(/Transparent · public/);
  await expect(preview).toContainText('Public payment: the amount and the recipient will be visible on chain.');
  // ZIP 317 asks more for a transparent output, and the fee is a lower bound: more notes cost more.
  await expect(preview.locator('.preview-total dd')).toHaveText('at least 0.10003 ZEC');
  await page.getByLabel('Recipient address').fill(UA);
  await page.getByLabel('Amount (ZEC)').fill('0.25');
  await expect(preview).toContainText('Unified · shielded');
  await expect(preview).toContainText('Shielded payment');
  await expect(preview.locator('.preview-total dd')).toHaveText('at least 0.25002 ZEC');
  await expect(page.getByLabel('Enter your password to confirm')).toHaveCount(0);

  // Armed, nothing about the payment can be edited any more: the form is gone.
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByLabel('Enter your password to confirm')).toBeFocused();
  await expect(page.getByLabel('Recipient address')).toHaveCount(0);
  await expect(page.getByLabel('Amount (ZEC)')).toHaveCount(0);
  await expect(page.getByText('Nothing is sent until you confirm with your password.')).toBeVisible();
  await expect(page.locator('.summary-total dd')).toHaveText('at least 0.25002 ZEC');

  // The whole address on request, in groups of four to read; its text is the address itself.
  const full = page.locator('.summary .address-groups');
  await expect(full).toBeHidden();
  await page.getByRole('button', { name: 'Show full address' }).click();
  await expect(page.getByRole('button', { name: 'Hide full address' })).toHaveAttribute('aria-expanded', 'true');
  await expect(full).toBeVisible();
  expect(await full.textContent()).toBe(UA);
});

test('send form errors are tied to their fields', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  const to = page.getByLabel('Recipient address');
  const amount = page.getByLabel('Amount (ZEC)');

  await to.fill('u1bad');
  await amount.fill('5');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(to).toBeFocused();
  await expect(to).toHaveAttribute('aria-invalid', 'true');
  await expect(to).toHaveAccessibleDescription(/not a valid Zcash address/i);
  await expect(amount).toHaveAttribute('aria-invalid', 'true');
  await expect(amount).toHaveAccessibleDescription(/does not cover/i);

  // With the address fixed, focus goes to the amount, the first field still in error.
  await to.fill(UA);
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(amount).toBeFocused();
  await expect(to).toHaveAttribute('aria-invalid', 'false');
});

test('Send explains that transparent funds must be shielded first', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  await expect(page.getByText('You also have 0.50 ZEC of transparent funds.')).toBeVisible();

  // 1.6 ZEC fits only once the 0.50 transparent is shielded.
  await page.getByLabel('Recipient address').fill(UA);
  await page.getByLabel('Amount (ZEC)').fill('1.6');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByText('Shield your transparent funds first, then send.')).toBeVisible();

  // Opened from Send, Shield keeps Send marked and returns there.
  const sendTab = navTab(page, 'Send');
  await page.getByRole('button', { name: 'Shield funds' }).click();
  await expect(page.getByRole('heading', { name: 'Shield funds' })).toBeVisible();
  await expect(sendTab).toHaveAttribute('aria-current', 'page');
  await page.getByRole('button', { name: /Back/ }).click();
  await expect(page.getByRole('heading', { name: 'Send ZEC' })).toBeFocused();
  await expect(sendTab).toHaveAttribute('aria-current', 'page');

  await page.getByRole('button', { name: 'Shield funds' }).click();
  await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
  await page.getByRole('button', { name: 'Shield', exact: true }).click();
  await expect(page.getByRole('heading', { name: '0.50 ZEC is being shielded' })).toBeVisible({ timeout: 10_000 });
  await expect(sendTab).toHaveAttribute('aria-current', 'page');
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('heading', { name: 'Send ZEC' })).toBeVisible();
  await expect(sendTab).toHaveAttribute('aria-current', 'page');
});

test('below the shielding minimum, Balance says what is needed; the button comes once it is there', async ({ page }) => {
  // Two payments, each found by the next pass (every 30 s).
  test.slow();
  await createWallet(page);
  const actions = page.locator('.hero-actions');
  await actions.getByRole('button', { name: 'Shield funds' }).click();
  await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
  await page.getByRole('button', { name: 'Shield', exact: true }).click();
  await expect(page.getByRole('heading', { name: '0.50 ZEC is being shielded' })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Close' }).click();

  // Receive says when a transparent payment shows, and what Balance can shield.
  await nav(page, 'Receive');
  await page.getByRole('button', { name: 'Show transparent address' }).click();
  await expect(page.locator('.receive-card .notice')).toContainText(
    'A payment shows on Balance once it is in a block, usually within a few minutes; shield it from there (at least 0.001 ZEC).',
  );
  const t1 = (await page.getByTestId('receive-address').textContent())!;

  await setKnobs(page, { incoming: [t1], incomingZats: 50_000 });
  await nav(page, 'Balance');
  const note = page.locator('.shield-note');
  await expect(note).toContainText(
    '0.0005 ZEC sits on a public transparent address. Shielding needs at least 0.001 ZEC there',
    { timeout: 45_000 },
  );
  await expect(actions.getByRole('button', { name: 'Shield funds' })).toHaveCount(0);

  // Exactly the minimum, which the engine shields (it pays the fee from it).
  await setKnobs(page, { incoming: [t1], incomingZats: 50_000 });
  await expect(note).toContainText('0.001 ZEC sits on a public transparent address. Shield it', { timeout: 45_000 });
  await expect(actions.getByRole('button', { name: 'Shield funds' })).toBeVisible();
});

test('Turkish amount entry uses a decimal comma', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Settings');
  await page.getByRole('button', { name: 'Türkçe' }).click();
  await nav(page, 'Gönder');

  const amount = page.getByLabel('Tutar (ZEC)');
  await expect(amount).toHaveAttribute('placeholder', '0,00');
  await page.getByRole('button', { name: 'Tümü' }).click();
  await expect(amount).toHaveValue('1,24998');

  // A lone dot is a decimal point; the echo makes that visible.
  await amount.fill('1.000');
  await expect(page.getByText('= 1,00 ZEC')).toBeVisible();

  await page.getByLabel('Alıcı adresi').fill(`zcash:${UA}?amount=1.001&memo=${linkMemo('Teşekkürler')}`);
  await expect(amount).toHaveValue('1,001');
  await expect(page.getByLabel('Not (isteğe bağlı)')).toHaveValue('Teşekkürler');
  await expect(page.getByTestId('memo-count')).toHaveText('13 / 512 bayt');
  await expect(page.getByText('Not ödeme bağlantısından dolduruldu.')).toBeVisible();
  await page.getByLabel('Alıcı adresi').fill(T1);
  await expect(page.getByText('Bu adres not alamaz')).toBeVisible();
});

test.describe('copying', () => {
  test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

  test('Copy announces the result', async ({ page }) => {
    await createWallet(page);
    await nav(page, 'Receive');
    await page.getByRole('button', { name: 'Copy' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Copied' })).toHaveCount(1);
  });
});

for (const [width, height, full] of [
  [375, 667, false],
  [390, 844, true],
] as const) {
  test(`at ${width}x${height} a may-have-been-sent warning shows above the tab bar${full ? ', with the full address open' : ''}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await createWallet(page);
    await nav(page, 'Send');
    await page.getByLabel('Recipient address').fill(UA);
    await page.getByLabel('Amount (ZEC)').fill('0.0666');
    await page.getByLabel('Memo (optional)').fill('one try only');
    await page.getByRole('button', { name: 'Review' }).click();
    if (full) await page.getByRole('button', { name: 'Show full address' }).click();
    await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
    await sendButton(page).click();
    const warning = page.getByText('may have reached the network anyway');
    await expect(warning).toBeVisible({ timeout: 10_000 });
    // In the viewport is not enough: the fixed tab bar covers the bottom of it.
    const bar = (await navBar(page).boundingBox())!;
    const box = (await warning.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(bar.y);
  });
}

test('the amount checked before signing stays on one line, and the preview inside its card', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  await page.getByLabel('Recipient address').fill(UA);
  await page.getByLabel('Amount (ZEC)').fill('0.12345678');
  /** Line boxes of each of the figure's and the unit's text (one each when nothing breaks). */
  const lines = (selector: string) =>
    page.locator(selector).evaluate((box) =>
      [...box.querySelectorAll('.figure, .unit')].map((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
      }),
    );
  for (const width of [320, 1024, 1180]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await lines('.preview-figure'), `preview at ${width}px`).toEqual([1, 1]);
    const card = (await page.locator('.send-preview').boundingBox())!;
    const unit = (await page.locator('.preview-figure .unit').boundingBox())!;
    expect(unit.x + unit.width, `preview unit inside its card at ${width}px`).toBeLessThanOrEqual(card.x + card.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `no sideways scroll at ${width}px`).toBe(width);
  }
  await page.setViewportSize({ width: 412, height: 839 });
  await page.getByRole('button', { name: 'Review' }).click();
  for (const width of [320, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await lines('[data-testid="confirm-amount"]'), `confirm amount at ${width}px`).toEqual([1, 1]);
  }
  await expect(page.getByTestId('confirm-amount')).toHaveText('0.12345678 ZEC');
});

test('a TEX address is refused on the form, before anything is built (review round 7, SPEND-2)', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  await page.getByLabel('Recipient address').fill(TEX);
  await page.getByLabel('Amount (ZEC)').fill('0.1');
  // Said as soon as the address is there, and again on Review, which goes no further.
  await expect(page.getByLabel('Recipient address')).toHaveAccessibleDescription(/cannot pay TEX addresses yet/);
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.locator('.field-error')).toHaveText(/cannot pay TEX addresses yet.*Nothing is sent/);
  await expect(page.getByRole('heading', { name: 'Confirm sending' })).toHaveCount(0);
  // A payment link to a TEX address too.
  await page.getByLabel('Recipient address').fill(`zcash:${TEX}?amount=0.1`);
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByRole('heading', { name: 'Confirm sending' })).toHaveCount(0);
});

test('a send whose broadcast failed is sent again after the next pass, then every 5 minutes (review round 7, ES-1)', async ({
  page,
}) => {
  await page.clock.install();
  await createWallet(page);
  const rebroadcasts = () =>
    page.evaluate(() => (globalThis as { __fakeEngine?: Knobs }).__fakeEngine?.rebroadcasts ?? []);

  // A send that went out: not sent again at once.
  await nav(page, 'Send');
  await review(page, UA, '0.1');
  await sendButton(page).click();
  await expect(page.getByRole('heading', { name: '0.10 ZEC sent' })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'New payment' }).click();

  // One whose broadcast failed: the wallet stored it, and the pass after the spend sends it again.
  await page.getByLabel('Recipient address').fill(UA);
  await page.getByLabel('Amount (ZEC)').fill('0.0666');
  await page.getByRole('button', { name: 'Review' }).click();
  await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
  await sendButton(page).click();
  await expect(page.getByText('Celari sends it again every few minutes until it is mined, so do not pay again')).toBeVisible({
    timeout: 10_000,
  });
  await expect.poll(rebroadcasts).toHaveLength(1);

  // Five minutes on, both unmined sends go again, once each.
  for (let i = 0; i < 6; i++) await page.clock.fastForward(60_000);
  await expect.poll(rebroadcasts).toHaveLength(3);
  const sent = await rebroadcasts();
  expect(new Set(sent).size).toBe(2);
  expect(sent.every((txid) => /^[0-9a-f]{64}$/.test(txid))).toBe(true);
});

test('a shielding the network has not mined is sent again too (review round 8, F-02)', async ({ page }) => {
  // WebZjs gives a shielding the value that arrived in the shielded pool, above 0 (as the fake
  // does now); the resend once picked only values below 0, so it never sent shieldings or
  // ZIP 318 crossings again.
  await page.clock.install();
  await createWallet(page);
  const rebroadcasts = () =>
    page.evaluate(() => (globalThis as { __fakeEngine?: Knobs }).__fakeEngine?.rebroadcasts ?? []);
  await page.getByRole('button', { name: 'Shield funds' }).click();
  await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
  await page.getByRole('button', { name: 'Shield', exact: true }).click();
  await expect(page.getByRole('heading', { name: /is being shielded/ })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Close' }).click();
  await nav(page, 'History');
  await expect(page.getByTestId('history').locator('.tx-shielded .tx-amount')).toHaveText(/^\+/);

  for (let i = 0; i < 6; i++) await page.clock.fastForward(60_000);
  await expect.poll(rebroadcasts).toHaveLength(1);
});

/** Locks, reloads to the lock screen, unlocks, and returns the sent rows of History. */
async function sentRowsAfterReload(page: Page) {
  await page.getByRole('button', { name: 'Lock' }).click();
  await expect(page.getByRole('heading', { name: 'Your wallet is locked' })).toBeVisible();
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.getByTestId('balance-total')).toBeVisible();
  await nav(page, 'History');
  return page.getByTestId('history').locator('.tx-sent');
}

test('a send is saved even when reading the wallet after it fails (review round 8, F-03)', async ({ page }) => {
  await createWallet(page);
  const warnings: string[] = [];
  page.on('console', (m) => void (m.type() === 'warning' && warnings.push(m.text())));
  // No pass saves the wallet before the reload below: only the save after the send can.
  await setKnobs(page, { afterSpend: { holdPass: true, summaryFails: true } });
  await nav(page, 'Send');
  await review(page, UA, '0.1');
  await sendButton(page).click();
  await expect(page.getByRole('heading', { name: '0.10 ZEC sent' })).toBeVisible({ timeout: 10_000 });
  expect(warnings.some((w) => w.startsWith('refresh after spend failed'))).toBe(true);
  await expect(page.getByTestId('unsaved-spend')).toHaveCount(0);

  await expect(await sentRowsAfterReload(page)).toHaveCount(1);
});

test('a send whose save fails says so on its result, until a later pass saves it (review round 8, F-03)', async ({ page }) => {
  await createWallet(page);
  await setKnobs(page, { afterSpend: { holdPass: true } });
  // The browser refuses to store the wallet database, as with a full disk.
  await page.evaluate(() => {
    const g = globalThis as { __refuseDb?: boolean };
    g.__refuseDb = true;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (key === 'db' && g.__refuseDb) throw new DOMException('injected storage failure', 'QuotaExceededError');
      return put.call(this, value, key);
    };
  });
  await nav(page, 'Send');
  await review(page, UA, '0.1');
  await sendButton(page).click();
  await expect(page.getByRole('heading', { name: '0.10 ZEC sent' })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('unsaved-spend')).toHaveText(/could not save the wallet after this transaction.*do not pay again/);

  // Storage works again and the held pass ends: it saves, and the warning goes.
  await page.evaluate(() => void ((globalThis as { __refuseDb?: boolean }).__refuseDb = false));
  await setKnobs(page, { holdPass: false });
  await expect(page.getByTestId('unsaved-spend')).toHaveCount(0, { timeout: 10_000 });
  await expect(await sentRowsAfterReload(page)).toHaveCount(1);
});

test('an earlier payment to the same address is shown, and one that changes while confirming is confirmed again', async ({ page }) => {
  await createWallet(page);
  await nav(page, 'Send');
  await review(page, UA, '0.1');
  await sendButton(page).click();
  await expect(page.getByRole('heading', { name: '0.10 ZEC sent' })).toBeVisible({ timeout: 10_000 });

  // To another address: nothing about the first payment.
  await page.getByRole('button', { name: 'New payment' }).click();
  await review(page, T1, '0.01');
  await expect(page.getByTestId('earlier-payments')).toHaveCount(0);
  await page.getByRole('button', { name: /Back/ }).click();

  // To the same address: the first payment, as History shows it (the fake's amount carries the fee).
  await review(page, UA, '0.1');
  const earlier = page.getByTestId('earlier-payments');
  await expect(earlier.locator('li')).toHaveCount(1);
  await expect(earlier).toContainText('0.10002 ZEC · Not in a block · Pending');
  await expect(page.getByTestId('earlier-changed')).toHaveCount(0);

  // The server now reports it as expired: the check before the build sees it and nothing is
  // built; the step shows the list as it is and asks for the password again.
  await setKnobs(page, { sentStatus: { [UA]: 'expired' } });
  await sendButton(page).click();
  await expect(page.getByTestId('earlier-changed')).toBeVisible();
  await expect(earlier).toContainText('Expired');
  await expect(page.getByLabel('Enter your password to confirm')).toHaveValue('');

  // Confirmed again; while it is proved, the server reports the expired payment as mined: the
  // check before the broadcast sees it, and nothing goes out.
  await setKnobs(page, { holdStage: 'proving' });
  await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
  await sendButton(page).click();
  await expect(page.locator('.stages li.current')).toContainText('Generating zero-knowledge proofs');
  await setKnobs(page, { sentStatus: { [UA]: 'confirmed' }, holdStage: undefined });
  await expect(earlier).toContainText('Confirmed');
  await expect(page.getByTestId('earlier-changed')).toBeVisible();
  await expect(page.getByLabel('Enter your password to confirm')).toHaveValue('');
  await expect(page.getByRole('heading', { name: '0.10 ZEC sent' })).toHaveCount(0);

  // Confirmed with the list as it is now: it goes out.
  await page.getByLabel('Enter your password to confirm').fill(PASSWORD);
  await sendButton(page).click();
  await expect(page.getByRole('heading', { name: '0.10 ZEC sent' })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'View in history' }).click();
  await expect(page.getByTestId('history').locator('.tx-sent')).toHaveCount(2);
});
