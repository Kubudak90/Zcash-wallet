import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { EngineStoppedError, SpendRefusedError, type SpendRefusal } from '../../src/engine/types';
import { buildError, sendError } from '../../src/engine/webzjs-errors';
import { chainFloor, floorReachesAt } from '../../src/engine/webzjs-upgrades';
import { CHAIN_ANCHOR, NU7_ACTIVATION_HEIGHT } from '../../src/lib/birthday';
import { translate, type Lang } from '../../src/i18n';
import { fittingAmount, refusalText, resumeTime } from '../../src/lib/spendRefusal';

// What the vendored engine threw in Chromium (final review E2E-2, the production wasm with the
// form's own balance check switched off, final-e2e/logs/send-probe-2.log): plain Errors.
const MEASURED = {
  // pczt_create to u1… (the exact text of the review's finding).
  create:
    'An generic error occurred: Failed to propose the transfer (possibly insufficient balance): InsufficientFunds { available: Zatoshis(0), required: Zatoshis(50010000) }',
  // pczt_create to a TEX address of 0.001 ZEC: ZIP 317 asks 20,000 there, not the typical 10,000.
  tex: 'An generic error occurred: Failed to propose the transfer (possibly insufficient balance): InsufficientFunds { available: Zatoshis(0), required: Zatoshis(120000) }',
  shield:
    'An generic error occurred: Error when shielding: Change(InsufficientFunds { available: Zatoshis(0), required: Zatoshis(10000) })',
  // 2,000,000 zatoshis from 125 notes of 20,000, under NU8 (the engine's native tests, 2026-12-28).
  tooLarge:
    'An generic error occurred: Failed to propose the transfer (possibly insufficient balance): Proposal(TransactionTooLarge { estimated_size: 350027, limit: 320000, sapling_input_count: 0, orchard_input_count: 0, ironwood_input_count: 106 })',
  // pczt_create to a zu1 address whose expiry height or time has passed, and to one that expires
  // before the payment would (the same native tests).
  expired: [
    'Failed to create Pczt: RecipientAddressExpiry { payment_index: 0, error: HeightExpired { address_expiry: BlockHeight(3684990), chain_height: BlockHeight(3685002) } }',
    'Failed to create Pczt: RecipientAddressExpiry { payment_index: 0, error: TimeExpired { expiry_time: 1000000000 } }',
    'Failed to create Pczt: RecipientAddressExpiry { payment_index: 0, error: ExpiryHeightConflict { address_expiry: BlockHeight(3685006), transaction_expiry: BlockHeight(3685123) } }',
  ],
  // 21M ZEC: not a balance question, so no line of Celari's own.
  overflow:
    'An generic error occurred: Failed to propose the transfer (possibly insufficient balance): Change(StrategyError(Balance(Overflow)))',
};

// The send refusals as webzjs-wallet's From<Error> for JsValue builds them (round 6; MEASURED in
// Chromium by the engine round's smoke test for the last two): message, `code` and numbers.
const refusal = (message: string, props: Record<string, unknown>) => Object.assign(new Error(message), props);
const UPGRADE_PENDING = refusal(
  "UpgradePending: Network upgrade at height 3543405 in 4 blocks: no transaction is built or sent from 10 blocks before an upgrade until the upgrade's first block is mined, so that none is made for a consensus branch (0x37a5165b) it could then never be mined in. Try again after the upgrade.",
  { code: 'UpgradePending', activation_height: 3_543_405, blocks_left: 4, branch: 0x37a5165b },
);
const WRONG_BRANCH = refusal(
  'PcztWrongBranch: Refusing to send: the transaction was built for consensus branch 0x77190ad9, but the next block (3534578) is in branch 0x37a5165b (a network upgrade activated). Create the transaction again.',
  { code: 'PcztWrongBranch', pczt_branch: 0x77190ad9, network_branch: 0x37a5165b, next_height: 3_534_578 },
);
const EXPIRED = refusal(
  'PcztExpired: Refusing to send: the transaction expires at height 3000000 and the network is at 3534577, too late for it to be mined. Create the transaction again.',
  { code: 'PcztExpired', expiry_height: 3_000_000, network_tip: 3_534_577 },
);

