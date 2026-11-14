import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ENGINE_FRESH_UA,
  ENGINE_FULL_UA,
  PASSWORD,
  PHRASE,
  STUB_TIP,
  memory,
  settleController,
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
import { WrongPasswordError, unlockVault, type VaultRecord } from '../../src/lib/vault';

let h: Harness;
let controller: WalletController;

beforeEach(() => {
  h = setupController();
  controller = new WalletController(testSettings());
});

afterEach(async () => {
  stopController(controller);
  vi.useRealTimers();
  await settleController(controller);
  vi.unstubAllGlobals();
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

describe('settings (audit 2026-11-14, L5)', () => {
  const B = 'https://lightd.example.com';

  it('a change writes only its own keys, over what another tab stored since', async () => {
    await controller.boot();
    // Another tab chose server B after this page read its settings.
    memory.set('settings', { ...testSettings(), serverUrl: B });
    await controller.saveSettings({ lang: 'tr' });
    expect(memory.get('settings')).toMatchObject({ serverUrl: B, lang: 'tr' });
    expect(controller.getState().settings).toMatchObject({ serverUrl: B, lang: 'tr' });
  });

  it('unlocking reloads onto a server another tab stored, before deriving the password', async () => {
    await storeWallet();
    await controller.boot();
    memory.set('settings', { ...testSettings(), serverUrl: B });
    void controller.unlock(PASSWORD);
    await vi.waitFor(() => expect(h.reload).toHaveBeenCalledTimes(1));
    expect(h.locks.held).toBe(false);
    expect(h.engine.open).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('a stored server in another form of the boot one does not reload', async () => {
    await storeWallet();
    memory.set('settings', { ...testSettings(), serverUrl: 'https://zcash-mainnet.chainsafe.dev/' });
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState().phase).toBe('ready');
    expect(h.reload).not.toHaveBeenCalled();
  });

  it('a stored server it cannot normalise, kept from an older build, does not reload either', async () => {
    const old = 'https://u:p@lightd.example.com/';
    await storeWallet();
    memory.set('settings', { ...testSettings(), serverUrl: old });
    // As main.tsx constructs it from what storage holds.
    controller = new WalletController({ ...testSettings(), serverUrl: old });
    await controller.boot();
    expect(h.engine.init).toHaveBeenCalledWith(old);
    expect(controller.getState().settingsInvalid).toEqual(['serverUrl']);
    await controller.unlock(PASSWORD);
    expect(controller.getState().phase).toBe('ready');
    expect(h.reload).not.toHaveBeenCalled();
  });
});

describe('the lock screen server line (audit 2026-11-14, L4.2)', () => {
  it('"Use the default server" stores the default, keeps the rest, and reloads onto it', async () => {
    await storeWallet();
    memory.set('settings', { ...testSettings(), serverUrl: 'https://lightd.example.com', lang: 'tr' });
    await controller.boot();
    await controller.useDefaultServer();
    expect(memory.get('settings')).toMatchObject({ serverUrl: testSettings().serverUrl, lang: 'tr' });
    expect(h.reload).toHaveBeenCalledTimes(1);
    // Nothing of the wallet was written.
    expect(writes).toEqual(['updateSettings']);
  });
});

describe('the birthday sealed with the secret (audit 2026-11-14, L4.4)', () => {
  it('a new wallet seals its birthday in the vault', async () => {
    await controller.boot();
    await controller.createWallet({ kind: 'seed', phrase: PHRASE }, 3_500_000, PASSWORD);
    const { secret } = await unlockVault(memory.get('vault') as VaultRecord, PASSWORD);
    expect(secret).toEqual({ kind: 'seed', phrase: PHRASE, birthday: 3_500_000 });
    expect(h.engine.addSeedAccount).toHaveBeenCalledWith(PHRASE, 3_500_000);
  });

  it('a rebuild uses the sealed birthday, not a raised one in the metadata', async () => {
    await storeWallet({
      secret: { kind: 'seed', phrase: PHRASE, birthday: 3_500_000 },
      meta: { kind: 'seed', birthday: 9_000_000, createdAt: 1_800_000_000_000, accountId: 0 },
      db: null,
    });
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(h.engine.addSeedAccount).toHaveBeenCalledWith(PHRASE, 3_500_000);
  });

  it('a vault without one rebuilds from the metadata, as before', async () => {
    await storeWallet({ meta: { kind: 'seed', birthday: 3_400_000, createdAt: 1_800_000_000_000, accountId: 0 }, db: null });
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(h.engine.addSeedAccount).toHaveBeenCalledWith(PHRASE, 3_400_000);
  });
});
