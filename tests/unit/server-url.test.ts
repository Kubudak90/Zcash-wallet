import { describe, expect, it } from 'vitest';

import { hostOf, normalizeServerUrl, serverAfterReload } from '../../src/lib/serverUrl';

// Review round 8, A-4: the server address was checked for https only, and compared and saved as typed.
describe('normalizeServerUrl', () => {
  it.each([
    ['https://zcash-mainnet.chainsafe.dev', 'https://zcash-mainnet.chainsafe.dev'],
    ['  https://zcash-mainnet.chainsafe.dev/  ', 'https://zcash-mainnet.chainsafe.dev'],
    ['HTTPS://Lightd.Example.COM:443/', 'https://lightd.example.com'],
    ['https://lightd.example.com:9067', 'https://lightd.example.com:9067'],
    ['https://example.com/lightwalletd//', 'https://example.com/lightwalletd'],
  ])('keeps %j as %j', (input, want) => {
    expect(normalizeServerUrl(input)).toBe(want);
  });

  it.each([
    'http://lightd.example.com',
    'lightd.example.com',
    '',
    'https://lightd.example.com/#x',
    'https://lightd.example.com/#',
    'https://lightd.example.com/?a=1',
    'https://lightd.example.com/?',
    'https://user@lightd.example.com',
    'https://user:pass@lightd.example.com',
  ])('refuses %j', (input) => {
    expect(normalizeServerUrl(input)).toBeNull();
  });

  it('gives the default server as it is stored, so it is never taken for another one', () => {
    // src/lib/storage.ts DEFAULT_SERVER (storage opens IndexedDB, which the unit tests lack).
    const DEFAULT_SERVER = 'https://zcash-mainnet.chainsafe.dev';
    expect(normalizeServerUrl(` ${DEFAULT_SERVER}/ `)).toBe(DEFAULT_SERVER);
  });
});

describe('hostOf (audit 2026-11-14, L4.2)', () => {
  it('names a server by its host and port', () => {
    expect(hostOf('https://lightd.example.com:9067/x')).toBe('lightd.example.com:9067');
    expect(hostOf('https://zcash-mainnet.chainsafe.dev')).toBe('zcash-mainnet.chainsafe.dev');
  });

  it('shows what it cannot parse as it is', () => {
    expect(hostOf('not a url')).toBe('not a url');
  });
});

// Audit 2026-11-14, L5 (review of the fix): a page runs on the server it booted with, whatever
// another tab stored since; what is stored is where the next reload goes.
describe('serverAfterReload', () => {
  const A = 'https://zcash-mainnet.chainsafe.dev';
  const B = 'https://lightd.example.com';

  it('names the stored server when the engine runs on another', () => {
    expect(serverAfterReload(A, B)).toBe(B);
  });

  it('is null while they are the same server, in whatever form each is written', () => {
    expect(serverAfterReload(A, A)).toBeNull();
    expect(serverAfterReload(A, `${A}/`)).toBeNull();
    expect(serverAfterReload(`${A}/`, A)).toBeNull();
    // An address no current build saves, kept as it is on both sides.
    expect(serverAfterReload('https://u:p@lightd.example.com/', 'https://u:p@lightd.example.com/')).toBeNull();
  });

  it('is null before the engine has started', () => {
    expect(serverAfterReload(null, B)).toBeNull();
  });
});