// Audit 2026-11-14, M2 and INFO-1 (patches/webzjs/0006): the texts of webzjs-wallet error.rs.
const WALLET_TIP_AHEAD = refusal(
  "WalletTipAhead: Refusing to build: the wallet's chain tip (3600500) is above the tip the server reports (3600000). The wallet holds blocks this server does not have. Nothing was built or sent; try another server, or repair the wallet if this stays.",
  { code: 'WalletTipAhead', wallet_tip: 3_600_500, network_tip: 3_600_000 },
);
const TIP_ABOVE_CLOCK = refusal(
  "TipAboveClock: Refusing to build or send: the chain tip (the server reports 499000000, the wallet is at 3600000) is above 3604000, the highest block the chain can have reached by this device's clock. Check the device's date and time; if they are right, the server reports blocks that cannot exist yet. Nothing was sent.",
  { code: 'TipAboveClock', network_tip: 499_000_000, wallet_tip: 3_600_000, ceiling: 3_604_000 },
);
const TIP_TIME_IMPLAUSIBLE = refusal(
  "TipTimeImplausible: Refusing to build: the newest blocks the wallet scanned (up to 3600500, time 1800000500; the device's clock says 1800000600) cannot be the real chain's: 100 blocks within 99 seconds, or a block time more than two hours ahead of the clock. Check the device's date and time, or try another server. Nothing was built or sent.",
  { code: 'TipTimeImplausible', tip: 3_600_500, tip_time: 1_800_000_500, now: 1_800_000_600, blocks: 100, span_secs: 99 },
);
const EXPIRY_TOO_FAR = refusal(
  'PcztExpiryTooFar: Refusing to send: the transaction expires at height 3600621, above 3600143, the latest a transaction built now would. It was built on a chain tip far above the network\'s. Nothing was sent; create the transaction again.',
  { code: 'PcztExpiryTooFar', expiry_height: 3_600_621, max_expiry: 3_600_143 },
);
const TIP_READ_TIMEOUT = refusal(
  'TipReadTimeout: Refusing to send: the server did not report its chain tip within 15 seconds. Nothing was sent; try again, or choose another server.',
  { code: 'TipReadTimeout', seconds: 15 },
);
// Review of the M2 fix (patches/webzjs/0007): the wallet has not scanned up to its chain tip.
const TIP_NOT_SCANNED = refusal(
  'TipNotScanned: Not building yet: the wallet has scanned up to block 3600000, and the chain tip it was told is 3603000. A transaction is built only once the wallet has scanned up to its chain tip. Nothing was built or sent; wait for the sync to finish and try again. If the sync does not get there, the server is not delivering the blocks it reports: try another server.',
  { code: 'TipNotScanned', wallet_tip: 3_603_000, scanned_to: 3_600_000 },
);
// Audit 2026-11-14, M2, the conflict rule (patches/webzjs/0008): from pczt_create with the
// expiry height; from pczt_send as the wallet database's coded error, without numbers.
const earlierSendUnresolved = (blocked: 0 | 1) =>
  refusal(
    `EarlierSendUnresolved: Not building: an earlier payment of this wallet can still be mined, up to block 3546941, and this payment cannot spend any of its funds now (blocked: ${blocked}; 0: they may become spendable soon or are too few for this amount, 1: none can be spent until the chain is past that block). Without that both could be mined. Nothing was built or sent.`,
    { code: 'EarlierSendUnresolved', expiry_height: 3_546_941, blocked },
  );
const EARLIER_SEND_UNRESOLVED_STORE = refusal(
  'EarlierSendUnresolved: an earlier payment of this wallet (9268274095c7e32495e5549277115bf4d436bd745646fe7362d7efb558a4e2da), shown as expired, can still be mined up to height 3546941, and this transaction spends none of its funds, so both could be mined. Nothing was stored or sent.',
  { code: 'EarlierSendUnresolved', expiry_height: 3_546_941 },
);
const M2_REFUSALS: [Error, SpendRefusal['reason']][] = [
  [WALLET_TIP_AHEAD, 'walletTipAhead'],
  [TIP_NOT_SCANNED, 'stillSyncing'],
  [TIP_ABOVE_CLOCK, 'tipAboveClock'],
  [TIP_TIME_IMPLAUSIBLE, 'tipTimeImplausible'],
  [EXPIRY_TOO_FAR, 'expiryTooFar'],
  [TIP_READ_TIMEOUT, 'serverNotAnswering'],
];

