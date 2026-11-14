import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { expect, test as base, type Page } from '@playwright/test';

import type { FakeKnobs } from '../../src/engine/fake';
import { currentMonth } from '../../src/lib/birthday';

export { expect };
export type { Page };

/** A style attribute that style-src 'self' would refuse, as the probe below records it. */
export interface StyleAttrReport {
  /** The element that got the attribute, as `tag.class`. */
  element: string;
  source: string;
  page: string;
}

/**
 * Every spec's `test` (import it from here, not from @playwright/test). It measures what
 * style-src 'self' without 'unsafe-inline' would refuse (audit 2026-11-14, L16b): the dev
 * server sends that policy as Report-Only (CELARI_CSP_PROBE=1, playwright.config.ts), the
 * browser fires a securitypolicyviolation event for each violation, and a test fails when it
 * set a style attribute, which is what dropping 'unsafe-inline' breaks in production. Only
 * style-src-attr counts: the dev server injects CSS as <style> elements, which the
 * production build never does, and Chrome does not reliably name @vite/client as their source
 * (reviewer R10); stylesheets are measured by the real-engine smoke test against `vite
 * preview`. React's style props go through the CSSOM and are not reported.
 */
export const test = base.extend<{ cspStyleAttrProbe: void }>({
  cspStyleAttrProbe: [
    async ({ context }, use) => {
      const reports: StyleAttrReport[] = [];
      // A binding, not a window array, so reports from every page of the context and from
      // before a reload or navigation all arrive.
      await context.exposeBinding('__celariStyleAttrReport', (_source, report: StyleAttrReport) => {
        reports.push(report);
      });
      await context.addInitScript(() => {
        document.addEventListener('securitypolicyviolation', (e) => {
          if (e.effectiveDirective !== 'style-src-attr') return;
          const el = e.target instanceof Element ? e.target : null;
          const report = {
            element: el ? `${el.tagName.toLowerCase()}${el.classList.length ? `.${[...el.classList].join('.')}` : ''}` : String(e.target),
            source: `${e.sourceFile}:${e.lineNumber}:${e.columnNumber}`,
            page: location.pathname,
          };
          const send = (window as unknown as { __celariStyleAttrReport?: (r: typeof report) => Promise<void> }).__celariStyleAttrReport;
          void send?.(report);
        });
      });
      await use();
      expect(reports, "style attributes that style-src 'self' would refuse (audit L16b)").toEqual([]);
    },
    { auto: true },
  ],
});

export const PASSWORD = 'Gizli-Parola-2026';
// The fake engine's chain tip (src/engine/fake.ts), under NU6.3 (Ironwood) rules.
export const TIP = 3_533_800;
export const en = (n: number) => n.toLocaleString('en-US');
// A valid-checksum unified address (example from the WebZjs docs).
export const UA =
  'u18rakpts0de589sx9dkamcjms3apruqqax9k2s6e7zjxx9vv5kc67pks2trg9d3nrgd5acu8w8arzjjuepakjx38dyxl6ahd948w0mhdt9jxqsntan6px3ysz80s04a87pheg2mqvlzpehrgup7568nfd6ez23xd69ley7802dfvplnfn7c07vlyumcnfjul4pvv630ac336rjhjyak5';

/**
 * The wallet's navigation: the sidebar on a wide screen, the tab bar on a phone.
 * Balance has quick actions with the same names as some tabs (Send, Receive), so
 * a tab is always found inside it.
 */
export const navBar = (page: Page) => page.getByRole('navigation', { name: 'Celari' });

/** A navigation tab, by its exact name. */
export const navTab = (page: Page, name: string) => navBar(page).getByRole('button', { name, exact: true });

/** Opens a screen from the navigation. */
export async function nav(page: Page, name: string): Promise<void> {
  await navTab(page, name).click();
}

/** Goes through onboarding with a fresh phrase and waits for the first sync. */
export async function createWallet(page: Page): Promise<string[]> {
  await page.goto('/');
  await page.getByRole('button', { name: 'Create a new wallet' }).click();
  await page.getByRole('button', { name: 'Reveal words' }).click();
  const words = await page.locator('[data-testid="seed-grid"] .seed-word').allTextContents();
  expect(words).toHaveLength(24);
  await page.getByLabel('I wrote the words down in order').check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await fillVerification(page, words);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Password (again)').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create wallet' }).click();
  // "Scanned to block N · behind the network" when the engine is outdated.
  await expect(page.getByTestId('sync-status')).toHaveText(/^Up to date|behind the network$/, { timeout: 20_000 });
  return words;
}

export async function fillVerification(page: Page, words: string[]): Promise<void> {
  for (const label of await page.locator('form .field > span').allTextContents()) {
    const n = Number(label.replace('Word #', ''));
    await page.getByLabel(label, { exact: true }).fill(words[n - 1]!);
  }
}

/**
 * Restores a seed wallet from this month's start and returns its birthday.
 * Its first pass is a catch-up of thousands of blocks, like a real restore.
 */
export function restoreFromThisMonth(page: Page, lang: 'en' | 'tr' = 'en'): Promise<number> {
  // The local month, as the app checks it: the UTC one is a month ahead west of UTC at a month's end.
  return restoreFrom(page, currentMonth(), lang);
}

