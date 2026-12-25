// What WebzjsEngine.open() reads from a wallet it has just opened, kept apart from the wasm
// imports so it can be unit-tested (tests/unit/webzjs-open.test.ts).

import { EngineStoppedError } from './types';

/** The part of WebZjs's WalletSummary that open() reads. */
export interface OpenedSummary {
  account_balances: unknown;
  free?(): void;
}

/**
 * The first account of the opened wallet's summary, or null when there is none: no summary
 * before a pass has set the chain tip (zcash_client_sqlite's rule), or a summary the engine
 * cannot compute. The second used to fail the whole open, so a wallet whose stored amounts
 * overflow the balance (impossible values a server sent) could not be opened at all; the
 * controller now takes the account from the metadata, opens it without balances and saves
 * nothing it cannot summarise (audit 2026-11-14, M3). A stopped engine is passed on.
 */
export async function accountFromSummary(read: () => Promise<OpenedSummary | null | undefined>): Promise<number | null> {
  let summary: OpenedSummary | null | undefined;
  try {
    summary = await read();
  } catch (e) {
    if (e instanceof EngineStoppedError) throw e;
    console.warn('the wallet summary could not be computed; the account is taken from the metadata', e);
    return null;
  }
  if (!summary) return null;
  try {
    const balances = summary.account_balances;
    const first: unknown = Array.isArray(balances) ? balances[0] : undefined;
    const id: unknown = Array.isArray(first) ? first[0] : undefined;
    return typeof id === 'number' ? id : null;
  } finally {
    summary.free?.();
  }
}