const refusalOf = (e: unknown): SpendRefusal => {
  expect(e).toBeInstanceOf(SpendRefusedError);
  return (e as SpendRefusedError).refusal;
};

describe('buildError (pczt_create, pczt_shield)', () => {
  it('reads InsufficientFunds as the amounts in zatoshis, fee included', () => {
    const cause = new Error(MEASURED.create);
    const e = buildError(cause);
    expect(refusalOf(e)).toEqual({ reason: 'insufficientFunds', availableZats: 0n, requiredZats: 50_010_000n });
    expect((e as Error).cause).toBe(cause);
    expect(refusalOf(buildError(new Error(MEASURED.tex)))).toMatchObject({ requiredZats: 120_000n });
    expect(refusalOf(buildError(new Error(MEASURED.shield)))).toEqual({
      reason: 'insufficientFunds',
      availableZats: 0n,
      requiredZats: 10_000n,
    });
  });

  it('reads UpgradePending by its code and numbers, and by its text alone', () => {
    const upgrade = { reason: 'upgradePending', activationHeight: 3_543_405, blocksLeft: 4, upgrade: 'NU7' };
    expect(refusalOf(buildError(UPGRADE_PENDING))).toEqual(upgrade);
    // Stringified on the way (e.g. through a worker): the message keeps the code and the numbers.
    expect(refusalOf(buildError(new Error(UPGRADE_PENDING.message)))).toEqual(upgrade);
    expect(refusalOf(buildError(UPGRADE_PENDING.message))).toEqual(upgrade);
  });

  it('reads a payment of too many notes by its text, before anything is built', () => {
    const cause = new Error(MEASURED.tooLarge);
    const e = buildError(cause);
    expect(refusalOf(e)).toEqual({ reason: 'tooLarge' });
    expect((e as Error).cause).toBe(cause);
    // The amount is not what fits less a fee: no amount is offered in its place.
    expect(fittingAmount(refusalOf(e), 2_000_000n)).toBeNull();
    // After pczt_send the text promises nothing (INFO-2).
    expect(sendError(cause)).toBe(cause);
  });

  it('reads an expired address by its text, however it expired', () => {
    for (const text of MEASURED.expired) {
      expect(refusalOf(buildError(new Error(text))), text).toEqual({ reason: 'addressExpired' });
    }
  });

  it('leaves every other error as it is', () => {
    for (const e of [
      new Error(MEASURED.overflow),
      new Error('Insufficient balance'),
      new Error('InsufficientFunds'),
      new EngineStoppedError(),
      null,
      42,
    ]) {
      expect(buildError(e)).toBe(e);
    }
  });
});