/** Restores a seed wallet from the start of `month` ('YYYY-MM') and returns its birthday. */
export async function restoreFrom(page: Page, month: string, lang: 'en' | 'tr' = 'en'): Promise<number> {
  const s =
    lang === 'en'
      ? { restore: 'Restore an existing wallet', next: 'Continue', month: 'Month', start: /Sync will start at block/ }
      : { restore: 'Var olan cüzdanı geri yükle', next: 'Devam', month: 'Ay', start: /bloktan başlayacak/ };
  const pw =
    lang === 'en'
      ? { first: 'Password', again: 'Password (again)', submit: 'Create wallet' }
      : { first: 'Şifre', again: 'Şifre (tekrar)', submit: 'Cüzdanı oluştur' };

  await page.goto('/');
  if (lang === 'tr') await page.getByRole('button', { name: 'Türkçe' }).click();
  await page.getByRole('button', { name: s.restore }).click();
  await page.getByRole('textbox').fill(generateMnemonic(wordlist, 256));
  await page.getByRole('button', { name: s.next }).click();
  await page.getByLabel(s.month, { exact: true }).fill(month);
  await page.getByRole('button', { name: s.next }).click();
  const start = await page.getByText(s.start).textContent();
  await page.getByLabel(pw.first, { exact: true }).fill(PASSWORD);
  await page.getByLabel(pw.again).fill(PASSWORD);
  await page.getByRole('button', { name: pw.submit }).click();
  return Number(start!.replace(/\D/g, ''));
}

/**
 * The engine Celari shipped before the port, which stopped at NU6.1: it cannot see Ironwood and
 * answers a summary before its first pass. Combine with networkOutdated / localOutdated.
 */
export const OLD_ENGINE: FakeKnobs = { ironwood: false, summaryBeforePass: true };

/** Switches on behaviour of the fake engine that its defaults (the ported WebZjs) do not show; applies again after every reload. */
export async function fakeEngine(page: Page, knobs: FakeKnobs): Promise<void> {
  await page.addInitScript((k) => {
    (window as unknown as { __fakeEngine: typeof k }).__fakeEngine = k;
  }, knobs);
}

/** Changes the fake engine's knobs in the running page. */
export async function setKnobs(page: Page, patch: FakeKnobs): Promise<void> {
  await page.evaluate((p) => {
    const w = window as unknown as { __fakeEngine?: FakeKnobs };
    w.__fakeEngine = { ...w.__fakeEngine, ...p };
  }, patch);
}

/** Puts the tab in the background (or back), as far as the page can tell. */
export async function setHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

/** The page's window once installContrast has run. */
export type ContrastWindow = Window & {
  /** WCAG contrast of an element's colour property against what is behind it. */
  contrastOf(el: Element, prop?: string, pseudo?: string): number;
};

/** Page init script (page.addInitScript) that defines window.contrastOf. */
export function installContrast(): void {
  // rgb()/rgba() use 0-255; color(srgb ...), which color-mix() computes to, uses 0-1.
  const parse = (c: string): number[] => {
    const n = (c.match(/[\d.]+/g) ?? []).map(Number);
    const k = c.startsWith('color(') ? 255 : 1;
    return [n[0]! * k, n[1]! * k, n[2]! * k, n[3] ?? 1];
  };
  const over = ([r, g, b, a]: number[], under: number[]) => [
    r! * a! + under[0]! * (1 - a!),
    g! * a! + under[1]! * (1 - a!),
    b! * a! + under[2]! * (1 - a!),
  ];
  // Composites the element's and its ancestors' background colours over white.
  const backdrop = (el: Element | null) => {
    const layers: number[][] = [];
    for (let e = el; e; e = e.parentElement) layers.push(parse(getComputedStyle(e).backgroundColor));
    return layers.reverse().reduce((under, layer) => over(layer, under), [255, 255, 255]);
  };
  const luminance = (rgb: number[]) => {
    const [r, g, b] = rgb.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  (window as unknown as ContrastWindow).contrastOf = (el, prop = 'color', pseudo) => {
    // Text and pseudo-element marks sit on the element; borders and outlines on what is around it.
    const bg = backdrop(prop === 'color' || pseudo ? el : el.parentElement);
    const fg = over(parse(getComputedStyle(el, pseudo).getPropertyValue(prop)), bg);
    const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
    return (hi! + 0.05) / (lo! + 0.05);
  };
}

/** What Celari's IndexedDB store holds under `key` (undefined when nothing is stored). */
export function storedEntry(page: Page, key: string): Promise<unknown> {
  return page.evaluate(
    (k) =>
      new Promise<unknown>((resolve, reject) => {
        const open = indexedDB.open('celari');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const get = open.result.transaction('kv', 'readonly').objectStore('kv').get(k);
          get.onsuccess = () => {
            open.result.close();
            resolve(get.result);
          };
          get.onerror = () => reject(get.error);
        };
      }),
    key,
  );
}

/** Writes `value` under `key` in Celari's IndexedDB store, as another tab or an older build would have. */
export function putStoredEntry(page: Page, key: string, value: unknown): Promise<void> {
  return page.evaluate(
    ([k, v]) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('celari');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction('kv', 'readwrite');
          tx.objectStore('kv').put(v, k as string);
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    [key, value] as const,
  );
}

/** Saves another server in Settings (with its trust confirmation); the page then reloads to the lock screen. */
export async function saveServer(page: Page, url: string): Promise<void> {
  await nav(page, 'Settings');
  await page.getByLabel('Server (lightwalletd gRPC-web proxy)').fill(url);
  await page.getByRole('button', { name: 'Save and restart', exact: true }).click();
  await page.getByRole('button', { name: 'I trust this server, save and restart' }).click();
  await expect(page.getByRole('heading', { name: 'Your wallet is locked' })).toBeVisible();
}
