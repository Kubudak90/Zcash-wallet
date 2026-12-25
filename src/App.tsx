import { useEffect, useState } from 'react';

import { BrandLockup, BrandMark } from './components/Brand';
import { Spinner } from './components/ui';
import { LangProvider, useI18n } from './i18n';
import { watchClipboard } from './lib/clipboard';
import { EngravedC } from './screens/AccountLayout';
import { CreateWallet } from './screens/CreateWallet';
import { Main } from './screens/Main';
import { RestoreWallet } from './screens/RestoreWallet';
import { Unlock } from './screens/Unlock';
import { Welcome } from './screens/Welcome';
import { markAutoLocked } from './state/autoLockNotice';
import { useIdle } from './state/useIdle';
import { useController, useWallet } from './state/wallet';

/**
 * Locks the wallet after `minutes` without user interaction, or once the tab
 * has stayed in the background for a minute (useIdle). Both go through
 * controller.lock, so a running spend still finishes first.
 */
function useAutoLock(active: boolean, minutes: number) {
  const controller = useController();
  useIdle(
    active,
    minutes,
    (reason) => {
      markAutoLocked(reason);
      controller.lock();
    },
    { hidden: true },
  );
}

function Booting() {
  const { t } = useI18n();
  return (
    <div className="boot">
      <EngravedC className="boot-motif" />
      <div className="boot-body">
        <BrandMark size={72} className="boot-mark pulse" />
        <p className="boot-status">
          <Spinner /> {t('boot.loading')}
        </p>
      </div>
    </div>
  );
}

function BootError({ error }: { error: string | null }) {
  const { t } = useI18n();
  return (
    <div className="boot">
      <EngravedC className="boot-motif" />
      <section className="boot-card" aria-labelledby="boot-error-title">
        <BrandLockup />
        <h1 id="boot-error-title">{t('boot.errorTitle')}</h1>
        <p className="muted">{error === 'isolation' ? t('boot.errorIsolation') : t('common.genericError')}</p>
        {error && error !== 'isolation' && <code className="error-code">{error}</code>}
        <button type="button" className="primary" onClick={() => window.location.reload()}>
          {t('boot.retry')}
        </button>
      </section>
    </div>
  );
}

function Onboarding() {
  const [flow, setFlow] = useState<'welcome' | 'create' | 'restore'>('welcome');
  if (flow === 'create') return <CreateWallet onCancel={() => setFlow('welcome')} />;
  if (flow === 'restore') return <RestoreWallet onCancel={() => setFlow('welcome')} />;
  return <Welcome onCreate={() => setFlow('create')} onRestore={() => setFlow('restore')} />;
}

export function App() {
  const { phase, bootError, settings } = useWallet();
  useAutoLock(phase === 'ready', settings.autoLockMinutes);
  // In every phase: a clear that was due when the wallet locked runs on the lock screen.
  useEffect(() => watchClipboard(), []);

  useEffect(() => {
    document.documentElement.lang = settings.lang;
  }, [settings.lang]);

  return (
    <LangProvider lang={settings.lang}>
      <div className="app">
        {phase === 'booting' && <Booting />}
        {phase === 'bootError' && <BootError error={bootError} />}
        {phase === 'welcome' && <Onboarding />}
        {phase === 'locked' && <Unlock />}
        {phase === 'ready' && <Main />}
      </div>
    </LangProvider>
  );
}