// Audit 2026-11-14, M2 and INFO-1: the engine refuses to build on, or send for, a chain tip
// that the server could have run ahead of the real chain (and gives up on a server that stops
// answering). Each is raised before anything is stored or broadcast.
describe('the refusals of audit 2026-11-14, M2 and INFO-1', () => {
  it('reads each by its code, from the build and from the send', () => {
    for (const [error, reason] of M2_REFUSALS) {
      expect(refusalOf(buildError(error)), reason).toEqual({ reason });
      expect(refusalOf(sendError(error)), reason).toEqual({ reason });
      expect((buildError(error) as Error).cause).toBe(error);
      // While building nothing is broadcast: the text of a stringified error still counts.
      expect(refusalOf(buildError(new Error(error.message))), reason).toEqual({ reason });
      // After pczt_send only the code does (INFO-2).
      const textOnly = new Error(error.message);
      expect(sendError(textOnly)).toBe(textOnly);
    }
  });

  it('says in both languages that nothing was sent, and what to do', () => {
    for (const lang of ['en', 'tr'] as Lang[]) {
      const t = (key: Parameters<typeof translate>[1], vars?: Parameters<typeof translate>[2]) => translate(lang, key, vars);
      const text = (reason: SpendRefusal['reason']) => refusalText({ reason } as SpendRefusal, t, lang);
      const nothingSent = lang === 'tr' ? /^Hiçbir şey gönderilmedi/ : /^Nothing was sent/;
      const texts = M2_REFUSALS.map(([, reason]) => text(reason));
      for (const line of texts) expect(line).toMatch(nothingSent);
      expect(new Set(texts).size).toBe(texts.length);
      // The two that a wrong device clock causes say to check it.
      const clock = lang === 'tr' ? /Cihazının saatini kontrol et/ : /Check your device clock/;
      expect(text('tipAboveClock')).toMatch(clock);
      expect(text('tipTimeImplausible')).toMatch(clock);
      // A wallet that is still syncing is told so, in words an honest wallet's user can act
      // on (wait), and what to do if the sync never gets there (another server); it is not
      // told to repair anything, nor that its clock is wrong.
      const syncing = text('stillSyncing');
      expect(syncing).toMatch(lang === 'tr' ? /eşitlemeyi henüz bitirmedi/ : /has not finished syncing/);
      expect(syncing).toMatch(lang === 'tr' ? /başka bir sunucu seç/ : /choose another server/);
      expect(syncing).not.toMatch(/repair|onar|clock|saat/i);
      // The banner for a server ahead of the clock says it too, and that nothing is lost.
      expect(t('network.serverAhead')).toMatch(lang === 'tr' ? /cihazının saatini kontrol et/ : /check your device clock/);
      expect(t('network.serverAhead')).toMatch(lang === 'tr' ? /Hiçbir şey kaybolmaz/ : /Nothing is lost/);
    }
  });
});

