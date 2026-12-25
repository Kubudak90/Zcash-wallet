/**
 * A string only the fake engine (./fake.ts) carries into a bundle. buildEnvGuard
 * (vite.security.ts) fails a production build whose output contains it, so the scripted
 * stand-in can never ship in place of the real engine (audit 2026-11-14, M6). A module of its
 * own so that vite.security.ts can import it without loading the fake engine.
 */
export const FAKE_ENGINE_MARKER = 'celari-fake-engine:not-for-production';
