import type { ZcashEngine } from './types';

export * from './types';

export async function loadEngine(): Promise<ZcashEngine> {
  // The fake engine exists only for UI tests on the dev server. `import.meta.env.DEV` alone is
  // not enough: a .env with NODE_ENV=development makes it true in a `vite build` too, whose
  // mode is still 'production' (audit 2026-11-14, M6). Both are replaced by constants at build
  // time, so a production build drops the import and the whole of ./fake; buildEnvGuard
  // (vite.security.ts) refuses such a build anyway, and fails one whose output carries
  // FAKE_ENGINE_MARKER.
  if (import.meta.env.DEV && import.meta.env.MODE === 'development' && import.meta.env.VITE_FAKE_ENGINE === '1') {
    const { FakeEngine } = await import('./fake');
    return new FakeEngine();
  }
  const { WebzjsEngine } = await import('./webzjs');
  return new WebzjsEngine();
}
