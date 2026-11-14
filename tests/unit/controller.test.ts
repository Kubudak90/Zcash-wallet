import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  PASSWORD,
  memory,
  setupController,
  stopController,
  storeWallet,
  testSettings,
  writes,
  type Harness,
} from './helpers/controller-harness';

vi.mock('../../src/lib/storage', async () => (await import('./helpers/controller-harness')).storageModule());
vi.mock('../../src/engine', async (importOriginal) =>
  (await import('./helpers/controller-harness')).engineModule(await importOriginal()),
);

import { WalletController } from '../../src/state/controller';
import { WrongPasswordError } from '../../src/lib/vault';

let h: Harness;
let controller: WalletController;

beforeEach(() => {
  h = setupController();
  controller = new WalletController(testSettings());
});

afterEach(() => {
  stopController(controller);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('controller harness', () => {
  it('boots to Welcome without a wallet', async () => {
    await controller.boot();
    expect(controller.getState().phase).toBe('welcome');
  });

  it('unlocks a stored wallet, opens its database and saves nothing it was not asked to', async () => {
    await storeWallet();
    await controller.boot();
    expect(controller.getState().phase).toBe('locked');
    await controller.unlock(PASSWORD);
    expect(controller.getState().phase).toBe('ready');
    expect(h.engine.open).toHaveBeenCalledTimes(1);
    expect(h.locks.held).toBe(true);
    // A version 2 vault is not written again.
    expect(writes).not.toContain('upgradeVault');
    expect(memory.get('vault')).toMatchObject({ v: 2 });
  });

  it('refuses a wrong password before taking the tab lock', async () => {
    await storeWallet();
    await controller.boot();
    await expect(controller.unlock('wrong horse battery')).rejects.toBeInstanceOf(WrongPasswordError);
    expect(h.locks.held).toBe(false);
    expect(writes).toEqual([]);
  });
});
