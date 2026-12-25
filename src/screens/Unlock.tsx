import { useEffect, useId, useRef, useState, type FormEvent } from 'react';

import { BrandLockup } from '../components/Brand';
import { Icon } from '../components/icons';
import { ErrorDetails, Notice, PasswordField, Spinner } from '../components/ui';
import { NewerDatabaseFormatError } from '../engine';
import { useI18n, type MessageKey } from '../i18n';
import { hostOf } from '../lib/serverUrl';
import { DEFAULT_SERVER } from '../lib/settings';
import { UnsupportedVaultError, WrongPasswordError } from '../lib/vault';
import { clearAutoLocked, useAutoLockReason } from '../state/autoLockNotice';
import { useIdle } from '../state/useIdle';
import { OtherTabError, RebuildConsentError, RepairConsentError, WalletDataError, WalletMismatchError } from '../state/controller';
import { useController, useWallet } from '../state/wallet';
import { EngravedC } from './AccountLayout';
import { LanguageSwitch } from './LanguageSwitch';
import { NetworkBanner } from './NetworkBanner';
import { WipeWallet } from './Settings';

/**
 * The message for an unlock that failed without changing anything stored, so the screen can say
 * that rather than only that it failed; null for any other error.
 */
function openFailureKey(error: unknown, view: boolean): MessageKey | null {
  if (error instanceof OtherTabError) return 'common.otherTab';
  if (error instanceof NewerDatabaseFormatError || error instanceof UnsupportedVaultError) return 'unlock.dbNewer';
  if (error instanceof WalletDataError) return view ? 'unlock.dbUnreadableView' : 'unlock.dbUnreadable';
  if (error instanceof WalletMismatchError) return view ? 'unlock.walletMismatchView' : 'unlock.walletMismatch';
  return null;
}

