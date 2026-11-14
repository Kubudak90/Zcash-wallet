import { expect, test } from './helpers';

// The style-src 'self' measurement itself (audit 2026-11-14, L16b; helpers.ts). If the dev
// server stopped sending the Report-Only policy (a reused server started without
// CELARI_CSP_PROBE=1, say) or the fixture stopped listening, every other spec would pass
// without measuring anything; the first test here would then pass and turn the suite red.

test('a style attribute fails the test that set it', async ({ page }) => {
  test.fail(true, 'the probe must fail a test that sets a style attribute');
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Create a new wallet' })).toBeVisible();
  await page.evaluate(() => document.body.setAttribute('style', 'color: red'));
  // Reports arrive as events, then through the binding.
  await page.waitForTimeout(500);
});

test('styles set through the CSSOM, as React does, are not reported', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Create a new wallet' })).toBeVisible();
  await page.evaluate(() => {
    document.body.style.color = 'red';
    document.body.style.removeProperty('color');
  });
  await page.waitForTimeout(500);
});
