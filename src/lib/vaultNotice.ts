// The one-time notice shown when an unlock upgrades a version 1 vault (audit 2026-11-14, M1.3).

/**
 * The day app.celariwallet.com first wrote version 2 vaults and upgraded version 1 vaults on
 * unlock: review round 8 (64a379a), released on 31 October 2026 (docs/engine-port.md). A vault
 * that is still version 1 belongs to a wallet created before that day and not opened in this
 * browser since; one that turns up after the wallet was opened later was put there by someone.
 */
export const VAULT_V2_SINCE = '2026-10-31';

/** VAULT_V2_SINCE as a date in `lang` (UTC, so every time zone names the same day). */
export function vaultV2Since(lang: 'en' | 'tr'): string {
  return new Intl.DateTimeFormat(lang === 'tr' ? 'tr-TR' : 'en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(
    new Date(`${VAULT_V2_SINCE}T00:00:00Z`),
  );
}
