import { expect, test, type Page } from '@playwright/test';

import { isShieldedOnlyUnified } from '../../src/lib/address';
import { PERMISSIONS_POLICY, STYLE_PROBE_CSP } from '../../vite.security';

/** A securitypolicyviolation event as the init script below records it. */
interface CspEvent {
  directive: string;
  blocked: string;
  disposition: string;
  source: string;
}

const PASSWORD = 'Gizli-Parola-2026';

/** A tab of the sidebar (Balance has quick actions named like some tabs). */
const nav = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Celari' }).getByRole('button', { name, exact: true }).click();

test('real engine: create a wallet, sync from the tip, lock and unlock', async ({ page }) => {
  // A wasm panic can leave a call hanging instead of rejecting, so the UI
  // alone would not show it.
  // Panics, uncaught errors and a database rebuilt instead of reopened are
  // collected, and the sync waits below stop as soon as one shows up.
  const failures: string[] = [];
  const fail = (text: string) => {
    console.log(`[browser] ${text}`);
    failures.push(text);
  };
  // A CSP violation fails the test too (audit 2026-11-14, L16a): the page's events are
  // collected below; violations in the engine's workers do not reach the document, but
  // Chrome logs them to the console. Report-only ones do not fail it: `vite preview` sends
  // style-src 'self' as Content-Security-Policy-Report-Only to measure what the enforcing
  // release would refuse (L16b, vite.security.ts STYLE_PROBE_CSP), and those are listed as
  // annotations and CI warnings instead (reviewer R10). Chrome marks them "[Report Only]"
  // (older) or "The policy is report-only" (current).
  const reportOnly: string[] = [];
  page.on('console', (msg) => {
    const text = msg.text();
    if (/panicked|rebuilding the wallet database/.test(text)) fail(text);
    else if (/\[Report Only\]|policy is report-only/.test(text)) reportOnly.push(text);
    else if (/Content Security Policy|Refused to/.test(text)) fail(text);
    else if (msg.type() === 'error') console.log(`[browser] ${text}`);
  });
  page.on('pageerror', (err) => fail(String(err)));
  // Sent to the test through a binding as they happen: an array on window would lose the
  // events from before the lock below reloads the page.
  const cspEvents: CspEvent[] = [];
  await page.exposeBinding('__celariCsp', (_source, e: CspEvent) => {
    cspEvents.push(e);
  });
  await page.addInitScript(() => {
    const send = (window as unknown as { __celariCsp: (e: CspEvent) => Promise<void> }).__celariCsp;
    document.addEventListener('securitypolicyviolation', (e) => {
      void send({
        directive: e.effectiveDirective,
        blocked: e.blockedURI,
        disposition: e.disposition,
        source: `${e.sourceFile}:${e.lineNumber}:${e.columnNumber}`,
      });
    });
  });
  /**
   * The enforced violations, which fail the test. The report-only ones (the page's events and,
   * for the workers, Chrome's console lines) become a `csp-report-only` annotation and a
   * GitHub Actions warning each: the L16b measurement, expected to stay empty, which does not
   * hold up a release while it only measures.
   */
  async function cspViolations(): Promise<CspEvent[]> {
    const all = [...cspEvents];
    // A violation in the page shows up twice, as an event and as a console line.
    const reported = [
      ...all.filter((v) => v.disposition !== 'enforce').map((e) => `event: ${JSON.stringify(e)}`),
      ...reportOnly.map((text) => `console: ${text}`),
    ];
    for (const description of reported) {
      test.info().annotations.push({ type: 'csp-report-only', description });
      console.log(`::warning title=CSP report-only (style-src 'self', audit L16b)::${description.replace(/[\r\n]+/g, ' ')}`);
    }
    console.log(`[csp] report-only violations (style-src 'self' measurement): ${reported.length}`);
    return all.filter((v) => v.disposition === 'enforce');
  }

  const status = page.getByTestId('sync-status');
  // `idle` is only set once a sync pass has resolved and the database is saved.
  async function synced(timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    let state: string | null = null;
    while (failures.length === 0 && Date.now() < deadline) {
      state = await status.getAttribute('data-sync', { timeout: 1_000 }).catch(() => null);
      if (state === 'idle') return;
      await page.waitForTimeout(1_000);
    }
    expect(failures).toEqual([]);
    expect(state, `sync state after ${timeoutMs / 1000}s`).toBe('idle');
  }

  const response = await page.goto('/');
  // The production build carries the CSP as a <meta> (vite.security.ts fails the build
  // otherwise) and `vite preview` sends it as a header too, as public/_headers does, so the
  // engine's workers run under it (review round 7, PLAT-2 and PLAT-3).
  const meta = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  expect(meta).toContain("default-src 'self'");
  expect(response?.headers()['content-security-policy']).toBe(`${meta}; frame-ancestors 'none'`);
  expect(response?.headers()['permissions-policy']).toBe(PERMISSIONS_POLICY);
  expect(response?.headers()['content-security-policy-report-only']).toBe(STYLE_PROBE_CSP);
  // Reaching the welcome screen means wasm, the thread pool and the
  // lightwalletd connection all initialised.
  await page.getByRole('button', { name: 'Create a new wallet' }).click({ timeout: 120_000 });
  await page.getByRole('button', { name: 'Reveal words' }).click();
  const words = await page.locator('[data-testid="seed-grid"] .seed-word').allTextContents();
  await page.getByLabel('I wrote the words down in order').check();
  await page.getByRole('button', { name: 'Continue' }).click();
  for (const label of await page.locator('form .field > span').allTextContents()) {
    await page.getByLabel(label, { exact: true }).fill(words[Number(label.replace('Word #', '')) - 1]!);
  }
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Password (again)').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create wallet' }).click();

  await synced(8 * 60_000);
  // "Scanned to block N · behind the network" while the engine is outdated (below).
  await expect(status).toHaveText(/^Up to date|behind the network$/);
  await expect(page.getByTestId('balance-total')).toContainText('0.00');

  // What the engine says about the rules the network runs (GetLightdInfo,
  // src/engine/lightd.ts). It must get an answer: 'unverified' means the
  // check itself fails in this build. While the engine does not support the
  // network (WebZjs at NU6.1 against NU6.3 today), the banner shows and Send
  // has no form; once the engine catches up this part no longer applies.
  const main = page.locator('.main');
  await expect(main).not.toHaveAttribute('data-network', 'checking', { timeout: 60_000 });
  const network = await main.getAttribute('data-network');
  console.log(`[network] ${network}`);
  expect(network, 'the network check got an answer').toMatch(/^(supported|outdated)$/);
  const outdated = network === 'outdated';
  if (outdated) {
    await expect(page.getByTestId('network-banner')).toContainText('Celari is behind the Zcash network');
    await expect(status).toHaveText(/^Scanned to block [\d,]+ · behind the network$/);
    await expect(page.getByTestId('balance-outdated')).toBeVisible();
    await nav(page, 'Send');
    await expect(page.getByTestId('spend-disabled')).toHaveText(
      'Sending is disabled until Celari is updated for the current Zcash network.',
    );
    await expect(page.getByLabel('Recipient address')).toHaveCount(0);
  }

  // Each opening of Receive shows a fresh unified address with shielded receivers only
  // (get_next_shielded_address); the transparent address stays the same.
  const shown = page.getByTestId('receive-address');
  async function receive(): Promise<{ shielded: string; transparent: string }> {
    await nav(page, 'Balance');
    await nav(page, 'Receive');
    await expect(shown).toHaveText(/^u1[0-9a-z]{100,}$/, { timeout: 60_000 });
    const shielded = (await shown.textContent())!;
    await page.getByRole('button', { name: 'Show transparent address' }).click();
    await expect(shown).toHaveText(/^t1[1-9A-HJ-NP-Za-km-z]{33}$/);
    return { shielded, transparent: (await shown.textContent())! };
  }
  const first = await receive();
  const second = await receive();
  for (const { shielded } of [first, second]) {
    expect(isShieldedOnlyUnified(shielded), `${shielded} has shielded receivers only`).toBe(true);
  }
  expect(second.shielded).not.toBe(first.shielded);
  expect(second.transparent).toBe(first.transparent);

  await nav(page, 'Settings');
  // A new wallet syncs from the default server, the literal in src/: no build setting can
  // replace it (audit 2026-11-14, M6; vite.security.ts buildEnvGuard).
  await expect(page.locator('input[name="server"]')).toHaveValue('https://zcash-mainnet.chainsafe.dev');
  await page.getByRole('button', { name: 'Show viewing key' }).click();
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Reveal' }).click();
  await expect(page.getByTestId('viewing-key')).toHaveText(/^uview1/);

  // The encrypted WebZjs database must survive a lock/unlock round trip.
  await page.getByRole('button', { name: 'Lock' }).click();
  // The lock screen asks the network too, before anything is unlocked.
  if (outdated) {
    await expect(page.getByTestId('network-banner')).toContainText('Celari is behind the Zcash network', { timeout: 30_000 });
  }
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await synced(5 * 60_000);
  // The addresses handed out were saved with the database: the next one is new again.
  const third = await receive();
  expect([first.shielded, second.shielded]).not.toContain(third.shielded);
  expect(third.transparent).toBe(first.transparent);
  expect(await cspViolations()).toEqual([]);
  expect(failures).toEqual([]);
});
