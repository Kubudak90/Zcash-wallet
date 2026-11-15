// The wallet's own earlier payments to the address a payment is about to go to, which the confirm
// step shows, and the fingerprint of what it showed, which the wallet's core derives again from
// the history right before the payment is built and right before it is broadcast
// (state/controller.ts send). This is the app's cover for what the engine's conflict rule leaves
// open (engine/zcash_client_memory/src/earlier_sends.rs, "What it does not cover"): whether a
// send is mined is the server's word, and a payment shown as expired that the server reports as
// mined just as the user pays the same recipient again is not followed by the rule. Shown, and
// not allowed to change under the user's hands, it is seen before a second payment goes out.
//
// Pure, and nothing here is stored: both shells and their cores derive the same list from the
// history the engine already keeps.

import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

import type { HistoryItem, TxStatus } from '../engine/types';
import type { Lang } from '../i18n';
import { checkAddress } from './address';
import { heightBefore } from './birthday';

/** How far back a mined payment counts as an earlier payment: 7 days. */
export const EARLIER_PAYMENTS_WINDOW_SECONDS = 7 * 24 * 60 * 60;

/** The most recipient tags one history entry keeps (HistoryItem.recipientTags); a payment of this wallet has one. */
export const RECIPIENT_TAGS_MAX = 16;

/** A recipient tag: 32 lower-case hex digits (recipientTag). */
export const RECIPIENT_TAG_RE = /^[0-9a-f]{32}$/;

const encoder = new TextEncoder();

/**
 * The form of an address two recipients are compared in: the text the send form takes
 * (trimmed, as Send drafts it and the engine is given it), lower-cased where the encoding is
 * bech32 or bech32m (unified, Sapling, TEX addresses). Those are case-insensitive and may be
 * written in capitals (a QR code's alphanumeric mode), and the engine records the lower-case
 * encoding of the address it paid. (The WebZjs engine does not parse a unified or Sapling address
 * in capitals: such a payment is refused before anything is built, so none is recorded;
 * patches/webzjs/0009.) A transparent address is base58, where case matters: as it is.
 */
export function recipientKey(address: string): string {
  const trimmed = address.trim();
  const check = checkAddress(trimmed);
  return check.ok && check.kind !== 'transparent' ? trimmed.toLowerCase() : trimmed;
}

/**
 * What a history entry keeps of a recipient address and what the confirm step compares: the
 * first 128 bits of SHA-256 over recipientKey(address). Equal tags mean equal addresses in that
 * form; the tag has a fixed size whatever the address's length, and names no address by itself.
 */
export function recipientTag(address: string): string {
  return bytesToHex(sha256(encoder.encode(`celari-recipient\n${recipientKey(address)}`))).slice(0, 32);
}

/**
 * The tags of the recipient addresses an engine reports for one history entry: each one that is
 * a non-empty string, without repeats, in order, at most RECIPIENT_TAGS_MAX. undefined when the
 * engine reports none (not an array): the entry then says nothing about its recipients.
 */
export function recipientTagsOf(addresses: unknown): string[] | undefined {
  if (!Array.isArray(addresses)) return undefined;
  const tags = new Set<string>();
  for (const a of addresses) if (typeof a === 'string' && a.trim() !== '') tags.add(recipientTag(a));
  return [...tags].sort().slice(0, RECIPIENT_TAGS_MAX);
}

/** One earlier payment, as the confirm step shows it. */
export interface EarlierPayment {
  txid: string;
  /** The amount History shows for it, without the sign. */
  zats: bigint;
  /** Its status as History shows it (the engine's: confirmed, pending or expired). */
  status: TxStatus;
  /** Its block's time (seconds since the epoch) once mined; null while it is in no block. */
  timestamp: number | null;
}

/**
 * Whether a history entry is recent enough to show at `nowMs`. A payment in no block (pending or
 * expired) always is: History has no time for it, and it is the kind whose state can still
 * change. A mined one is when its block's time is within the window by the device's clock, or
 * when its depth (its confirmations) is within the window's worth of blocks: a clock that is
 * ahead does not hide a recent payment, and one that is behind shows more. One whose time and
 * depth are both unknown is shown.
 */
export function inEarlierWindow(tx: HistoryItem, nowMs: number): boolean {
  if (tx.height === null) return true;
  if (tx.timestamp !== null && tx.timestamp * 1000 >= nowMs - EARLIER_PAYMENTS_WINDOW_SECONDS * 1000) return true;
  if (tx.confirmations > 0) return tx.height >= heightBefore(tx.height + tx.confirmations - 1, EARLIER_PAYMENTS_WINDOW_SECONDS);
  return tx.timestamp === null;
}

/**
 * The wallet's payments to `to` that the confirm step shows, in History's order: entries of type
 * 'sent' whose recorded recipients (HistoryItem.recipientTags) include `to` in recipientKey's form
 * and that are in the window (inEarlierWindow). An entry the engine names no recipient for never
 * matches, nor does another address of the same person.
 */
export function earlierPayments(history: readonly HistoryItem[], to: string, nowMs: number): EarlierPayment[] {
  const tag = recipientTag(to);
  return history
    .filter((tx) => tx.type === 'sent' && tx.recipientTags?.includes(tag) === true && inEarlierWindow(tx, nowMs))
    .map((tx) => ({
      txid: tx.txid,
      zats: tx.valueZats < 0n ? -tx.valueZats : tx.valueZats,
      status: tx.status,
      timestamp: tx.timestamp,
    }));
}

/**
 * The fingerprint of a list of earlier payments: 64 lower-case hex digits, SHA-256 over each
 * entry's txid and status, sorted. It changes with an entry that comes or goes and with any
 * status change (expired to pending or confirmed above all); the order, the amounts, the times
 * and the confirmation count are not in it, so a payment that only gains confirmations leaves it
 * as it was. An empty list has one too: the core compares it like any other.
 */
export function earlierPaymentsFingerprint(items: readonly Pick<EarlierPayment, 'txid' | 'status'>[]): string {
  const lines = items.map((p) => `${p.txid.toLowerCase()} ${p.status}`).sort();
  return bytesToHex(sha256(encoder.encode(['celari-earlier-payments-v1', ...lines].join('\n'))));
}

/** The fingerprint of no earlier payment. */
export const NO_EARLIER_PAYMENTS = earlierPaymentsFingerprint([]);

/**
 * "3 hours ago", "2 gün önce": how long ago a block's time (seconds since the epoch) was at
 * `nowMs`, in whole minutes (at least one), hours or days. A time ahead of the clock reads "in …".
 */
export function paidAgo(timestamp: number, nowMs: number, lang: Lang): string {
  const fmt = new Intl.RelativeTimeFormat(lang === 'tr' ? 'tr-TR' : 'en-GB', { numeric: 'always' });
  const seconds = timestamp - nowMs / 1000;
  const abs = Math.abs(seconds);
  if (abs < 3600) return fmt.format(Math.round(seconds / 60) || -1, 'minute');
  if (abs < 86_400) return fmt.format(Math.round(seconds / 3600), 'hour');
  return fmt.format(Math.round(seconds / 86_400), 'day');
}
