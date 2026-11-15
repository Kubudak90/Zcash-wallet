import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { base58check, bech32 } from '@scure/base';
import { sha256 } from '@noble/hashes/sha256';
import { describe, expect, it } from 'vitest';

import type { HistoryItem, TxStatus } from '../../src/engine/types';
import { historyFrom, type RawHistoryEntry } from '../../src/engine/webzjs-history';
import { LangProvider, translate, type Lang } from '../../src/i18n';
import { heightBefore } from '../../src/lib/birthday';
import {
  EARLIER_PAYMENTS_WINDOW_SECONDS,
  NO_EARLIER_PAYMENTS,
  RECIPIENT_TAGS_MAX,
  RECIPIENT_TAG_RE,
  earlierPayments,
  earlierPaymentsFingerprint,
  inEarlierWindow,
  paidAgo,
  recipientKey,
  recipientTag,
  recipientTagsOf,
  type EarlierPayment,
} from '../../src/lib/earlierPayments';
import { refusalText } from '../../src/lib/spendRefusal';
import { EarlierPaymentsChanged, EarlierPaymentsNotice } from '../../src/screens/EarlierPayments';
import { ENGINE_FRESH_UA, ENGINE_FULL_UA } from './helpers/controller-harness';

// Real mainnet addresses: two unified addresses of the vendored engine, a Sapling address and a
// transparent one built here with valid checksums.
const UA = ENGINE_FRESH_UA;
const UA_2 = ENGINE_FULL_UA;
const SAPLING = bech32.encode('zs', bech32.toWords(new Uint8Array(43).fill(9)), 90);
const T_ADDR = base58check(sha256).encode(new Uint8Array([0x1c, 0xb8, ...new Uint8Array(20).fill(5)]));

const NOW = Date.UTC(2026, 10, 15, 12, 0, 0);
const NOW_S = NOW / 1000;
const DAY = 86_400;
const TIP = 3_560_000;

/** A history entry of the wallet; `sent(…)` is a payment of 0.0005 ZEC to `to`. */
function tx(patch: Partial<HistoryItem>): HistoryItem {
  return {
    txid: '00'.repeat(32),
    type: 'sent',
    valueZats: -50_000n,
    feeZats: 10_000n,
    height: null,
    confirmations: 0,
    status: 'pending',
    memo: null,
    timestamp: null,
    pool: 'ironwood',
    ...patch,
  };
}

/** Mined `ageS` seconds before NOW, at the depth the target spacing gives for that age. */
const mined = (ageS: number) => {
  const height = heightBefore(TIP, ageS);
  return { status: 'confirmed' as TxStatus, height, confirmations: TIP - height + 1, timestamp: NOW_S - ageS };
};

const sent = (n: number, to: string, patch: Partial<HistoryItem> = {}) =>
  tx({ txid: n.toString(16).padStart(64, '0'), recipientTags: [recipientTag(to)], ...patch });

describe('recipientKey and recipientTag', () => {
  it('compare an address as the send form takes it: trimmed, bech32 and bech32m without case', () => {
    expect(recipientKey(`  ${UA}\n`)).toBe(UA);
    expect(recipientKey(UA.toUpperCase())).toBe(UA);
    expect(recipientKey(SAPLING.toUpperCase())).toBe(SAPLING);
    expect(recipientTag(UA.toUpperCase())).toBe(recipientTag(UA));
    expect(recipientTag(` ${SAPLING} `)).toBe(recipientTag(SAPLING));
  });

  it('keep the case of a transparent address, where base58 makes it another address', () => {
    expect(recipientKey(T_ADDR)).toBe(T_ADDR);
    const flipped = T_ADDR.slice(0, 2) + T_ADDR.slice(2).replace(/[a-z]/, (c) => c.toUpperCase());
    expect(flipped).not.toBe(T_ADDR);
    expect(recipientTag(flipped)).not.toBe(recipientTag(T_ADDR));
  });

  it('give different addresses different tags of 32 hex digits, also two of the same wallet', () => {
    const tags = [UA, UA_2, SAPLING, T_ADDR].map(recipientTag);
    expect(new Set(tags).size).toBe(4);
    for (const tag of tags) expect(tag).toMatch(RECIPIENT_TAG_RE);
  });

  it('read what an engine reports: strings only, once each, sorted, at most RECIPIENT_TAGS_MAX', () => {
    expect(recipientTagsOf(undefined)).toBeUndefined();
    expect(recipientTagsOf('u1…')).toBeUndefined();
    expect(recipientTagsOf([])).toEqual([]);
    expect(recipientTagsOf([UA, UA.toUpperCase(), ' ', 7, null, SAPLING])).toEqual([recipientTag(UA), recipientTag(SAPLING)].sort());
    const many = Array.from({ length: RECIPIENT_TAGS_MAX + 5 }, (_, i) => `${T_ADDR}${i}`);
    expect(recipientTagsOf(many)).toHaveLength(RECIPIENT_TAGS_MAX);
  });
});