export function Unlock() {
  const { t } = useI18n();
  const controller = useController();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // Unlocking asked before rebuilding the database (audit 2026-11-14, M1.3) or repairing it (REPAIR).
  const [consent, setConsent] = useState<Consent | null>(null);
  const [forgot, setForgot] = useState(false);
  const { meta, softLocked, upgradeRescan, repairRescan, settings, settingsInvalid } = useWallet();
  const autoLocked = useAutoLockReason();
  const field = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const titleId = useId();

  // Another tab may have changed the settings while this one was in the background: shown
  // again when it comes back (audit 2026-11-14, L5). Unlocking reads them once more.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void controller.reloadSettings();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [controller]);

  // After a failed attempt, back to the field, selected so it can simply be
  // retyped. Done after render so the field already carries its error.
  useEffect(() => {
    if (error == null) return;
    field.current?.focus();
    field.current?.select();
  }, [error]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await controller.unlock(password);
      clearAutoLocked();
    } catch (err) {
      // Never kept after a failure (audit 2026-11-14, L10): a password left in the field can be
      // read by whoever comes to the screen next. Flows that ask again after a failure (a
      // rebuild or repair consent) take it in their own field, cleared when they close.
      setPassword('');
      setBusy(false);
      if (err instanceof RebuildConsentError || err instanceof RepairConsentError) {
        setError(null);
        setConsent(err);
        return;
      }
      setError(err);
    }
  }

  // A password typed and left on the lock screen goes after the auto-lock time without input,
  // or a minute in the background (audit 2026-11-14, L10).
  useIdle(true, settings.autoLockMinutes, () => setPassword(''), { hidden: true });

  // The server is connected before unlocking (sync, history) and is chosen in Settings, which
  // opens only after it: a server other than the default is named here, with a way back to the
  // default (audit 2026-11-14, L4.2).
  const serverInvalid = settingsInvalid.includes('serverUrl');
  const customServer = serverInvalid || settings.serverUrl !== DEFAULT_SERVER;
  const [switching, setSwitching] = useState(false);
  async function switchToDefault() {
    if (switching) return;
    setSwitching(true);
    try {
      await controller.useDefaultServer();
    } catch (err) {
      setError(err);
      setSwitching(false);
    }
  }

  const wrongPassword = error instanceof WrongPasswordError;
  const openFailure = openFailureKey(error, meta?.kind === 'view');

  // "Press Enter ↵ to unlock", with the key set as a key cap.
  const [hintBefore, hintAfter = ''] = t('unlock.enterHint', { key: '\u0000' }).split('\u0000');

  // Nothing of the wallet shows here (no balance, sync status or navigation): only the
  // brand, the language and what is needed to unlock or to start over.
  return (
    <div className="lock-page">
      <EngravedC className="lock-motif" />
      <header className="lock-top">
        <BrandLockup />
        <LanguageSwitch withIcon />
      </header>
      <div className="lock-center">
        <section className="lock-card" aria-labelledby={titleId}>
          <span className="lock-mark" aria-hidden="true">
            <Icon name="lock" />
          </span>
          <h1 id={titleId}>{t('unlock.title')}</h1>
          {(autoLocked !== null || softLocked || customServer) && (
            <div className="lock-reasons">
              {autoLocked !== null && (
                <p className="lock-reason" role="status">
                  <Icon name="clock" />
                  <span>
                    {autoLocked.kind === 'hidden'
                      ? t('unlock.autoLockedHidden')
                      : t('unlock.autoLocked', { n: autoLocked.minutes })}
                  </span>
                </p>
              )}
              {softLocked && (
                <p className="lock-reason">
                  <Icon name="sync" />
                  <span>{t('unlock.softLocked')}</span>
                </p>
              )}
              {customServer && (
                <p className="lock-reason" data-testid="lock-server">
                  <Icon name="server" />
                  <span>
                    {serverInvalid
                      ? t('unlock.serverInvalid')
                      : t('unlock.serverCustom', { host: hostOf(settings.serverUrl) })}
                    <button
                      type="button"
                      className="link"
                      aria-disabled={switching || undefined}
                      onClick={() => void switchToDefault()}
                    >
                      {t('unlock.useDefaultServer')}
                    </button>
                  </span>
                </p>
              )}
            </div>
          )}
          <NetworkBanner />
          {upgradeRescan && (
            <Notice tone="info">
              <p data-testid="upgrade-rescan-locked">{t('unlock.upgradeRescan')}</p>
            </Notice>
          )}
          {/* A rescan after a repair that has not reached the tip (audit 2026-11-14, REPAIR). */}
          {repairRescan && (
            <Notice tone="info">
              <p data-testid="repair-rescan-locked">{t('repair.rescanningLocked')}</p>
            </Notice>
          )}
          {/* One password field at a time: the consent takes the lock form's place (not `hidden`,
              which .stack's display would undo), and closing it mounts the form again, focused. */}
          {consent ? (
            <UnlockConsent
              consent={consent}
              view={meta?.kind === 'view'}
              autoLockMinutes={settings.autoLockMinutes}
              onClose={() => setConsent(null)}
            />
          ) : (
            <form className="stack lock-form" onSubmit={submit}>
              <PasswordField
                ref={field}
                label={t('common.password')}
                name="password"
                value={password}
                onChange={setPassword}
                autoFocus
                invalid={wrongPassword}
                describedBy={wrongPassword ? errorId : undefined}
              />
              {wrongPassword && (
                <Notice tone="error">
                  <p id={errorId}>{t('unlock.wrongPassword')}</p>
                </Notice>
              )}
              {error != null && !wrongPassword && (
                <Notice tone="error">
                  {openFailure ? <p>{t(openFailure)}</p> : t('common.genericError')}
                  <ErrorDetails error={error} />
                </Notice>
              )}
              {/* aria-disabled while busy: a disabled button would drop focus to <body>. */}
              <button type="submit" className="primary" disabled={password === ''} aria-disabled={busy || undefined}>
                {busy ? (
                  <>
                    <Spinner /> {t('unlock.unlocking')}
                  </>
                ) : (
                  t('unlock.button')
                )}
              </button>
              {/* For the eye only: the form says it already, and screen readers know Enter. */}
              <p className="lock-hint" aria-hidden="true">
                {hintBefore}
                <kbd>Enter ↵</kbd>
                {hintAfter}
              </p>
            </form>
          )}
          <button
            type="button"
            className="link lock-forgot"
            aria-expanded={forgot}
            onClick={() => setForgot((f) => !f)}
          >
            {t('unlock.forgot')}
          </button>
          {forgot && (
            <div className="stack danger-panel">
              <p>{t(meta?.kind === 'view' ? 'unlock.forgotHelpView' : 'unlock.forgotHelp')}</p>
              <WipeWallet />
            </div>
          )}
        </section>
      </div>
      <footer className="lock-foot">
        <p>
          <Icon name="key" />
          <span>{t('welcome.pillar1')}</span>
        </p>
      </footer>
    </div>
  );
}