// The conflict rule (patches/webzjs/0008): an earlier payment that was not confirmed may still be
// mined, and this one cannot spend anything of it now. From pczt_create with `blocked` (1: until
// the clock floor reaches the expiry height) and the expiry height; from pczt_send as the wallet
// database's coded error, with the expiry height only.
describe('EarlierSendUnresolved', () => {
  it('is a refusal that may pass soon unless the engine says it is blocked', () => {
    expect(refusalOf(buildError(earlierSendUnresolved(0)))).toEqual({
      reason: 'earlierSendUnresolved',
      blocked: false,
      expiryHeight: 3_546_941,
      resumesAt: null,
    });
    expect(refusalOf(buildError(earlierSendUnresolved(1)))).toEqual({
      reason: 'earlierSendUnresolved',
      blocked: true,
      expiryHeight: 3_546_941,
      resumesAt: floorReachesAt(3_546_941),
    });
    // The store's refusal (pczt_send): by its code only, never blocked (building again tells).
    expect(refusalOf(sendError(EARLIER_SEND_UNRESOLVED_STORE))).toEqual({
      reason: 'earlierSendUnresolved',
      blocked: false,
      expiryHeight: 3_546_941,
      resumesAt: null,
    });
    const textOnly = new Error(EARLIER_SEND_UNRESOLVED_STORE.message);
    expect(sendError(textOnly)).toBe(textOnly);
    // Stringified while building: still a refusal, without numbers.
    expect(refusalOf(buildError(new Error(earlierSendUnresolved(1).message)))).toEqual({
      reason: 'earlierSendUnresolved',
      blocked: false,
      expiryHeight: null,
      resumesAt: null,
    });
  });

  it('estimates when the clock floor reaches a height: the first moment chainFloor does', () => {
    for (const height of [CHAIN_ANCHOR.height + 1, NU7_ACTIVATION_HEIGHT - 1, NU7_ACTIVATION_HEIGHT, NU7_ACTIVATION_HEIGHT + 1, 3_546_941, 3_700_000]) {
      const at = floorReachesAt(height);
      expect(chainFloor(new Date(at)), `${height}`).toBeGreaterThanOrEqual(height);
      expect(chainFloor(new Date(at - 1000)), `${height}`).toBeLessThan(height);
    }
    // At or below the anchor: the anchor's time and the floor's two days of clock slack.
    expect(floorReachesAt(CHAIN_ANCHOR.height)).toBe(CHAIN_ANCHOR.time + 2 * 86_400_000);
    // After NU7, 30 s a block in the floor's terms.
    expect(floorReachesAt(3_600_001) - floorReachesAt(3_600_000)).toBe(30_000);
  });

  it('says in both languages what is happening, and until about when', () => {
    for (const lang of ['en', 'tr'] as Lang[]) {
      const t = (key: Parameters<typeof translate>[1], vars?: Parameters<typeof translate>[2]) => translate(lang, key, vars);
      const nothingSent = lang === 'tr' ? /^Hiçbir şey gönderilmedi/ : /^Nothing was sent/;
      const soon = refusalText({ reason: 'earlierSendUnresolved', blocked: false, expiryHeight: 3_546_941, resumesAt: null }, t, lang);
      expect(soon).toMatch(nothingSent);
      expect(soon).toMatch(lang === 'tr' ? /daha küçük bir tutarla/ : /smaller amount/);
      expect(soon).toMatch(lang === 'tr' ? /Birkaç dakika sonra/ : /in a few minutes/);
      // Also while the earlier payment still holds its funds (the chain below its expiry height
      // after its wait: minutes with an honest server; a server that keeps it there: another one).
      expect(soon).toMatch(lang === 'tr' ? /süresinin dolmasını/ : /that payment to expire/);
      expect(soon).toMatch(lang === 'tr' ? /başka bir sunucu seç/ : /choose another server/);

      const resumesAt = floorReachesAt(3_546_941);
      const blocked = refusalText({ reason: 'earlierSendUnresolved', blocked: true, expiryHeight: 3_546_941, resumesAt }, t, lang);
      expect(blocked).toMatch(nothingSent);
      expect(blocked).toContain(resumeTime(resumesAt, lang));
      expect(blocked).toMatch(lang === 'tr' ? /tahmini/ : /an estimate/);
      expect(blocked).not.toMatch(lang === 'tr' ? /Birkaç dakika/ : /few minutes/);
      // Blocked only where its funds were spent elsewhere; a chain that shows it as pending again
      // is the line above (`blocked` 0).
      expect(blocked).not.toMatch(lang === 'tr' ? /yeniden bekliyor/ : /pending again/);
      expect(blocked).not.toMatch(/\{when\}/);
      // Blocked without a height to estimate from: the line that may pass soon.
      expect(refusalText({ reason: 'earlierSendUnresolved', blocked: true, expiryHeight: null, resumesAt: null }, t, lang)).toBe(soon);
    }
    expect(resumeTime(Date.UTC(2026, 10, 20, 12, 0), 'en')).toMatch(/2026/);
  });
});

describe('sendError (pczt_send)', () => {
  it('reads the three refusals raised before anything is stored or broadcast', () => {
    expect(refusalOf(sendError(WRONG_BRANCH))).toEqual({ reason: 'wrongBranch' });
    expect(refusalOf(sendError(EXPIRED))).toEqual({ reason: 'expired' });
    expect(refusalOf(sendError(UPGRADE_PENDING))).toMatchObject({ reason: 'upgradePending', blocksLeft: 4 });
  });

  // Audit 2026-11-14, INFO-2: "nothing was sent" is a promise about a broadcast. The engine sets
  // `code` on every refusal it raises before it stores the transaction; words that merely start
  // like one (a node's or a server's message passed on after the broadcast, an error that lost
  // its properties) must not make that promise.
  it('reads a refusal by its code property only, never by its text', () => {
    for (const e of [
      new Error(EXPIRED.message),
      new Error(WRONG_BRANCH.message),
      new Error(UPGRADE_PENDING.message),
      EXPIRED.message,
      'PcztExpired: the node says so',
      refusal(EXPIRED.message, { code: 7 }),
      refusal(EXPIRED.message, { code: undefined, expiry_height: 3_000_000 }),
    ]) {
      expect(sendError(e)).toBe(e);
    }
    // The code alone decides, whatever the text says.
    expect(refusalOf(sendError(refusal('Failed to send', { code: 'PcztExpired' })))).toEqual({ reason: 'expired' });
    // While building nothing is broadcast, so the text still counts there (a stringified error).
    expect(refusalOf(buildError(new Error(UPGRADE_PENDING.message)))).toMatchObject({ reason: 'upgradePending' });
  });

  it('never reads another error as "nothing was sent", whatever it says', () => {
    // After these the transaction may be out (stored, then a broadcast that failed).
    for (const e of [
      new Error(MEASURED.create),
      new Error('Error: transport error'),
      new Error('Failed to send transaction: code=-26 PcztExpired'),
      new EngineStoppedError(),
    ]) {
      expect(sendError(e)).toBe(e);
    }
  });
});

