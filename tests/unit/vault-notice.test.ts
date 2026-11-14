import { describe, expect, it } from 'vitest';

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
});
