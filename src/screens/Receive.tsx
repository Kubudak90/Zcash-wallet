import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import { GroupedAddress } from '../components/GroupedAddress';
import { Icon } from '../components/icons';
import { CopyButton, Notice, QrCode, Screen, Spinner } from '../components/ui';
import { SHIELD_MIN_ZATS } from '../engine';
import { useI18n } from '../i18n';
import { formatZec } from '../lib/zec';
import type { ReceiveAddress } from '../state/controller';
import { useController, useWallet } from '../state/wallet';

export function Receive() {
  const { t, lang } = useI18n();
  // Where a transparent payment shows up, and the least Balance can shield.
  const transparentHelp = t('receive.transparentHelp', { min: formatZec(SHIELD_MIN_ZATS, { locale: lang }) });
  const controller = useController();
  const { addresses, ironwood } = useWallet();
  // Since NU6.3, shielded payments from up-to-date wallets land in Ironwood: an engine without it cannot see them.
  const outdated = !ironwood;
  const [transparent, setTransparent] = useState(false);
  // This opening of the screen: it shows one fresh shielded address, also after a
  // switch to the transparent address and back.
  const [visit, setVisit] = useState(() => ({}));
  const [shielded, setShielded] = useState<ReceiveAddress | null>(null);
  // No private address was ready: the wallet's current one carries a transparent receiver and is
  // never shown in its place (audit 2026-11-14, L7). Trying again is a new opening (visit).
  const [notReady, setNotReady] = useState(false);
  const kindId = useId();
  // The toggle moves between the panel's two sections, so React mounts a new
  // button; hand focus to it, or it falls to <body>. Also after a click or a
  // screen reader's activation that did not move focus to the button.
  const toggleRef = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    toggleRef.current?.focus();
  }, [transparent]);

  useEffect(() => {
    let current = true;
    setNotReady(false);
    controller.receiveAddress(visit).then(
      (a) => current && setShielded(a),
      (e) => {
        console.warn('no shielded address to show', e);
        if (current) setNotReady(true);
      },
    );
    return () => {
      current = false;
    };
  }, [controller, visit]);

  if (!addresses) return <Screen title={t('receive.title')}>…</Screen>;

  const address = transparent ? addresses.transparent : shielded?.address;
  const label = t(transparent ? 'receive.transparent' : 'receive.unified');
  const preparing = !transparent && !shielded && !notReady;
  const toggle = (
    <button
      type="button"
      ref={toggleRef}
      className="secondary receive-toggle"
      onClick={() => {
        refocus.current = true;
        setTransparent((v) => !v);
      }}
    >
      {t(transparent ? 'receive.showUnified' : 'receive.showTransparent')}
      <Icon name="arrowRight" />
    </button>
  );

  return (
    <Screen
      title={t('receive.title')}
      subtitle={
        !transparent && shielded ? (
          <span data-testid="receive-fresh-note">{t(shielded.fresh ? 'receive.freshNote' : 'receive.previousNote')}</span>
        ) : undefined
      }
    >
      <div className="receive-layout">
        {/* Before the address: what happens to payments sent to it. */}
        {outdated && !transparent && (
          <Notice tone="warn">
            <p data-testid="receive-outdated">{t('receive.outdatedWarn')}</p>
          </Notice>
        )}
        <section className={transparent ? 'card receive-card is-transparent' : 'card receive-card'} aria-labelledby={kindId}>
          <div className="receive-qr">
            {address ? (
              // Light paper and its quiet zone in both themes; the code element holds the SVG only.
              <QrCode value={address} label={label} />
            ) : (
              <div className="qr-wait" aria-hidden="true">
                {preparing && <Spinner />}
              </div>
            )}
          </div>
          <div className="receive-main">
            <div className="receive-head">
              <h2 id={kindId} className="address-kind">
                {label}
              </h2>
              {transparent && (
                <span className="kind-tag kind-public">
                  <span className="kind-mark" aria-hidden="true" />
                  {t('send.privacy.public')}
                </span>
              )}
            </div>
            {preparing ? (
              <p className="muted receive-preparing" data-testid="receive-preparing">
                <Spinner /> {t('receive.preparing')}
              </p>
            ) : address ? (
              <>
                {/* Grouped by four for reading; its text, and so a copy, is the address itself. */}
                <code className="address address-groups" data-testid="receive-address">
                  <GroupedAddress value={address} />
                </code>
                <div className="receive-actions">
                  <CopyButton value={address} />
                </div>
                <p className="field-help with-icon">
                  <Icon name="info" />
                  <span>{t('receive.verifyHint')}</span>
                </p>
              </>
            ) : transparent ? (
              <p className="muted">{t('receive.noTransparent')}</p>
            ) : (
              <div className="stack" data-testid="receive-not-ready">
                <p className="muted">{t('receive.notReady')}</p>
                <div className="receive-actions">
                  <button type="button" className="secondary" onClick={() => setVisit({})}>
                    {t('receive.retry')}
                  </button>
                </div>
              </div>
            )}
            {transparent && <Notice tone="warn">{transparentHelp}</Notice>}
          </div>
        </section>

        <aside className="card receive-about" aria-label={t('receive.about')}>
          <div className="about-sec">
            <h2 className="about-head">
              <Icon name="shield" className="about-icon shielded" />
              {t('receive.unifiedTitle')}
            </h2>
            {/* "Funds land directly in your shielded balance" is not true while the warning above shows. */}
            <p>{t(outdated ? 'receive.safeToShare' : 'receive.unifiedHelp')}</p>
            {transparent && toggle}
          </div>
          {/* Shown, the transparent address carries this warning itself. */}
          {!transparent && (
            <div className="about-sec">
              <h2 className="about-head">
                <Icon name="eye" className="about-icon public" />
                {t('receive.transparent')}
              </h2>
              <p>{transparentHelp}</p>
              {toggle}
            </div>
          )}
        </aside>
      </div>
    </Screen>
  );
}