describe('refusalText', () => {
  const text = (r: SpendRefusal, lang: Lang) => refusalText(r, (key, vars) => translate(lang, key, vars), lang);

  it('asks for a smaller amount, not for another try, when the payment needs too many notes', () => {
    expect(text({ reason: 'tooLarge' }, 'en')).toBe(
      'Nothing was sent: your balance is made of many small payments, and this amount needs too many of them for one transaction. Trying the same amount again will not help; send a smaller amount.',
    );
    expect(text({ reason: 'tooLarge' }, 'tr')).toMatch(/^Hiçbir şey gönderilmedi.*daha küçük bir tutar gönder\.$/);
  });

  it('asks for a new address when the one given has expired', () => {
    expect(text({ reason: 'addressExpired' }, 'en')).toBe(
      'Nothing was sent: this address has expired, or expires too soon for this payment. Ask the recipient for a new address.',
    );
    expect(text({ reason: 'addressExpired' }, 'tr')).toMatch(/^Hiçbir şey gönderilmedi.*Alıcıdan yeni bir adres iste\.$/);
  });

  it('says what the payment needs and what is spendable, in ZEC (E2E-2)', () => {
    const r = refusalOf(buildError(new Error(MEASURED.create)));
    expect(text(r, 'en')).toBe(
      'Nothing was sent: the spendable balance does not cover this payment. It needs 0.5001 ZEC including the network fee; 0.00 ZEC is spendable.',
    );
    expect(text(r, 'tr')).toBe(
      'Hiçbir şey gönderilmedi: harcanabilir bakiye bu ödemeyi karşılamıyor. Gereken (ağ ücreti dahil) 0,5001 ZEC, harcanabilir 0,00 ZEC.',
    );
    const rich = { reason: 'insufficientFunds', availableZats: 123_456_789_000n, requiredZats: 123_456_799_000n } as const;
    expect(text(rich, 'tr')).toContain('Gereken (ağ ücreti dahil) 1.234,56799 ZEC, harcanabilir 1.234,56789 ZEC.');
  });

  it('says that sending pauses around an upgrade, for about 14 minutes before NU7', () => {
    // blocks_left 4: the refused transaction targeted the wallet's tip + 1 = 3,543,401, so the
    // tip is 3,543,400 and the activation block is the fifth from now (final review V2-2).
    const r = refusalOf(buildError(UPGRADE_PENDING));
    expect(text(r, 'en')).toBe(
      'Nothing was sent. Sending pauses for about 14 minutes around a network upgrade: NU7 activates at block 3,543,405, 5 blocks from now. Try again once it is active.',
    );
    expect(text(r, 'tr')).toBe(
      'Hiçbir şey gönderilmedi. Bir ağ yükseltmesi sırasında gönderim yaklaşık 14 dakika duraklar: NU7 3.543.405 numaralı blokta, 5 blok sonra etkinleşiyor. Etkinleşince tekrar dene.',
    );
    // Tip 3,543,403 (blocks_left 1): two blocks to go, then one (blocks_left 0: the next block).
    const two = { reason: 'upgradePending', activationHeight: 3_543_405, blocksLeft: 1, upgrade: 'NU7' } as const;
    expect(text(two, 'en')).toContain('NU7 activates at block 3,543,405, 2 blocks from now.');
    expect(text(two, 'tr')).toContain('NU7 3.543.405 numaralı blokta, 2 blok sonra etkinleşiyor.');
    const next = { reason: 'upgradePending', activationHeight: 3_543_405, blocksLeft: 0, upgrade: 'NU7' } as const;
    expect(text(next, 'en')).toContain('NU7 activates with the next block (3,543,405)');
    // An upgrade after NU7: 25 s blocks.
    const later = { reason: 'upgradePending', activationHeight: 3_700_000, blocksLeft: 6, upgrade: null } as const;
    expect(text(later, 'en')).toContain('about 5 minutes around a network upgrade: the upgrade activates at block 3,700,000');
    expect(text({ ...later, activationHeight: null, blocksLeft: null }, 'tr')).toBe(
      'Hiçbir şey gönderilmedi. Bir ağ yükseltmesi sırasında gönderim yaklaşık 14 dakika duraklar. Birkaç dakika sonra tekrar dene.',
    );
  });

  it('says that nothing was sent after a refusal in pczt_send, never that it may be out', () => {
    for (const lang of ['en', 'tr'] as const) {
      for (const e of [WRONG_BRANCH, EXPIRED]) {
        const line = text(refusalOf(sendError(e)), lang);
        expect(line).toMatch(lang === 'en' ? /^Nothing was sent: / : /^Hiçbir şey gönderilmedi: /);
        expect(line).not.toMatch(/may have reached|ulaşmış olabilir/);
      }
    }
  });
});

