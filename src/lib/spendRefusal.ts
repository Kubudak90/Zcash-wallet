// The line Send and Shield show when the engine refused a spend (SpendRefusedError).
// Kept pure, so the texts can be unit-tested in both languages.

import type { SpendRefusal } from '../engine/types';
import type { Lang, Translate } from '../i18n';
import { NU7_ACTIVATION_HEIGHT } from './birthday';
import { formatZec } from './zec';

/** Blocks without sends around an upgrade: the last 10 before it and its first one (docs/engine-port.md, Decision 7). */
const UPGRADE_PAUSE_BLOCKS = 11;

/**
 * For a payment of `zats` the engine refused for funds: the amount that fits instead, the
 * spendable balance less the fee the engine asked for this payment, or null if there is none
 * below `zats` (review round 7, SPEND-3 and ES-4). The fee grows with every note spent or
 * created (ZIP 317), so Max (the balance less the typical fee) is refused once the wallet holds
 * three notes or more; a Max payment has no change, so requiredZats - zats is then exactly the
 * fee of spending every note, and the amount returned builds. The user confirms it again.
 */
export function fittingAmount(refusal: SpendRefusal, zats: bigint): bigint | null {
  if (refusal.reason !== 'insufficientFunds') return null;
  const fit = refusal.availableZats - (refusal.requiredZats - zats);
  return fit > 0n && fit < zats ? fit : null;
}

/** When payments should work again after an `earlierSendUnresolved` refusal: date and time, in the device's time zone. */
export function resumeTime(ms: number, lang: Lang): string {
  return new Intl.DateTimeFormat(lang === 'tr' ? 'tr-TR' : 'en-GB', { dateStyle: 'long', timeStyle: 'short' }).format(new Date(ms));
}

/** The line that says why the engine refused a spend; each one says that nothing was sent. */
export function refusalText(refusal: SpendRefusal, t: Translate, lang: Lang): string {
  const n = (x: number) => x.toLocaleString(lang === 'tr' ? 'tr-TR' : 'en-US');
  switch (refusal.reason) {
    case 'insufficientFunds':
      return t('send.refused.funds', {
        required: formatZec(refusal.requiredZats, { locale: lang }),
        available: formatZec(refusal.availableZats, { locale: lang }),
      });
    case 'tooLarge':
      return t('send.refused.tooLarge');
    case 'addressExpired':
      return t('send.refused.addressExpired');
    case 'upgradePending': {
      const { activationHeight: height, blocksLeft: blocks } = refusal;
      // Blocks are 75 s apart before NU7, 25 s from it on.
      const seconds = UPGRADE_PAUSE_BLOCKS * (height !== null && height > NU7_ACTIVATION_HEIGHT ? 25 : 75);
      const vars = { minutes: Math.round(seconds / 60), upgrade: refusal.upgrade ?? t('send.refused.theUpgrade') };
      if (height === null || blocks === null) return t('send.refused.upgradeSoon', vars);
      // blocksLeft counts from the height the refused transaction targeted, the wallet's tip + 1:
      // the activation block is blocksLeft + 1 blocks from now (0: the next block).
      if (blocks === 0) return t('send.refused.upgradeNext', { ...vars, height: n(height) });
      return t('send.refused.upgrade', { ...vars, height: n(height), blocks: n(blocks + 1) });
    }
    case 'wrongBranch':
      return t('send.refused.wrongBranch');
    case 'expired':
      return t('send.refused.expired');
    case 'walletTipAhead':
      return t('send.refused.walletTipAhead');
    case 'stillSyncing':
      return t('send.refused.stillSyncing');
    case 'tipAboveClock':
      return t('send.refused.tipAboveClock');
    case 'tipTimeImplausible':
      return t('send.refused.tipTimeImplausible');
    case 'expiryTooFar':
      return t('send.refused.expiryTooFar');
    case 'serverNotAnswering':
      return t('send.refused.serverNotAnswering');
    case 'earlierSendUnresolved':
      if (refusal.blocked && refusal.resumesAt !== null) {
        return t('send.refused.earlierSendBlocked', { when: resumeTime(refusal.resumesAt, lang) });
      }
      return t('send.refused.earlierSendUnresolved');
    case 'earlierPaymentsChanged':
      return t('send.refused.earlierPaymentsChanged');
  }
}