describe('historyFrom: the recipients a glue reports', () => {
  const raw = (patch: Record<string, unknown>) =>
    ({
      txid: 'ab'.repeat(32),
      tx_type: 'Sent',
      value: -300_000,
      block_height: undefined,
      confirmations: 0,
      status: 'Expired',
      timestamp: undefined,
      pool: 'ironwood',
      ...patch,
    }) as unknown as RawHistoryEntry;

  it('keeps them as tags', () => {
    const [entry] = historyFrom([raw({ recipients: [UA] })]);
    expect(entry!.recipientTags).toEqual([recipientTag(UA)]);
    expect(earlierPayments([entry!], UA, NOW)).toHaveLength(1);
  });

  it('has none where the glue reports none (a WebZjs before patch 0009): nothing ever matches', () => {
    const [entry] = historyFrom([raw({})]);
    expect(entry).not.toHaveProperty('recipientTags');
    expect(earlierPayments([entry!], UA, NOW)).toEqual([]);
  });

  it('keeps an empty list where the glue names no recipient (a receipt): nothing matches', () => {
    const [entry] = historyFrom([raw({ tx_type: 'Received', value: 300_000, recipients: [] })]);
    expect(entry!.recipientTags).toEqual([]);
    expect(earlierPayments([entry!], UA, NOW)).toEqual([]);
  });
});

describe('earlierPayments', () => {
  it('lists the payments to the address, in History’s order, with what History shows', () => {
    const history = [
      sent(1, UA, { status: 'expired' }),
      sent(2, UA_2, { status: 'expired' }),
      sent(3, UA, mined(3600)),
      sent(4, SAPLING, mined(60)),
    ];
    expect(earlierPayments(history, UA, NOW)).toEqual<EarlierPayment[]>([
      { txid: history[0]!.txid, zats: 50_000n, status: 'expired', timestamp: null },
      { txid: history[2]!.txid, zats: 50_000n, status: 'confirmed', timestamp: NOW_S - 3600 },
    ]);
    expect(earlierPayments(history, ` ${UA.toUpperCase()} `, NOW)).toHaveLength(2);
    expect(earlierPayments(history, T_ADDR, NOW)).toEqual([]);
  });

  it('counts only payments: never a receipt or a shielding, nor an entry without recorded recipients', () => {
    const tag = { recipientTags: [recipientTag(UA)] };
    const history = [
      tx({ txid: '01'.repeat(32), type: 'received', valueZats: 50_000n, ...tag }),
      tx({ txid: '02'.repeat(32), type: 'shielded', valueZats: 40_000n, ...tag }),
      tx({ txid: '03'.repeat(32) }),
      tx({ txid: '04'.repeat(32), recipientTags: [] }),
    ];
    expect(earlierPayments(history, UA, NOW)).toEqual([]);
  });

  it('keeps mined payments of the last 7 days, by the clock or by their depth', () => {
    const inside = sent(1, UA, mined(6 * DAY));
    const outside = sent(2, UA, mined(8 * DAY));
    expect(earlierPayments([inside, outside], UA, NOW).map((p) => p.txid)).toEqual([inside.txid]);
    expect(EARLIER_PAYMENTS_WINDOW_SECONDS).toBe(7 * DAY);
  });

  it('keeps a payment in no block whatever its age: History has no time for it', () => {
    const history = [sent(1, UA, { status: 'expired' }), sent(2, UA, { status: 'pending' })];
    expect(earlierPayments(history, UA, NOW + 365 * DAY * 1000)).toHaveLength(2);
  });

  it('shows more, never less, with a wrong clock', () => {
    const recent = sent(1, UA, mined(2 * DAY));
    // A clock a year ahead: its block time looks old, its depth does not.
    expect(inEarlierWindow(recent, NOW + 365 * DAY * 1000)).toBe(true);
    // A clock a month behind: everything mined looks recent.
    expect(inEarlierWindow(sent(2, UA, mined(30 * DAY)), NOW - 30 * DAY * 1000)).toBe(true);
    // Mined with neither a block time nor a depth: shown.
    expect(inEarlierWindow(sent(3, UA, { status: 'confirmed', height: TIP, confirmations: 0, timestamp: null }), NOW)).toBe(true);
  });
});

