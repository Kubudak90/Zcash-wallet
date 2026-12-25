import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';
import { defaultSettings, storage } from './lib/storage';
import { WalletController } from './state/controller';
import { WalletProvider } from './state/wallet';
// Fonts first (their own file: see the note in fonts.css), then the tokens and
// shared styles, then the per-area sheets that build on them.
import './fonts.css';
import './styles.css';
import './styles/money.css';
import './styles/account.css';

// IndexedDB can be unavailable (e.g. some private-browsing modes); boot still
// runs and reports the storage error instead of leaving a blank page.
const loaded = await storage.loadSettings().catch(() => ({ settings: defaultSettings(), fixed: [], invalid: [] }));
if (loaded.fixed.length > 0) console.warn(`stored settings out of range, read as their defaults: ${loaded.fixed.join(', ')}`);
const controller = new WalletController(loaded.settings);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <WalletProvider controller={controller}>
      <App />
    </WalletProvider>
  </StrictMode>,
);

void controller.boot();
