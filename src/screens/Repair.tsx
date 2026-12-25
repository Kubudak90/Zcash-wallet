import { useEffect, useId, useRef, useState, type FormEvent } from 'react';

import { ErrorDetails, Notice, Spinner } from '../components/ui';
import { useI18n, type Lang, type MessageKey } from '../i18n';
import { shownBirthday } from '../lib/birthday';
import type { RepairReason } from '../lib/repair';
import { useController, useWallet } from '../state/wallet';

// The opt-in repair rescan in the open wallet (audit 2026-11-14, REPAIR): the offer the
// controller raises, its confirmation, and the notice of the rescan that follows. Nothing here
// runs a repair but the confirm button.

const OFFER: Record<RepairReason, MessageKey> = {
  conflict: 'repair.offer.conflict',
  range: 'repair.offer.range',
  summary: 'repair.offer.summary',
  stuck: 'repair.offer.stuck',
};

const height = (n: number, lang: Lang) => n.toLocaleString(lang === 'tr' ? 'tr-TR' : 'en-US');

/**
 * On every screen of the open wallet: the repair offer with its confirmation, and, once the
 * wallet was repaired, that it is being scanned again. Renders nothing for a wallet with no
 * problem. `onOpenSettings`: a stuck sync is first sent to try another server.
 */
export function RepairNotice({ onOpenSettings }: { onOpenSettings: () => void }) {
  const { t, lang } = useI18n();
  const controller = useController();
  const { repairOffer, repairRescan, repairing, dataProblem, meta, spending, settings, sync } = useWallet();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<unknown>(null);
  /** Where focus goes once the confirmation is gone: back to its button, or to the rescan notice. */
  const [focusNext, setFocusNext] = useState<'opener' | 'rescan' | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const rescan = useRef<HTMLParagraphElement>(null);
  const titleId = useId();
  const view = meta?.kind === 'view';
  // A stopped engine repairs nothing; its own notice offers the reload.
  const offer = sync.status === 'stopped' ? null : repairOffer;
  const open = confirming && offer !== null;

  // The confirmation takes the place of the button that opened it, which had focus: its
  // heading takes it, so a screen reader starts at what is being asked.
  useEffect(() => {
    if (open) title.current?.focus();
  }, [open]);

  // And when it goes, focus must not fall to <body>.
  useEffect(() => {
    if (focusNext === null || open) return;
    (focusNext === 'rescan' ? rescan.current : opener.current)?.focus();
    setFocusNext(null);
  }, [focusNext, open]);

  function close() {
    setConfirming(false);
    setError(null);
    setFocusNext('opener');
  }

  async function confirm(e: FormEvent) {
    e.preventDefault();
    if (repairing || spending) return;
    setError(null);
    try {
      await controller.repairWallet();
      setConfirming(false);
      setFocusNext('rescan');
    } catch (err) {
      // Nothing was changed (repairWallet); the panel stays, with what went wrong.
      setError(err);
    }
  }

  const birthday = meta ? shownBirthday(meta.birthday) : null;
  const from = birthday === null ? '' : height(birthday, lang);
  const rescanFrom = repairRescan?.rescanFrom ?? birthday;
  return (
    <>
      {/* The wallet was repaired: this stands until a saved pass of the rescan reaches the tip. */}
      {repairRescan && (
        <Notice tone="info">
          <p data-testid="repair-rescan" tabIndex={-1} ref={rescan}>
            {t(view ? 'repair.rescanningView' : 'repair.rescanning', {
              height: rescanFrom === null ? '' : height(rescanFrom, lang),
              minutes: settings.autoLockMinutes,
            })}
          </p>
        </Notice>
      )}
      {offer && (
        <Notice tone="warn">
          {/* A summary that fails is the data problem Main names (audit 2026-11-14, M3): the same notice, with a way on. */}
          <div data-testid={dataProblem ? 'data-problem' : undefined}>
            <p data-testid="repair-offer" data-reason={offer.reason}>
              {t(OFFER[offer.reason])}
            </p>
          </div>
          <ErrorDetails error={offer.detail} />
          {!open && (
            <div className="repair-actions">
              {offer.reason !== 'summary' && (
                <button type="button" className="secondary" onClick={onOpenSettings}>
                  {t('repair.openSettings')}
                </button>
              )}
              <button type="button" className="secondary" ref={opener} disabled={spending} onClick={() => setConfirming(true)}>
                {t('repair.open')}
              </button>
            </div>
          )}
        </Notice>
      )}
      {open && (
        <form
          className="stack danger-panel repair-confirm"
          data-testid="repair-confirm"
          aria-labelledby={titleId}
          onSubmit={confirm}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !repairing) close();
          }}
        >
          <h2 id={titleId} tabIndex={-1} ref={title}>
            {t('repair.confirmTitle')}
          </h2>
          <p>{t('repair.confirmIntro', { height: from })}</p>
          <ul className="plain">
            <li>{t('repair.kept')}</li>
            <li>{t('repair.dropped')}</li>
            <li>{t('repair.balance')}</li>
            <li>{t('repair.duration', { height: from })}</li>
            {!view && <li>{t('repair.spending')}</li>}
            <li>{t('repair.copy')}</li>
          </ul>
          {error != null && (
            <Notice tone="error">
              <p data-testid="repair-failed">{t('repair.failed')}</p>
              <ErrorDetails error={error} />
            </Notice>
          )}
          <div className="repair-actions">
            {/* aria-disabled while it runs: a disabled button would drop focus to <body>. */}
            <button type="submit" className="primary" aria-disabled={repairing || spending || undefined}>
              {repairing ? (
                <>
                  <Spinner /> {t('repair.running')}
                </>
              ) : (
                t('repair.confirm')
              )}
            </button>
            <button type="button" className="secondary" aria-disabled={repairing || undefined} onClick={() => !repairing && close()}>
              {t('common.cancel')}
            </button>
          </div>
        </form>
      )}
    </>
  );
}