describe('earlierPaymentsFingerprint', () => {
  const a: EarlierPayment = { txid: 'aa'.repeat(32), zats: 1n, status: 'expired', timestamp: null };
  const b: EarlierPayment = { txid: 'bb'.repeat(32), zats: 2n, status: 'confirmed', timestamp: NOW_S };
  const fp = earlierPaymentsFingerprint;

  it('is 64 hex digits, one for no payment too, and does not depend on the order', () => {
    expect(fp([a, b])).toMatch(/^[0-9a-f]{64}$/);
    expect(NO_EARLIER_PAYMENTS).toBe(fp([]));
    expect(NO_EARLIER_PAYMENTS).toMatch(/^[0-9a-f]{64}$/);
    expect(fp([b, a])).toBe(fp([a, b]));
    expect(fp([{ ...a, txid: a.txid.toUpperCase() }])).toBe(fp([a]));
  });

  it('changes with an entry that comes or goes, and with every change of status', () => {
    const seen = new Set([fp([]), fp([a]), fp([b]), fp([a, b])]);
    expect(seen.size).toBe(4);
    const statuses: TxStatus[] = ['expired', 'pending', 'confirmed'];
    expect(new Set(statuses.map((status) => fp([{ ...a, status }]))).size).toBe(3);
  });

  it('stays the same while a payment gains confirmations, or its time or amount reads otherwise', () => {
    const before = earlierPayments([sent(1, UA, mined(600))], UA, NOW);
    const later = earlierPayments([sent(1, UA, { ...mined(600), confirmations: 50, timestamp: NOW_S - 30 })], UA, NOW);
    expect(fp(later)).toBe(fp(before));
    const otherwise: EarlierPayment = { ...b, zats: 99n, timestamp: null };
    expect(fp([otherwise])).toBe(fp([b]));
  });
});

describe('what the confirm step says', () => {
  const render = (lang: Lang, element: ReactElement) => renderToStaticMarkup(createElement(LangProvider, { lang, children: element }));
  const items: EarlierPayment[] = [
    { txid: 'aa'.repeat(32), zats: 50_000_000n, status: 'expired', timestamp: null },
    { txid: 'bb'.repeat(32), zats: 25_000_000n, status: 'confirmed', timestamp: NOW_S - 3 * 3600 },
  ];

  it('lists each earlier payment with its amount, its age and its status, in English and Turkish', () => {
    const en = render('en', createElement(EarlierPaymentsNotice, { items, now: NOW }));
    expect(en).toContain(translate('en', 'send.earlier.title'));
    expect(en).toContain('0.50 ZEC · Not in a block · ');
    expect(en).toContain('<span class="status status-expired">Expired</span>');
    expect(en).toContain('0.25 ZEC · 3 hours ago · ');
    expect(en).toContain('<span class="status status-confirmed">Confirmed</span>');
    expect(en).toContain(translate('en', 'send.earlier.check'));

    const tr = render('tr', createElement(EarlierPaymentsNotice, { items, now: NOW }));
    expect(tr).toContain(translate('tr', 'send.earlier.title'));
    expect(tr).toContain('0,50 ZEC · Blokta değil · ');
    expect(tr).toContain('Süresi doldu');
    expect(tr).toContain('0,25 ZEC · 3 saat önce · ');
    expect(tr).toContain('Onaylandı');
    expect(tr).toContain(translate('tr', 'send.earlier.check'));
  });

  it('says nothing when there is no earlier payment', () => {
    expect(render('en', createElement(EarlierPaymentsNotice, { items: [], now: NOW }))).toBe('');
  });

  it('says that they changed, that nothing was sent and to confirm again, in English and Turkish', () => {
    const en = render('en', createElement(EarlierPaymentsChanged));
    expect(en).toContain('changed state while you were confirming');
    expect(en).toContain('Nothing was sent');
    expect(en).toContain('confirm with your password again');
    const tr = render('tr', createElement(EarlierPaymentsChanged));
    expect(tr).toContain('Sen onaylarken');
    expect(tr).toContain('Hiçbir şey gönderilmedi');
    expect(tr).toContain('şifrenle yeniden onayla');
  });

  it('says the same as the refusal, which both shells show when the confirmation got it first', () => {
    for (const lang of ['en', 'tr'] as const) {
      const text = refusalText({ reason: 'earlierPaymentsChanged' }, (k, v) => translate(lang, k, v), lang);
      expect(text).toBe(translate(lang, 'send.refused.earlierPaymentsChanged'));
      expect(text).toMatch(lang === 'tr' ? /^Hiçbir şey gönderilmedi/ : /^Nothing was sent/);
    }
  });

  it('says how long ago in the interface language', () => {
    expect(paidAgo(NOW_S - 120, NOW, 'en')).toBe('2 minutes ago');
    expect(paidAgo(NOW_S - 2 * DAY, NOW, 'en')).toBe('2 days ago');
    expect(paidAgo(NOW_S - 2 * DAY, NOW, 'tr')).toBe('2 gün önce');
    expect(paidAgo(NOW_S - 10, NOW, 'en')).toBe('1 minute ago');
    expect(paidAgo(NOW_S - 3 * 3600, NOW, 'tr')).toBe('3 saat önce');
  });
});