// The matchers depend on the engine's wording; it ships in this repository (patches/webzjs/0004,
// docs/engine-port.md Decision 23), so a change there fails here first.
describe('the engine source still says what buildError and sendError match', () => {
  const patch = readFileSync(new URL('../../patches/webzjs/0004-ironwood-nu7.patch', import.meta.url), 'utf8');

  it('starts each refusal with its code and the numbers buildError reads from the text', () => {
    expect(patch).toContain('#[error("UpgradePending: Network upgrade at height {activation_height} in {blocks_left} blocks:');
    expect(patch).toContain('#[error("PcztWrongBranch: Refusing to send:');
    expect(patch).toContain('#[error("PcztExpired: Refusing to send:');
    expect(patch).toMatch(/Error::UpgradePending \{ \.\. \} => Some\("UpgradePending"\)/);
    expect(patch).toMatch(/Error::PcztWrongBranch \{ \.\. \} => Some\("PcztWrongBranch"\)/);
    expect(patch).toMatch(/Error::PcztExpired \{ \.\. \} => Some\("PcztExpired"\)/);
  });

  it("puts the proposal's error, InsufficientFunds included, into the generic error in Debug form", () => {
    expect(patch).toContain('Error::Generic(format!("Failed to propose the transfer (possibly insufficient balance): {e:?}"))');
    expect(patch).toContain('#[error("An generic error occurred: {0}")]');
  });
});

describe('fittingAmount (review round 7, SPEND-3 and ES-4)', () => {
  const funds = (availableZats: bigint, requiredZats: bigint): SpendRefusal => ({
    reason: 'insufficientFunds',
    availableZats,
    requiredZats,
  });

  it('offers the spendable balance less the fee the engine asked for', () => {
    // Measured natively: 4 Ironwood notes after a send with split change; Max (available - 10,000)
    // is refused with required 399,985,000, and available - 20,000 builds.
    expect(fittingAmount(funds(399_975_000n, 399_985_000n), 399_965_000n)).toBe(399_955_000n);
    // One 1 ZEC Orchard note: Max needs 20,000 (2 + 2 actions).
    expect(fittingAmount(funds(100_000_000n, 100_010_000n), 99_990_000n)).toBe(99_980_000n);
  });

  it('offers nothing that is not below the payment, nor for another refusal', () => {
    expect(fittingAmount(funds(10_000n, 1_000_000n), 500_000n)).toBeNull();
    expect(fittingAmount(funds(1_000_000n, 900_000n), 890_000n)).toBeNull();
    expect(fittingAmount({ reason: 'expired' }, 1n)).toBeNull();
  });
});
