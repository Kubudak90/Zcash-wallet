import { Notice } from '../components/ui';
import { useI18n } from '../i18n';
import { paidAgo, type EarlierPayment } from '../lib/earlierPayments';
import { formatZec } from '../lib/zec';

/**
 * The confirm step's list of the wallet's earlier payments to the same address
 * (lib/earlierPayments.ts): each one's amount, how long ago its block was ("Not in a block"
 * while it is in none) and its status as History shows it. Information only: it never holds
 * the payment up by itself. Nothing when there is none. The real amounts show, as everywhere
 * a spend is confirmed (useHideBalances).
 */
export function EarlierPaymentsNotice({ items, now }: { items: readonly EarlierPayment[]; now: number }) {
  const { t, lang } = useI18n();
  if (items.length === 0) return null;
  return (
    <Notice tone="warn">
      <strong>{t('send.earlier.title')}</strong>
      <ul className="plain earlier-payments" data-testid="earlier-payments">
        {items.map((p) => (
          <li key={p.txid}>
            {formatZec(p.zats, { locale: lang })} ZEC · {p.timestamp === null ? t('history.undated') : paidAgo(p.timestamp, now, lang)}
            {' · '}
            <span className={`status status-${p.status}`}>{t(`history.status.${p.status}`)}</span>
          </li>
        ))}
      </ul>
      <p>{t('send.earlier.check')}</p>
    </Notice>
  );
}

/**
 * Said next to the password once the earlier payments changed while the user was confirming
 * (the list shows them as they are now, and the password has to be given again): nothing was sent.
 */
export function EarlierPaymentsChanged() {
  const { t } = useI18n();
  return (
    <Notice tone="warn">
      <p data-testid="earlier-changed">{t('send.earlier.changed')}</p>
    </Notice>
  );
}
