// The one-time notice shown when an unlock upgrades a version 1 vault (audit 2026-11-14, M1.3).

/**
 * The day app.celariwallet.com first wrote version 2 vaults and upgraded version 1 vaults on
 * unlock: review round 8 (64a379a), released on 31 October 2026 (docs/engine-port.md). A vault
 * that is still version 1 belongs to a wallet created on or before that day and not opened in
 * this browser since; one that turns up after the wallet was opened later was put there by
 * someone. "On or before": the release went out during that day, so a wallet created on it
 * before the deploy is an honest version 1 vault too, and the notice (upgrade.vaultV1 in en and
 * tr) says "on or before {date}" so that it is true for its owner as well. The day stays the
 * constant: the notice names a day, not an hour.
 */
export const VAULT_V2_SINCE = '2026-10-31';

/** VAULT_V2_SINCE as a date in `lang` (UTC, so every time zone names the same day). */
export function vaultV2Since(lang: 'en' | 'tr'): string {
  return new Intl.DateTimeFormat(lang === 'tr' ? 'tr-TR' : 'en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(
    new Date(`${VAULT_V2_SINCE}T00:00:00Z`),
  );
}
