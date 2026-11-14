import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ENGINE_FRESH_UA,
  ENGINE_FULL_UA,
  PASSWORD,
  STUB_TIP,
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

import { ServerNotAnsweringError, WalletController } from '../../src/state/controller';
import { chainCeiling, newWalletBirthday } from '../../src/lib/birthday';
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

  it('opens a version 1 vault an older Celari stored, with its database, and stores it as version 2', async () => {
    await storeWallet({ version: 1 });
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState().phase).toBe('ready');
    expect(h.engine.open).toHaveBeenCalledWith(expect.any(Uint8Array));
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

describe('Receive (audit 2026-11-14, L7)', () => {
  it('never falls back to the full address, which carries a transparent receiver', async () => {
    // No fresh address within RECEIVE_WAIT_MS (a pass holds the database), none shown before,
    // and the engine's current address keeps its P2PKH receiver.
    h.engine.nextShieldedAddress.mockImplementation(() => new Promise<string>(() => {}));
    h.engine.addresses.mockResolvedValue({ unified: ENGINE_FULL_UA, transparent: null });
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    await expect(controller.receiveAddress({})).rejects.toThrow(/no private address/);
  });

  it('falls back to the last fresh address it showed', async () => {
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(await controller.receiveAddress({})).toEqual({ address: ENGINE_FRESH_UA, fresh: true });
    h.engine.nextShieldedAddress.mockImplementation(() => new Promise<string>(() => {}));
    // The one asked for after it may have been handed out already; drop it so the next waits.
    (controller as unknown as { nextAddress: unknown }).nextAddress = null;
    expect(await controller.receiveAddress({})).toEqual({ address: ENGINE_FRESH_UA, fresh: false });
  });
});

describe('new wallet birthday (audit 2026-11-14, L6)', () => {
  it('refuses to pick one while the server does not answer the network check', async () => {
    h.engine.networkStatus.mockRejectedValue(new Error('fake GetLightdInfo failure'));
    await controller.boot();
    await expect(controller.newWalletBirthday()).rejects.toBeInstanceOf(ServerNotAnsweringError);
    // The tip of a server that has not answered the check is never read for it.
    expect(h.engine.latestHeight).not.toHaveBeenCalled();
  });

  it('caps the tip a server reports by the clock', async () => {
    h.engine.latestHeight.mockResolvedValue(10_000_000);
    await controller.boot();
    const birthday = await controller.newWalletBirthday();
    expect(birthday).toBeLessThanOrEqual(chainCeiling(Date.now()));
    expect(birthday).toBe(newWalletBirthday(Math.min(10_000_000, chainCeiling(Date.now()))));
  });

  it('takes an honest tip under the cap as it is', async () => {
    await controller.boot();
    expect(await controller.newWalletBirthday()).toBe(newWalletBirthday(STUB_TIP));
  });
});
