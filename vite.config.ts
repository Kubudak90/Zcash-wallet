import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  HEADER_CSP,
  PERMISSIONS_POLICY,
  STYLE_PROBE_CSP,
  buildEnvGuard,
  cspPlugin,
  cspStyleProbe,
  pinnedEngine,
} from './vite.security';
import { webzjsNestedWorkers, webzjsNoEval } from './vite.webzjs';

// WebZjs uses SharedArrayBuffer for its thread pool, which browsers only allow
// on cross-origin isolated pages.
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

const root = fileURLToPath(new URL('.', import.meta.url));

const vendor = (name: string) =>
  fileURLToPath(new URL(`./vendor/${name}`, import.meta.url));

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

export default defineConfig({
  // buildEnvGuard first: nothing is built in another mode or with settings from the
  // environment (audit 2026-11-14, M6). Then pinnedEngine: nothing is built from a vendor/
  // that is not the pinned engine. cspStyleProbe acts on the dev server only, and only with
  // CELARI_CSP_PROBE=1 (audit 2026-11-14, L16b).
  plugins: [buildEnvGuard(root), pinnedEngine(root), react(), cspPlugin(), cspStyleProbe(), webzjsNoEval()],
  define: { __APP_VERSION__: JSON.stringify(version) },
  resolve: {
    alias: {
      '@chainsafe/webzjs-wallet': vendor('webzjs-wallet'),
      '@chainsafe/webzjs-keys': vendor('webzjs-keys'),
    },
  },
  // The wasm packages spawn their own module workers via
  // `new Worker(new URL(..., import.meta.url))`; pre-bundling breaks those URLs.
  optimizeDeps: {
    exclude: ['@chainsafe/webzjs-wallet', '@chainsafe/webzjs-keys'],
  },
  worker: { format: 'es', plugins: () => [webzjsNestedWorkers(), webzjsNoEval()] },
  build: {
    target: 'es2022',
    // Fonts always ship as files: Vite would inline a small one as a data: URL,
    // which the CSP (vite.security.ts: default-src 'self', no font-src) refuses.
    assetsInlineLimit: (file) => (/\.woff2?$/i.test(file) ? false : undefined),
  },
  server: { headers: isolationHeaders },
  // The header CSP too, so `npm run test:e2e:real` runs the engine's workers under it, as
  // public/_headers serves them, and the Permissions-Policy. Not on the dev server: React
  // refresh needs inline scripts. The Report-Only policy measures what style-src 'self' would
  // refuse (audit 2026-11-14, L16b); it is not in public/_headers, so production is unchanged.
  preview: {
    headers: {
      ...isolationHeaders,
      'Content-Security-Policy': HEADER_CSP,
      'Content-Security-Policy-Report-Only': STYLE_PROBE_CSP,
      'Permissions-Policy': PERMISSIONS_POLICY,
    },
  },
});
