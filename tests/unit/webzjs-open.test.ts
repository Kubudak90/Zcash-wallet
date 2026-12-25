import { describe, expect, it, vi } from 'vitest';

import { EngineStoppedError } from '../../src/engine/types';
import { accountFromSummary } from '../../src/engine/webzjs-open';

// Audit 2026-11-14, M3: a wallet whose summary the engine cannot compute (a balance overflow
// from impossible amounts a server sent) failed to open at all, with 'the wallet database could
// not be read'. open() now names no account then, and the controller takes the account from
// the metadata.
describe('accountFromSummary', () => {
  it('names no account when the summary fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await accountFromSummary(() => Promise.reject(new Error('Balance(Overflow)')))).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('passes a stopped engine on', async () => {
    const stopped = new EngineStoppedError();
    await expect(accountFromSummary(() => Promise.reject(stopped))).rejects.toBe(stopped);
  });

  it('reads the first account of a summary, and frees it', async () => {
    const free = vi.fn();
    expect(await accountFromSummary(async () => ({ account_balances: [[0, {}]], free }))).toBe(0);
    expect(free).toHaveBeenCalledTimes(1);
    expect(await accountFromSummary(async () => ({ account_balances: [[3, {}], [4, {}]], free }))).toBe(3);
  });

  it('names no account without a summary, or with no account in it', async () => {
    expect(await accountFromSummary(async () => undefined)).toBeNull();
    expect(await accountFromSummary(async () => ({ account_balances: [] }))).toBeNull();
    expect(await accountFromSummary(async () => ({ account_balances: 'junk' }))).toBeNull();
  });
});
