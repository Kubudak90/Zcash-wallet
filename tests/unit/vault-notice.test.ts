import { describe, expect, it } from 'vitest';

import { translate } from '../../src/i18n';
import { VAULT_V2_SINCE, vaultV2Since } from '../../src/lib/vaultNotice';

// Audit 2026-11-14, M1.3: the version 1 notice names the day round 8 (64a379a) was released.
describe('the version 1 vault notice date', () => {
  it('is the round 8 release day', () => {
    expect(VAULT_V2_SINCE).toBe('2026-10-31');
    expect(Number.isNaN(Date.parse(VAULT_V2_SINCE))).toBe(false);
  });

  it('reads as that day in both languages', () => {
    expect(vaultV2Since('en')).toBe('31 October 2026');
    expect(vaultV2Since('tr')).toBe('31 Ekim 2026');
  });

  // Review of the fix: round 8 went out during that day, so a wallet created on it before the
  // deploy is an honest version 1 vault too. The notice must be true for its owner as well.
  it.each([
    ['en', 'upgrade.vaultV1', 'was created with Celari on or before 31 October 2026 and has not been opened since'],
    ['en', 'upgrade.vaultV1View', 'was added to Celari on or before 31 October 2026 and has not been opened since'],
    ['tr', 'upgrade.vaultV1', '31 Ekim 2026 tarihinde ya da daha önce Celari ile oluşturulduysa'],
    ['tr', 'upgrade.vaultV1View', '31 Ekim 2026 tarihinde ya da daha önce Celari’ye eklendiyse'],
  ] as const)('%s %s counts the release day itself as before the change', (lang, key, phrase) => {
    const text = translate(lang, key, { date: vaultV2Since(lang) });
    expect(text).toContain(phrase);
    // Opening it later is still what upgrades it: the warning half keeps "after".
    expect(text).toContain(lang === 'en' ? 'after 31 October 2026' : '31 Ekim 2026 sonrasında');
    expect(text).not.toMatch(/\{\w+\}/);
  });
});