/** What unlocking asks about before it goes on: a rebuild (audit 2026-11-14, M1.3) or a repair (REPAIR). */
type Consent = RebuildConsentError | RepairConsentError;

/** The words of each consent, and the option that tells unlock() it was given. */
function consentOf(consent: Consent, view: boolean) {
  if (consent instanceof RepairConsentError) {
    return {
      testId: 'repair-consent',
      title: 'repair.confirmTitle',
      why: consent.reason === 'conflict' ? 'repair.unlock.conflict' : 'repair.unlock.range',
      what: view ? 'repair.unlockConsentView' : 'repair.unlockConsent',
      button: 'repair.unlockButton',
      field: 'repair-password',
      options: { repair: true },
    } as const;
  }
  return {
    testId: 'rebuild-consent',
    title: 'unlock.rebuildTitle',
    why: consent.reason === 'missing' ? 'unlock.rebuildMissing' : 'unlock.rebuildOldFormat',
    what: view ? 'unlock.rebuildConsentView' : 'unlock.rebuildConsent',
    button: 'unlock.rebuildButton',
    field: 'rebuild-password',
    options: { rebuild: true },
  } as const;
}

/**
 * Asks before unlocking rebuilds the database under a version 1 vault (audit 2026-11-14, M1.3),
 * or repairs one the engine refuses to open (REPAIR): says why, from which block it rescans, and
 * that an unexpected one can mean a replaced wallet. The password is asked again here (the lock
 * screen's field is cleared on every failure, L10; reviewer D4-R4) and cleared on every failure,
 * after the idle time, and when the panel closes.
 */
function UnlockConsent({
  consent,
  view,
  autoLockMinutes,
  onClose,
}: {
  consent: Consent;
  view: boolean;
  autoLockMinutes: number;
  onClose: () => void;
}) {
  const { t, lang } = useI18n();
  const controller = useController();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const titleId = useId();
  const errorId = useId();
  useIdle(true, autoLockMinutes, () => setPassword(''), { hidden: true });
  const words = consentOf(consent, view);

  async function confirm(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await controller.unlock(password, words.options);
      clearAutoLocked();
    } catch (err) {
      setPassword('');
      setError(err);
      setBusy(false);
    }
  }

  const height = consent.birthday.toLocaleString(lang === 'tr' ? 'tr-TR' : 'en-US');
  const wrongPassword = error instanceof WrongPasswordError;
  const openFailure = openFailureKey(error, view);
  return (
    <form className="stack danger-panel" data-testid={words.testId} aria-labelledby={titleId} onSubmit={confirm}>
      <h2 id={titleId}>{t(words.title)}</h2>
      <p>{t(words.why)}</p>
      <p>{t(words.what, { height })}</p>
      <PasswordField
        label={t('common.password')}
        name={words.field}
        value={password}
        onChange={setPassword}
        autoFocus
        invalid={wrongPassword}
        describedBy={wrongPassword ? errorId : undefined}
      />
      {wrongPassword && (
        <Notice tone="error">
          <p id={errorId}>{t('unlock.wrongPassword')}</p>
        </Notice>
      )}
      {error != null && !wrongPassword && (
        <Notice tone="error">
          {openFailure ? <p>{t(openFailure)}</p> : t('common.genericError')}
          <ErrorDetails error={error} />
        </Notice>
      )}
      <button type="submit" className="primary" disabled={password === ''} aria-disabled={busy || undefined}>
        {busy ? (
          <>
            <Spinner /> {t('unlock.unlocking')}
          </>
        ) : (
          t(words.button)
        )}
      </button>
      <button
        type="button"
        className="secondary"
        onClick={() => {
          setPassword('');
          onClose();
        }}
      >
        {t('common.cancel')}
      </button>
    </form>
  );
}
