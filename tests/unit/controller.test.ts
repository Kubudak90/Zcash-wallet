import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DB_BYTES,
  ENGINE_FRESH_UA,
  FAST,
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
import { encodeUfvk, itemBytes, syntheticUfvk } from './helpers/ufvk';
import * as live from '../fixtures/live-8de9946/vault';

vi.mock('../../src/lib/storage', async () => (await import('./helpers/controller-harness')).storageModule());
vi.mock('../../src/engine', async (importOriginal) =>
  (await import('./helpers/controller-harness')).engineModule(await importOriginal()),
);

import * as controllerModule from '../../src/state/controller';
import {
  CreationRefusedError,
  RebuildConsentError,
  SecretCheckError,
  ServerNotAnsweringError,
  WalletController,
  WalletDataError,
  WalletMismatchError,
} from '../../src/state/controller';
import {
  AddressMismatchError,
  EngineStoppedError,
  OldDatabaseFormatError,
  SpendRefusedError,
  type HistoryItem,
} from '../../src/engine';
import { tipCeiling } from '../../src/engine/webzjs-upgrades';
import {
  NO_EARLIER_PAYMENTS,
  earlierPayments,
  earlierPaymentsFingerprint,
  recipientTag,
} from '../../src/lib/earlierPayments';
import { toBase64 } from '../../src/lib/bytes';
import { serverAfterReload } from '../../src/lib/serverUrl';
import { storage } from '../../src/lib/storage';
import type { Settings } from '../../src/lib/settings';
import { chainCeiling, newWalletBirthday } from '../../src/lib/birthday';
import {
  WrongPasswordError,
  createVault,
  decryptDb,
  encryptDb,
  unlockVault,
  type DbKey,
  type EncryptedBlob,
  type VaultRecord,
  type VaultVersion,
} from '../../src/lib/vault';

/** The mocked storage object the controller uses (helpers/controller-harness.ts). */
const storageMock = () => storage;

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

// Review of the M2 fix: the engine does not take a tip above what the clock allows the chain
// (tipCeiling), but the controller kept the highest tip any answer named, for the whole session.
describe('the network tip the controller keeps (audit 2026-11-14, M2)', () => {
  const inner = () => controller as unknown as { syncing: boolean; kickSync(): void; readTip(): Promise<number | null> };
  const pass = async () => {
    const before = h.engine.sync.mock.calls.length;
    inner().kickSync();
    await vi.waitFor(() => expect(h.engine.sync.mock.calls.length).toBeGreaterThan(before));
    await vi.waitFor(() => expect(inner().syncing).toBe(false));
  };

  it('an answer above the ceiling is not the chain\'s tip: not kept, and no catch-up is counted to it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    await vi.waitFor(() => expect(controller.getState().sync.status).toBe('idle'));
    expect(controller.getState().sync.networkTip).toBe(STUB_TIP);

    h.engine.latestHeight.mockResolvedValue(tipCeiling(new Date()) + 1);
    await pass();
    expect(controller.getState().sync).toMatchObject({ networkTip: STUB_TIP, catchUp: null, status: 'idle' });

    // Honest again, a few blocks on: the wallet is at the tip, as it was.
    h.engine.latestHeight.mockResolvedValue(STUB_TIP + 3);
    await pass();
    expect(controller.getState().sync).toMatchObject({ networkTip: STUB_TIP + 3, catchUp: null, status: 'idle' });
  });

  it('an answer at the ceiling or under it is taken, and the highest one is kept as before', async () => {
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    await vi.waitFor(() => expect(controller.getState().sync.status).toBe('idle'));
    stopController(controller);
    await settleController(controller);
    const ceiling = tipCeiling(new Date());
    h.engine.latestHeight.mockResolvedValueOnce(ceiling);
    expect(await inner().readTip()).toBe(ceiling);
    h.engine.latestHeight.mockResolvedValueOnce(ceiling + 1);
    expect(await inner().readTip()).toBeNull();
    // Servers behind one URL can be a block apart: never a step back from the tip shown.
    (controller as unknown as { setSync(p: object): void }).setSync({ networkTip: STUB_TIP + 5 });
    h.engine.latestHeight.mockResolvedValueOnce(STUB_TIP + 4);
    expect(await inner().readTip()).toBe(STUB_TIP + 5);
  });

  it('a kept tip is capped again when the clock steps back under it', async () => {
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    await vi.waitFor(() => expect(controller.getState().sync.status).toBe('idle'));
    stopController(controller);
    await settleController(controller);
    vi.useFakeTimers({ toFake: ['Date'] });
    // A clock set a year ahead allowed a tip that the clock set right does not.
    const now = Date.now();
    vi.setSystemTime(now + 365 * 86_400_000);
    const far = tipCeiling(new Date()) - 10;
    h.engine.latestHeight.mockResolvedValueOnce(far);
    expect(await inner().readTip()).toBe(far);
    (controller as unknown as { setSync(p: object): void }).setSync({ networkTip: far });
    vi.setSystemTime(now);
    h.engine.latestHeight.mockResolvedValueOnce(STUB_TIP);
    expect(await inner().readTip()).toBe(tipCeiling(new Date()));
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

  // Review of the fix: the page then showed B as its server on Home, while its engine, started
  // on the boot server, went on syncing through that one.
  it('after such a change the state still names the server the engine runs on, next to the stored one', async () => {
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState().engineServer).toBe(testSettings().serverUrl);
    memory.set('settings', { ...testSettings(), serverUrl: B });
    await controller.saveSettings({ hideBalances: true });
    const { settings, engineServer } = controller.getState();
    expect(settings).toMatchObject({ serverUrl: B, hideBalances: true });
    expect(engineServer).toBe(testSettings().serverUrl);
    expect(serverAfterReload(engineServer, settings.serverUrl)).toBe(B);
    // Nothing reloads by itself: a pass or a payment may be running.
    expect(h.reload).not.toHaveBeenCalled();
    expect(h.engine.init).toHaveBeenCalledTimes(1);
  });

  it('the lock screen reading the settings again does the same', async () => {
    await storeWallet();
    await controller.boot();
    expect(controller.getState().engineServer).toBe(testSettings().serverUrl);
    memory.set('settings', { ...testSettings(), serverUrl: B });
    await controller.reloadSettings();
    expect(controller.getState()).toMatchObject({ engineServer: testSettings().serverUrl, settings: { serverUrl: B } });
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

  // The accepted residual of L4.4: vaults created before this build seal no birthday, and their
  // rebuild still trusts the plaintext one (lib/vault.ts Secret; the controller's openDatabase).
  it('a vault without one rebuilds from the metadata, as before', async () => {
    await storeWallet({ meta: { kind: 'seed', birthday: 3_400_000, createdAt: 1_800_000_000_000, accountId: 0 }, db: null });
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(h.engine.addSeedAccount).toHaveBeenCalledWith(PHRASE, 3_400_000);
  });
});

// Review of the L10 fix: the setup screens' idle return could show Welcome while createWallet
// was in flight, and a second flow then interleaved with the first.
describe('one wallet is created at a time (audit 2026-11-14, L10)', () => {
  const OTHER_PHRASE = 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong';
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

  /** An engine that remembers the account it holds, and exports it: a database is its wallet's or it is not. */
  function statefulEngine() {
    let held: string | null = null;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    h.engine.open.mockImplementation(async () => {
      held = null;
      return null;
    });
    // The first account waits on the server (the tree state at the birthday); later ones do not.
    h.engine.addSeedAccount.mockImplementationOnce(async (phrase: string) => {
      await gate;
      held = phrase;
      return 0;
    });
    h.engine.addSeedAccount.mockImplementation(async (phrase: string) => {
      held = phrase;
      return 0;
    });
    h.engine.exportDb.mockImplementation(async () => new TextEncoder().encode(`database of ${held}`));
    return { release };
  }

  it('refuses a second creation while one runs; the first stores its own wallet and keeps the tab lock', async () => {
    const { release } = statefulEngine();
    await controller.boot();
    const first = controller.createWallet({ kind: 'seed', phrase: PHRASE }, STUB_TIP - 10, 'the first password');
    await vi.waitFor(() => expect(h.engine.addSeedAccount).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    // Welcome showed meanwhile, and another flow reached its Finish.
    await expect(
      controller.createWallet({ kind: 'seed', phrase: OTHER_PHRASE }, STUB_TIP - 10, 'the second password'),
    ).rejects.toBeInstanceOf(CreationRefusedError);
    expect(writes).toEqual([]);
    expect(h.engine.open).toHaveBeenCalledTimes(1);
    release();
    await first;

    expect(writes).toEqual(['saveWallet']);
    expect(controller.getState().phase).toBe('ready');
    // The session's tab lock is still held: nothing released it under the open wallet.
    expect(h.locks.held).toBe(true);
    // Vault #1 holds secret #1, and the database stored with it is wallet #1's.
    const { secret, key } = await unlockVault(memory.get('vault') as VaultRecord, 'the first password');
    expect(secret).toMatchObject({ kind: 'seed', phrase: PHRASE });
    expect(text(await decryptDb(key, memory.get('db') as EncryptedBlob))).toBe(`database of ${PHRASE}`);
  }, 20_000);

  it('a creation that failed lets the next one start', async () => {
    await controller.boot();
    h.engine.addSeedAccount.mockRejectedValueOnce(new Error('the server did not answer'));
    await expect(controller.createWallet({ kind: 'seed', phrase: PHRASE }, STUB_TIP - 10, PASSWORD)).rejects.toThrow('did not answer');
    expect(h.locks.held).toBe(false);
    await controller.createWallet({ kind: 'seed', phrase: PHRASE }, STUB_TIP - 10, PASSWORD);
    expect(controller.getState().phase).toBe('ready');
    expect(writes).toEqual(['saveWallet']);
  }, 20_000);

  it('refuses to create a wallet over the one that is open, and leaves its engine and tab lock alone', async () => {
    await controller.boot();
    await controller.createWallet({ kind: 'seed', phrase: PHRASE }, STUB_TIP - 10, PASSWORD);
    await settleController(controller);
    writes.length = 0;
    // A flow left behind reaches its Finish after the first one ended.
    await expect(
      controller.createWallet({ kind: 'seed', phrase: OTHER_PHRASE }, STUB_TIP - 10, 'the second password'),
    ).rejects.toBeInstanceOf(CreationRefusedError);
    // The engine still holds the open wallet (open(null) would have emptied it), and the lock is held.
    expect(h.engine.open).toHaveBeenCalledTimes(1);
    expect(h.locks.held).toBe(true);
    expect(writes).toEqual([]);
    expect(controller.getState().phase).toBe('ready');
  }, 20_000);
});

describe('a wallet the engine cannot summarise (audit 2026-11-14, M3)', () => {
  /** The engine opens the database but names no account, and every summary fails. */
  function unsummarisable() {
    h.engine.open.mockResolvedValue(null);
    h.engine.summary.mockRejectedValue(new Error('Balance(Overflow)'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  }

  it('opens from the account in the metadata, without balances, and says so', async () => {
    unsummarisable();
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState().phase).toBe('ready');
    expect(controller.getState().accountId).toBe(0);
    expect(controller.getState().summary).toBeNull();
    expect(controller.getState().dataProblem).toEqual({ reason: 'summary', message: 'Balance(Overflow)' });
  });

  it('never saves a database it cannot summarise', async () => {
    unsummarisable();
    await storeWallet();
    const stored = memory.get('db');
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(await controller.receiveAddress({})).toEqual({ address: ENGINE_FRESH_UA, fresh: true });
    await settleController(controller);
    expect(writes).not.toContain('setDb');
    expect(memory.get('db')).toEqual(stored);
  });

  it('a wallet that summarises saves its fresh address, and has no data problem', async () => {
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    await controller.receiveAddress({});
    await settleController(controller);
    expect(writes).toContain('setDb');
    expect(controller.getState().dataProblem).toBeNull();
  });

  it('a summary failing after a pass shows the problem, and one that works again clears it', async () => {
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    // The fresh address's save reads a summary too: done first.
    await settleController(controller);
    expect(controller.getState().dataProblem).toBeNull();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.engine.summary.mockRejectedValueOnce(new Error('ValueOutOfRange: x'));
    await expect(controller.refresh()).rejects.toThrow('ValueOutOfRange');
    expect(controller.getState().dataProblem?.reason).toBe('summary');
    await controller.refresh();
    expect(controller.getState().dataProblem).toBeNull();
  });
});

describe('reload and broadcast during a spend (audit 2026-11-14, L9)', () => {
  const UA_TO = ENGINE_FRESH_UA;
  /** A send that stops at 'proving' until released, then asks beforeBroadcast and broadcasts. */
  function parkedSend() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const stages: string[] = [];
    h.engine.send.mockImplementation(async (_id, _to, _zats, opts) => {
      opts.onStage?.('proving');
      await gate;
      await opts.beforeBroadcast?.();
      opts.onStage?.('broadcasting');
    });
    return { release, stages };
  }
  const key = () => (controller as unknown as { key: CryptoKey | null }).key;

  beforeEach(async () => {
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    await settleController(controller);
    writes.length = 0;
    h.reload.mockImplementation(() => void writes.push('reload'));
  });

  it('Reload during a payment waits for it, saves, then reloads', async () => {
    const { release, stages } = parkedSend();
    const sent = controller.send(UA_TO, 10_000n, PASSWORD, (s) => stages.push(s), undefined, NO_EARLIER_PAYMENTS);
    await vi.waitFor(() => expect(stages).toContain('proving'));
    controller.restartEngine();
    expect(h.reload).not.toHaveBeenCalled();
    expect(key()).not.toBeNull();
    expect(controller.getState().reloadPending).toBe(true);
    release();
    await sent;
    expect(stages).toContain('broadcasting');
    expect(writes).toEqual(['setDb', 'reload']);
  });

  it('Reload after the engine stopped reloads at once, spend or not', async () => {
    parkedSend();
    void controller.send(UA_TO, 10_000n, PASSWORD, () => {}, undefined, NO_EARLIER_PAYMENTS).catch(() => {});
    await vi.waitFor(() => expect(controller.getState().spending).toBe(true));
    (controller as unknown as { stopped: boolean }).stopped = true;
    controller.restartEngine();
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it('a wallet removed during a payment is never broadcast', async () => {
    const { release, stages } = parkedSend();
    const sent = controller.send(UA_TO, 10_000n, PASSWORD, (s) => stages.push(s), undefined, NO_EARLIER_PAYMENTS);
    await vi.waitFor(() => expect(stages).toContain('proving'));
    await controller.wipe();
    release();
    await expect(sent).rejects.toBeInstanceOf(controllerModule.WalletLockedError);
    expect(stages).not.toContain('broadcasting');
  });

  it('a reload drops the leave prompt of a running payment first', async () => {
    const { release } = parkedSend();
    void controller.send(UA_TO, 10_000n, PASSWORD, () => {}, undefined, NO_EARLIER_PAYMENTS).catch(() => {});
    await vi.waitFor(() => expect(h.listeners.get('beforeunload')?.size).toBe(1));
    h.reload.mockImplementation(() => {
      // The prompt would hold the reload up behind a dialog.
      expect(h.listeners.get('beforeunload')?.size ?? 0).toBe(0);
      writes.push('reload');
    });
    // The bound of a lock deferred for a spend, reached: it reloads.
    (controller as unknown as { reloadLocked(): void }).reloadLocked();
    expect(h.reload).toHaveBeenCalledTimes(1);
    release();
  });
});

// --- earlier payments to the same recipient (the residual of the M2 conflict rule) ---------------

describe('a payment whose earlier payments to the same recipient changed while it was confirmed', () => {
  const R = ENGINE_FRESH_UA;
  const OTHER = ENGINE_FULL_UA;
  const NOW_S = Math.floor(Date.now() / 1000);
  /** The wallet's payment `n` to `to`, with `status` as History shows it. */
  const sent = (n: number, to: string, status: HistoryItem['status'], confirmations = 0): HistoryItem => ({
    txid: n.toString(16).padStart(64, '0'),
    type: 'sent',
    valueZats: -50_000n,
    feeZats: 10_000n,
    height: status === 'confirmed' ? STUB_TIP - confirmations + 1 : null,
    confirmations: status === 'confirmed' ? confirmations : 0,
    status,
    memo: null,
    timestamp: status === 'confirmed' ? NOW_S - 600 : null,
    pool: 'ironwood',
    recipientTags: [recipientTag(to)],
  });
  /** What the confirm step shows for `to` and sends along, from `history`. */
  const shown = (history: HistoryItem[], to = R) => earlierPaymentsFingerprint(earlierPayments(history, to, Date.now()));

  /** The engine's history: what `history` holds when it is read. */
  let history: HistoryItem[];
  /** What happens in the engine's send between the build and the proof, before beforeBroadcast. */
  let duringBuild: () => void;
  let broadcasts: number;
  let stages: string[];

  beforeEach(async () => {
    history = [];
    duringBuild = () => {};
    broadcasts = 0;
    stages = [];
    h.engine.history.mockImplementation(async () => history);
    // As WebzjsEngine.send walks it: build, sign, prove, beforeBroadcast, then pczt_send.
    h.engine.send.mockImplementation(async (_id, _to, _zats, opts) => {
      opts.onStage?.('building');
      duringBuild();
      opts.onStage?.('proving');
      await opts.beforeBroadcast();
      opts.onStage?.('broadcasting');
      broadcasts += 1;
    });
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    await settleController(controller);
    await vi.waitFor(() => expect((controller as unknown as { syncing: boolean }).syncing).toBe(false));
    // No pass from here on: what is written and read is the payment's alone.
    stopController(controller);
    writes.length = 0;
  });

  const pay = (fingerprint: string, to = R) =>
    controller.send(to, 10_000n, PASSWORD, (s) => stages.push(s), undefined, fingerprint);

  const refused = async (sending: Promise<void>) => {
    const error = await sending.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(SpendRefusedError);
    expect((error as SpendRefusedError).refusal).toEqual({ reason: 'earlierPaymentsChanged' });
  };

  it('sends as before when there is no earlier payment to the address', async () => {
    history = [sent(1, OTHER, 'expired')];
    await pay(NO_EARLIER_PAYMENTS);
    expect(broadcasts).toBe(1);
    expect(h.engine.send).toHaveBeenCalledTimes(1);
    // Saved after the broadcast, as every payment is.
    expect(writes).toEqual(['setDb']);
  });

  it('sends when the earlier payments are still those shown, an expired one included', async () => {
    history = [sent(1, R, 'expired'), sent(2, R, 'confirmed', 3)];
    await pay(shown(history));
    expect(broadcasts).toBe(1);
  });

  it('builds nothing when an expired payment shown is reported as mined before the build', async () => {
    const before = [sent(1, R, 'expired')];
    const fingerprint = shown(before);
    // The server's reorg lands while the user types the password.
    history = [sent(1, R, 'confirmed', 1)];
    await refused(pay(fingerprint));
    expect(h.engine.send).not.toHaveBeenCalled();
    expect(broadcasts).toBe(0);
    // Nothing stored, and the confirm step gets the list as it is now.
    expect(writes).toEqual([]);
    expect(controller.getState().history).toEqual(history);
    expect(controller.getState().spending).toBe(false);
  });

  it('broadcasts nothing when an expired payment shown is reported as mined between the build and the broadcast', async () => {
    history = [sent(1, R, 'expired')];
    const fingerprint = shown(history);
    // The engine's catch-up pass inside the build scans the block that has it.
    duringBuild = () => {
      history = [sent(1, R, 'confirmed', 1)];
    };
    await refused(pay(fingerprint));
    expect(h.engine.send).toHaveBeenCalledTimes(1);
    expect(broadcasts).toBe(0);
    expect(stages).not.toContain('broadcasting');
    expect(writes).toEqual([]);
    expect(controller.getState().history).toEqual(history);
  });

  it('refuses every change of the list: an entry that comes or goes, and every change of status', async () => {
    const cases: [string, HistoryItem[], HistoryItem[]][] = [
      ['a new entry', [sent(1, R, 'confirmed', 2)], [sent(1, R, 'confirmed', 2), sent(2, R, 'pending')]],
      ['an entry gone', [sent(1, R, 'expired'), sent(2, R, 'pending')], [sent(2, R, 'pending')]],
      ['expired to pending', [sent(1, R, 'expired')], [sent(1, R, 'pending')]],
      ['pending to confirmed', [sent(1, R, 'pending')], [sent(1, R, 'confirmed', 1)]],
      ['pending to expired', [sent(1, R, 'pending')], [sent(1, R, 'expired')]],
      ['shown none, there is one', [], [sent(1, R, 'expired')]],
    ];
    for (const [name, before, after] of cases) {
      history = after;
      await refused(pay(shown(before))).catch((e: unknown) => {
        throw new Error(`${name}: ${String(e)}`);
      });
    }
    expect(h.engine.send).not.toHaveBeenCalled();
  });

  it('sends when a payment shown only gained confirmations, or the order changed', async () => {
    const before = [sent(1, R, 'confirmed', 1), sent(2, R, 'expired')];
    history = [sent(2, R, 'expired'), sent(1, R, 'confirmed', 6)];
    await pay(shown(before));
    expect(broadcasts).toBe(1);
  });

  it('is not held up by a change of a payment to another address', async () => {
    history = [sent(1, OTHER, 'expired')];
    duringBuild = () => {
      history = [sent(1, OTHER, 'confirmed', 1)];
    };
    await pay(NO_EARLIER_PAYMENTS);
    expect(broadcasts).toBe(1);
  });

  it('sends nothing when the history cannot be read before the broadcast', async () => {
    history = [sent(1, R, 'expired')];
    const fingerprint = shown(history);
    duringBuild = () => {
      h.engine.history.mockRejectedValue(new Error('database busy'));
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(pay(fingerprint)).rejects.toThrow('database busy');
    expect(broadcasts).toBe(0);
    expect(writes).toEqual([]);
  });
});

// --- the vault and the database belong together (audit 2026-11-14, M1) ------------------------

const enc = new TextEncoder();

/** Seals `plaintext` under `key` with the label `aad`, as code holding the session's key could. */
async function sealWith(key: CryptoKey, plaintext: string, aad: string): Promise<EncryptedBlob> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(plaintext));
  return { iv: toBase64(iv), ct: toBase64(new Uint8Array(ct)) };
}

const ATTACKER_PHRASE = 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong';
const sessionKey = () => (controller as unknown as { key: DbKey | null }).key;

/**
 * A version 1 vault holding the attacker's phrase, with the stored vault's salt, sealed under the
 * key the open session keeps: what code in an unlocked tab can plant (the audit's M1).
 */
async function forgeV1Vault(secret: object = { kind: 'seed', phrase: ATTACKER_PHRASE }): Promise<VaultRecord> {
  const stored = memory.get('vault') as VaultRecord;
  const forged: VaultRecord = {
    v: 1,
    kdf: stored.kdf,
    secret: await sealWith(sessionKey()!.key, JSON.stringify(secret), 'celari/secret/v1'),
  };
  memory.set('vault', forged);
  return forged;
}

/** The viewing key `seed`'s items for `own`, and the attacker's item for each of `added` (typecodes). */
const withForeignItems = (seed: string, own: number[], added: number[]) =>
  encodeUfvk(
    [...own.map((t) => [t, itemBytes(seed, t)]), ...added.map((t) => [t, itemBytes('attacker', t)])].sort(
      (a, b) => (a[0] as number) - (b[0] as number),
    ) as [number, Uint8Array][],
  );

describe('unlock binds the database to the secret (audit 2026-11-14, M1.2 a)', () => {
  it('refuses a database that holds another wallet, writing nothing', async () => {
    h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: syntheticUfvk(ATTACKER_PHRASE) }]);
    await storeWallet();
    await controller.boot();
    await expect(controller.unlock(PASSWORD)).rejects.toBeInstanceOf(WalletMismatchError);
    expect(writes).toEqual([]);
    expect(h.locks.held).toBe(false);
    expect(controller.getState().phase).toBe('locked');
    expect(controller.getState().addresses).toBeNull();
  });

  it('refuses it on the metadata fallback too (no summary yet)', async () => {
    h.engine.open.mockResolvedValue(null);
    h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: syntheticUfvk(ATTACKER_PHRASE) }]);
    await storeWallet();
    await controller.boot();
    await expect(controller.unlock(PASSWORD)).rejects.toBeInstanceOf(WalletMismatchError);
    expect(h.engine.addresses).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('opens a database that holds the secret\'s account', async () => {
    h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: syntheticUfvk(PHRASE, [0x02, 0x03]) }]);
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState().phase).toBe('ready');
  });

  // Reviewer finding on M1.2: the comparison tolerated an item on either side, so an account with
  // the secret's items plus the forger's own in a pool the secret's key has none for opened, and
  // Receive showed an address with the forger's receiver.
  for (const [own, added] of [
    [[0x03], [0x02]],
    [[0x03], [0x00]],
    [[0x02, 0x03], [0x00]],
    [[0x00, 0x02], [0x03]],
  ] as const) {
    it(`refuses an account that adds pool ${added.join()} to a viewing key with only ${own.join()}, writing nothing`, async () => {
      const ufvk = syntheticUfvk('watched', [...own]);
      h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: withForeignItems('watched', [...own], [...added]) }]);
      await storeWallet({ secret: { kind: 'ufvk', ufvk } });
      await controller.boot();
      await expect(controller.unlock(PASSWORD)).rejects.toBeInstanceOf(WalletMismatchError);
      expect(h.engine.addresses).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
      expect(h.locks.held).toBe(false);
      expect(controller.getState().phase).toBe('locked');
    });

    it(`opens a viewing key wallet with only ${own.join()} whose account holds exactly those`, async () => {
      const ufvk = syntheticUfvk('watched', [...own]);
      h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: ufvk.toUpperCase() }]);
      await storeWallet({ secret: { kind: 'ufvk', ufvk } });
      await controller.boot();
      await controller.unlock(PASSWORD);
      expect(controller.getState().phase).toBe('ready');
    });
  }

  it('a view-only wallet compares its stored viewing key', async () => {
    const ufvk = syntheticUfvk('watched');
    h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk }]);
    await storeWallet({ secret: { kind: 'ufvk', ufvk: ` ${ufvk} ` } });
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState().phase).toBe('ready');
    expect(h.engine.viewingKey).not.toHaveBeenCalled();
  });

  it('a database that names no account is unreadable', async () => {
    h.engine.accountViewingKeys = vi.fn(async () => []);
    await storeWallet();
    await controller.boot();
    await expect(controller.unlock(PASSWORD)).rejects.toBeInstanceOf(WalletDataError);
    expect(writes).toEqual([]);
  });

  it('a key it cannot compare is logged, not refused', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: 'uview1notdecodable' }]);
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState().phase).toBe('ready');
    expect(warn.mock.calls.some(([m]) => String(m).includes('could not be compared'))).toBe(true);
  });

  it('an engine without accountViewingKeys unlocks as before', async () => {
    expect(h.engine.accountViewingKeys).toBeUndefined();
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState().phase).toBe('ready');
  });

  // The variant with the right accounts and someone else's address rows: the engine refuses to
  // hand such an address out (patches/webzjs/0005, AddressMismatchError), and the unlock reads
  // the addresses before anything of the database is shown or used.
  it('refuses a database whose address is not the account\'s own, writing nothing', async () => {
    h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: syntheticUfvk(PHRASE) }]);
    h.engine.addresses.mockRejectedValue(new AddressMismatchError());
    await storeWallet();
    await controller.boot();
    await expect(controller.unlock(PASSWORD)).rejects.toBeInstanceOf(WalletMismatchError);
    expect(h.engine.addresses).toHaveBeenCalledWith(0);
    expect(writes).toEqual([]);
    expect(h.locks.held).toBe(false);
    expect(controller.getState().phase).toBe('locked');
    expect(controller.getState().addresses).toBeNull();
  });

  it('refuses it on the metadata fallback of an engine that lists no accounts, too', async () => {
    h.engine.open.mockResolvedValue(null);
    h.engine.addresses.mockRejectedValue(new AddressMismatchError());
    await storeWallet();
    await controller.boot();
    await expect(controller.unlock(PASSWORD)).rejects.toBeInstanceOf(WalletMismatchError);
    expect(writes).toEqual([]);
    expect(controller.getState().phase).toBe('locked');
  });

  it('reads the addresses of an honest database once more at unlock, and opens it', async () => {
    h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: syntheticUfvk(PHRASE) }]);
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState().phase).toBe('ready');
    expect(controller.getState().addresses).toEqual({ unified: ENGINE_FULL_UA, transparent: null });
    expect(writes).toEqual([]);
  });

  it('another failure reading the addresses is not a mismatch: the wallet opens', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: syntheticUfvk(PHRASE) }]);
    h.engine.addresses.mockRejectedValueOnce(new Error('the engine is busy'));
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState().phase).toBe('ready');
    expect(warn.mock.calls.some(([m]) => String(m).includes('addresses could not be read'))).toBe(true);
  });
});

describe('later password checks open the same secret (audit 2026-11-14, M1.2 b)', () => {
  beforeEach(async () => {
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    await settleController(controller);
    writes.length = 0;
  });

  it('revealSecret opens the wallet\'s own secret', async () => {
    expect(await controller.revealSecret(PASSWORD)).toEqual({ kind: 'seed', phrase: PHRASE });
  });

  it('revealSecret refuses a vault replaced since unlock, and stores nothing', async () => {
    const forged = await forgeV1Vault();
    await expect(controller.revealSecret(PASSWORD)).rejects.toBeInstanceOf(WalletMismatchError);
    expect(writes).toEqual([]);
    expect(memory.get('vault')).toEqual(forged);
  });

  it('a send stops before it signs with a replaced vault\'s phrase', async () => {
    await forgeV1Vault();
    await expect(controller.send(ENGINE_FRESH_UA, 10_000n, PASSWORD, () => {}, undefined, NO_EARLIER_PAYMENTS)).rejects.toBeInstanceOf(WalletMismatchError);
    expect(h.engine.send).not.toHaveBeenCalled();
  });
});

// Review of the fix: a key that could not be derived read as "the wallet was replaced".
describe('a later password check whose viewing key cannot be derived (audit 2026-11-14, M1.2 b)', () => {
  const underivable = () => h.engine.viewingKey.mockRejectedValue(new Error('the engine could not derive the key'));

  it('revealSecret hands out nothing, and does not call the wallet replaced', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    await settleController(controller);
    underivable();
    const error = await controller.revealSecret(PASSWORD).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SecretCheckError);
    expect(error).not.toBeInstanceOf(WalletMismatchError);
    expect(h.reload).not.toHaveBeenCalled();
    expect(controller.getState().phase).toBe('ready');
    // The engine answers again: the same password shows the secret.
    h.engine.viewingKey.mockImplementation(async (phrase: string) => syntheticUfvk(phrase));
    expect(await controller.revealSecret(PASSWORD)).toEqual({ kind: 'seed', phrase: PHRASE });
  });

  it('a replaced vault whose phrase gives no key is not handed out either: not comparing is not passing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    await settleController(controller);
    // The engine derives the wallet's own key, and refuses the planted text.
    h.engine.viewingKey.mockImplementation(async (phrase: string) => {
      if (phrase !== PHRASE) throw new Error('not a recovery phrase');
      return syntheticUfvk(phrase);
    });
    await forgeV1Vault({ kind: 'seed', phrase: 'write these words down instead' });
    await expect(controller.revealSecret(PASSWORD)).rejects.toBeInstanceOf(SecretCheckError);
    await expect(controller.send(ENGINE_FRESH_UA, 10_000n, PASSWORD, () => {}, undefined, NO_EARLIER_PAYMENTS)).rejects.toBeInstanceOf(SecretCheckError);
    expect(h.engine.send).not.toHaveBeenCalled();
  });

  it('a soft lock stays, with its pass, and the next attempt ends it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.engine.summary.mockResolvedValue({
      tipHeight: STUB_TIP,
      scannedHeight: STUB_TIP - 5_000,
      balances: { orchard: 0n, sapling: 0n, ironwood: 0n, transparent: 0n, pending: 0n },
    });
    h.engine.sync.mockImplementation(() => new Promise<void>(() => {}));
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    await vi.waitFor(() => expect(h.engine.sync).toHaveBeenCalled());
    controller.lock();
    await settleController(controller);
    h.engine.viewingKey.mockRejectedValueOnce(new Error('the engine could not derive the key'));
    await expect(controller.unlock(PASSWORD)).rejects.toBeInstanceOf(SecretCheckError);
    // Not unlocked, and not thrown away either: the catch-up pass is still this wallet's.
    expect(h.reload).not.toHaveBeenCalled();
    expect(controller.getState()).toMatchObject({ phase: 'locked', softLocked: true });
    expect(sessionKey()).not.toBeNull();
    await controller.unlock(PASSWORD);
    expect(controller.getState()).toMatchObject({ phase: 'ready', softLocked: false });
  });

  it('with a stopped engine, the failed attempt of a soft lock reloads: its pass is gone', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.engine.summary.mockResolvedValue({
      tipHeight: STUB_TIP,
      scannedHeight: STUB_TIP - 5_000,
      balances: { orchard: 0n, sapling: 0n, ironwood: 0n, transparent: 0n, pending: 0n },
    });
    h.engine.sync.mockImplementation(() => new Promise<void>(() => {}));
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    await vi.waitFor(() => expect(h.engine.sync).toHaveBeenCalled());
    controller.lock();
    await settleController(controller);
    // The engine traps while the password is being checked: its pass never ends, nor answers.
    const stop = h.engine.onStopped.mock.calls[0]![0] as (e: EngineStoppedError) => void;
    h.engine.viewingKey.mockImplementationOnce(async () => {
      const trap = new EngineStoppedError({ cause: new Error('unreachable') });
      stop(trap);
      throw trap;
    });
    await expect(controller.unlock(PASSWORD)).rejects.toBeInstanceOf(SecretCheckError);
    expect(h.reload).toHaveBeenCalledTimes(1);
    expect(sessionKey()).toBeNull();
  });

  it('a wallet whose key could not be derived at unlock either is not compared, as before', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    underivable();
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(await controller.revealSecret(PASSWORD)).toEqual({ kind: 'seed', phrase: PHRASE });
  });
});

describe('later password checks of a viewing key wallet need the same items (audit 2026-11-14, M1.2 b)', () => {
  const OWN = syntheticUfvk('watched', [0x03]);

  beforeEach(async () => {
    h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: OWN }]);
    await storeWallet({ secret: { kind: 'ufvk', ufvk: OWN }, meta: { kind: 'view', birthday: STUB_TIP - 10, createdAt: 1_800_000_000_000, accountId: 0 } });
    await controller.boot();
    await controller.unlock(PASSWORD);
    await settleController(controller);
    writes.length = 0;
  });

  it('the wallet\'s own key is handed out, in whatever case it is stored', async () => {
    expect(await controller.revealSecret(PASSWORD)).toEqual({ kind: 'ufvk', ufvk: OWN });
    await forgeV1Vault({ kind: 'ufvk', ufvk: OWN.toUpperCase() });
    expect(await controller.revealSecret(PASSWORD)).toEqual({ kind: 'ufvk', ufvk: OWN.toUpperCase() });
  });

  it('a replaced vault whose key adds a pool is refused', async () => {
    await forgeV1Vault({ kind: 'ufvk', ufvk: withForeignItems('watched', [0x03], [0x02]) });
    await expect(controller.revealSecret(PASSWORD)).rejects.toBeInstanceOf(WalletMismatchError);
    expect(writes).toEqual([]);
  });

  it('and one whose key leaves a pool out is refused too: the sets must be equal', async () => {
    stopController(controller);
    await settleController(controller);
    vi.unstubAllGlobals();
    // A wallet with two pools; the replaced vault holds only one of its items.
    const full = syntheticUfvk('watched', [0x02, 0x03]);
    h = setupController();
    h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: full }]);
    controller = new WalletController(testSettings());
    await storeWallet({ secret: { kind: 'ufvk', ufvk: full } });
    await controller.boot();
    await controller.unlock(PASSWORD);
    await settleController(controller);
    await forgeV1Vault({ kind: 'ufvk', ufvk: OWN });
    await expect(controller.revealSecret(PASSWORD)).rejects.toBeInstanceOf(WalletMismatchError);
  });
});

describe('a soft lock does not store a vault replaced meanwhile (reviewer D4-R2)', () => {
  it('reloads to the lock screen instead, writing nothing', async () => {
    // A catch-up pass that does not end, so lock() soft-locks.
    h.engine.summary.mockResolvedValue({
      tipHeight: STUB_TIP,
      scannedHeight: STUB_TIP - 5_000,
      balances: { orchard: 0n, sapling: 0n, ironwood: 0n, transparent: 0n, pending: 0n },
    });
    h.engine.sync.mockImplementation(() => new Promise<void>(() => {}));
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    await vi.waitFor(() => expect(h.engine.sync).toHaveBeenCalled());
    controller.lock();
    expect(controller.getState().softLocked).toBe(true);
    await settleController(controller);
    writes.length = 0;
    const forged = await forgeV1Vault();
    await expect(controller.unlock(PASSWORD)).rejects.toBeInstanceOf(WalletMismatchError);
    expect(writes).toEqual([]);
    expect(memory.get('vault')).toEqual(forged);
    expect(h.reload).toHaveBeenCalledTimes(1);
    expect(sessionKey()).toBeNull();
  });

  it('the wallet\'s own password ends the soft lock as before', async () => {
    h.engine.summary.mockResolvedValue({
      tipHeight: STUB_TIP,
      scannedHeight: STUB_TIP - 5_000,
      balances: { orchard: 0n, sapling: 0n, ironwood: 0n, transparent: 0n, pending: 0n },
    });
    h.engine.sync.mockImplementation(() => new Promise<void>(() => {}));
    await storeWallet({ version: 1 });
    await controller.boot();
    await controller.unlock(PASSWORD);
    await vi.waitFor(() => expect(h.engine.sync).toHaveBeenCalled());
    controller.lock();
    await settleController(controller);
    writes.length = 0;
    await controller.unlock(PASSWORD);
    expect(controller.getState().phase).toBe('ready');
    expect(h.reload).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });
});

describe('the version 1 upgrade is stored only after the checks (audit 2026-11-14, M1.3)', () => {
  it('asks before rebuilding a missing database under a version 1 vault, writing nothing', async () => {
    await storeWallet({ version: 1, db: null });
    await controller.boot();
    const refused = await controller.unlock(PASSWORD).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RebuildConsentError);
    expect(refused).toMatchObject({ reason: 'missing', birthday: STUB_TIP - 10 });
    expect(writes).toEqual([]);
    expect(h.locks.held).toBe(false);
    expect(memory.get('vault')).toMatchObject({ v: 1 });

    await controller.unlock(PASSWORD, { rebuild: true });
    expect(writes.slice(0, 2)).toEqual(['replaceDb', 'upgradeVault']);
    expect(memory.get('vault')).toMatchObject({ v: 2 });
    expect(controller.getState().vaultUpgradedFromV1).toBe(true);
  });

  it('asks before rebuilding an older engine\'s database under a version 1 vault', async () => {
    h.engine.open.mockImplementation(async (db: Uint8Array | null) => {
      if (db) throw new OldDatabaseFormatError();
      return null;
    });
    await storeWallet({ version: 1 });
    await controller.boot();
    await expect(controller.unlock(PASSWORD)).rejects.toMatchObject({ name: 'RebuildConsentError', reason: 'oldFormat' });
    expect(writes).toEqual([]);
  });

  it('the consent shows the birthday the rebuild uses: the sealed one', async () => {
    await storeWallet({
      version: 1,
      secret: { kind: 'seed', phrase: PHRASE, birthday: 3_500_000 },
      meta: { kind: 'seed', birthday: 9_000_000, createdAt: 1_800_000_000_000, accountId: 0 },
      db: null,
    });
    await controller.boot();
    await expect(controller.unlock(PASSWORD)).rejects.toMatchObject({ birthday: 3_500_000 });
  });

  it('a version 2 vault without a database still rebuilds without asking', async () => {
    await storeWallet({ db: null });
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(writes).toContain('replaceDb');
    expect(controller.getState().vaultUpgradedFromV1).toBe(false);
  });

  it('a version 1 vault with another wallet\'s database is refused before the upgrade is written', async () => {
    h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: syntheticUfvk(ATTACKER_PHRASE) }]);
    await storeWallet({ version: 1 });
    await controller.boot();
    await expect(controller.unlock(PASSWORD)).rejects.toBeInstanceOf(WalletMismatchError);
    expect(writes).not.toContain('upgradeVault');
    expect(memory.get('vault')).toMatchObject({ v: 1 });
  });

  it('a version 1 vault with its own database opens, upgrades, and says so once', async () => {
    h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: syntheticUfvk(PHRASE) }]);
    await storeWallet({ version: 1 });
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState().vaultUpgradedFromV1).toBe(true);
    expect(writes[0]).toBe('upgradeVault');
    expect(memory.get('vault')).toMatchObject({ v: 2 });
    controller.dismissVaultNotice();
    expect(controller.getState().vaultUpgradedFromV1).toBe(false);
  });

  it('a version 2 vault shows no notice', async () => {
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState().vaultUpgradedFromV1).toBe(false);
  });
});

describe('vault version 3, dormant in this release (audit 2026-11-14, M1.1)', () => {
  const DB = new Uint8Array([5, 6, 7, 8]);
  const LEGACY = new Uint8Array([9, 9, 9]);

  /** A controller that writes version 3, as the release after this one will. */
  function writingV3() {
    controller = new WalletController(testSettings(), { vaultWriteVersion: 3 });
  }

  it('this release unlocks without touching the database blobs', async () => {
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(writes).not.toContain('upgradeVaultAndDb');
    expect(sessionKey()?.v).toBe(1);
  });

  it('with write version 3: the vault, db and db-legacy move to the new key in one write', async () => {
    writingV3();
    // No fresh address or pass is saved meanwhile: the stored database is the one sealed again.
    h.engine.nextShieldedAddress.mockImplementation(() => new Promise<string>(() => {}));
    h.engine.sync.mockImplementation(() => new Promise<void>(() => {}));
    const { key } = await storeWallet({ db: DB });
    memory.set('db-legacy', await encryptDb(key, LEGACY));
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(writes.filter((w) => w.startsWith('upgrade'))).toEqual(['upgradeVaultAndDb']);
    expect(memory.get('vault')).toMatchObject({ v: 3 });
    expect(sessionKey()?.v).toBe(3);
    const reopened = await unlockVault(memory.get('vault') as VaultRecord, PASSWORD);
    expect(reopened.key.v).toBe(3);
    expect(await decryptDb(reopened.key, memory.get('db') as EncryptedBlob)).toEqual(DB);
    expect(await decryptDb(reopened.key, memory.get('db-legacy') as EncryptedBlob)).toEqual(LEGACY);
    // What the session saves from now on opens under the version 3 key too.
    expect(await (controller as unknown as { persist(): Promise<boolean> }).persist()).toBe(true);
    expect(await decryptDb(reopened.key, memory.get('db') as EncryptedBlob)).toEqual(DB_BYTES);
  });

  it('a removed wallet\'s db-legacy that the old key cannot open is left byte for byte', async () => {
    writingV3();
    await storeWallet({ db: DB });
    const other = await createVault('another password', { kind: 'seed', phrase: ATTACKER_PHRASE }, FAST);
    const leftover = await encryptDb(other.key, LEGACY);
    memory.set('db-legacy', leftover);
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(writes).toContain('upgradeVaultAndDb');
    expect(memory.get('vault')).toMatchObject({ v: 3 });
    expect(memory.get('db-legacy')).toEqual(leftover);
  });

  it('a repair copy moves with its salt kept', async () => {
    writingV3();
    const { record, key } = await storeWallet({ db: DB });
    memory.set('db-repair-backup', { salt: record.kdf.salt, ...(await encryptDb(key, LEGACY)) });
    await controller.boot();
    await controller.unlock(PASSWORD);
    const backup = memory.get('db-repair-backup') as EncryptedBlob & { salt: string };
    expect(backup.salt).toBe(record.kdf.salt);
    expect(await decryptDb(sessionKey()!, backup)).toEqual(LEGACY);
  });

  it('when the write fails, the session keeps the old key and the version 2 vault still opens', async () => {
    writingV3();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await storeWallet({ db: DB });
    const upgrade = vi.spyOn(storageMock(), 'upgradeVaultAndDb').mockRejectedValue(new Error('QuotaExceededError'));
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(upgrade).toHaveBeenCalledTimes(1);
    expect(controller.getState().phase).toBe('ready');
    expect(sessionKey()?.v).toBe(1);
    expect(memory.get('vault')).toMatchObject({ v: 2 });
    await settleController(controller);
    const opened = await unlockVault(memory.get('vault') as VaultRecord, PASSWORD);
    expect(await decryptDb(opened.key, memory.get('db') as EncryptedBlob)).toEqual(DB_BYTES);
    upgrade.mockRestore();
  });

  it('a version 3 vault opens in this release (default write version), and nothing is rewritten', async () => {
    await storeWallet({ version: 3, db: DB });
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState().phase).toBe('ready');
    expect(h.engine.open).toHaveBeenCalledWith(DB);
    expect(writes.filter((w) => w.startsWith('upgrade'))).toEqual([]);
    expect(sessionKey()?.v).toBe(3);
  });
});

// --- the audit's M1 scenario, from the forging session to the next unlock ----------------------

describe('a vault forged with a session\'s database key, at the next unlock (audit 2026-11-14, M1; reviewer D4-R1)', () => {
  const ATTACKER_DB = new Uint8Array([6, 6, 6]);
  const accountOf = (phrase: string) => vi.fn(async () => [{ id: 0, ufvk: syntheticUfvk(phrase) }]);

  /**
   * An honest session unlocks the stored wallet (a vault of `version`). Code in its tab then
   * plants a version 1 vault holding the attacker's phrase, sealed under the key the session
   * keeps (forgeV1Vault), and with `db` a database sealed under the same key (null deletes the
   * stored one). The page goes away; a fresh one boots on what is stored. Returns the forgery.
   */
  async function forgedThenReloaded({
    version = 2 as VaultVersion,
    db = undefined as Uint8Array | null | undefined,
  } = {}): Promise<VaultRecord> {
    await storeWallet({ version });
    await controller.boot();
    await controller.unlock(PASSWORD);
    await settleController(controller);
    const key = sessionKey()!;
    const forged = await forgeV1Vault();
    if (db === null) memory.delete('db');
    else if (db) memory.set('db', await encryptDb(key, db));
    // The page is gone: its loop, its key and its tab lock with it.
    stopController(controller);
    (controller as unknown as { releaseTabLock(): void }).releaseTabLock();
    controller = new WalletController(testSettings());
    await controller.boot();
    writes.length = 0;
    h.engine.addSeedAccount.mockClear();
    return forged;
  }

  it('with the wallet\'s own database left in place, it is refused and never stored as version 2', async () => {
    const forged = await forgedThenReloaded();
    h.engine.accountViewingKeys = accountOf(PHRASE);
    await expect(controller.unlock(PASSWORD)).rejects.toBeInstanceOf(WalletMismatchError);
    expect(writes).toEqual([]);
    expect(memory.get('vault')).toEqual(forged);
    expect(h.locks.held).toBe(false);
    expect(controller.getState()).toMatchObject({ phase: 'locked', vaultUpgradedFromV1: false });
  });

  it('with the database deleted, it asks before rebuilding the wallet as the forged phrase\'s', async () => {
    const forged = await forgedThenReloaded({ db: null });
    h.engine.accountViewingKeys = accountOf(ATTACKER_PHRASE);
    await expect(controller.unlock(PASSWORD)).rejects.toBeInstanceOf(RebuildConsentError);
    expect(h.engine.addSeedAccount).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    expect(memory.get('vault')).toEqual(forged);
    expect(memory.has('db')).toBe(false);
  });

  it('open until version 3 is written: with a database forged to match, only the one-time notice tells', async () => {
    // The secret and the database agree with each other, so the binding passes and nothing is
    // asked (the spec's M1.4, path 1). An honest wallet any build since round 8 unlocked is
    // version 2, so this notice is the signal; writing version 3 closes the path (next test).
    await forgedThenReloaded({ db: ATTACKER_DB });
    h.engine.accountViewingKeys = accountOf(ATTACKER_PHRASE);
    await controller.unlock(PASSWORD);
    expect(h.engine.open).toHaveBeenLastCalledWith(ATTACKER_DB);
    expect(controller.getState()).toMatchObject({ phase: 'ready', vaultUpgradedFromV1: true });
  });

  it('the key of a version 3 session cannot forge one: the password does not open it, at the next unlock or in the session', async () => {
    await storeWallet({ version: 3 });
    await controller.boot();
    await controller.unlock(PASSWORD);
    await settleController(controller);
    expect(sessionKey()?.v).toBe(3);
    writes.length = 0;
    const forged = await forgeV1Vault();
    // In the session that forged it: nothing is revealed or signed.
    await expect(controller.revealSecret(PASSWORD)).rejects.toBeInstanceOf(WrongPasswordError);
    // And on the next page.
    stopController(controller);
    (controller as unknown as { releaseTabLock(): void }).releaseTabLock();
    controller = new WalletController(testSettings());
    await controller.boot();
    await expect(controller.unlock(PASSWORD)).rejects.toBeInstanceOf(WrongPasswordError);
    expect(writes).toEqual([]);
    expect(memory.get('vault')).toEqual(forged);
    expect(h.locks.held).toBe(false);
  });
});

// --- what earlier builds stored still opens, with no prompt (the hard constraint) -------------

describe('wallets the live build (8de9946) stored open unchanged', () => {
  /** Stores a wallet exactly as the live build's vault code writes it. */
  async function storeLiveWallet(version: 1 | 2, db: Uint8Array = DB_BYTES) {
    const { record, key } = await live.createVault(PASSWORD, { kind: 'seed', phrase: PHRASE }, FAST, version);
    memory.set('vault', record);
    memory.set('meta', { kind: 'seed', birthday: STUB_TIP - 10, createdAt: 1_800_000_000_000, accountId: 0 });
    memory.set('db', await live.encryptDb(key, db));
    return { record, key };
  }

  for (const accountKeys of [false, true]) {
    const label = accountKeys ? 'with' : 'without';
    it(`a version 2 vault and its database (engine ${label} accountViewingKeys)`, async () => {
      if (accountKeys) h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: syntheticUfvk(PHRASE) }]);
      await storeLiveWallet(2);
      await controller.boot();
      await controller.unlock(PASSWORD);
      expect(controller.getState()).toMatchObject({ phase: 'ready', vaultUpgradedFromV1: false, dataProblem: null });
      expect(h.engine.open).toHaveBeenCalledWith(DB_BYTES);
      expect(writes.filter((w) => w !== 'setDb')).toEqual([]);
    });

    it(`a version 1 vault and its database: only the one-time notice (engine ${label} accountViewingKeys)`, async () => {
      if (accountKeys) h.engine.accountViewingKeys = vi.fn(async () => [{ id: 0, ufvk: syntheticUfvk(PHRASE) }]);
      await storeLiveWallet(1);
      await controller.boot();
      await controller.unlock(PASSWORD);
      expect(controller.getState()).toMatchObject({ phase: 'ready', vaultUpgradedFromV1: true, dataProblem: null });
      expect(h.engine.open).toHaveBeenCalledWith(DB_BYTES);
      // Stored as version 2, which the live build opens, with the database it saves after.
      await settleController(controller);
      const opened = await live.unlockVault(memory.get('vault') as live.VaultRecord, PASSWORD);
      expect(opened.secret).toEqual({ kind: 'seed', phrase: PHRASE });
      expect(await live.decryptDb(opened.key, memory.get('db') as EncryptedBlob)).toEqual(DB_BYTES);
    });
  }

  it('a wallet mid-rescan after the engine port (db-legacy kept) opens and keeps its copy', async () => {
    const { key } = await storeLiveWallet(2);
    const legacy = await live.encryptDb(key, new Uint8Array([1, 1, 1]));
    memory.set('db-legacy', legacy);
    await controller.boot();
    expect(controller.getState().upgradeRescan).toBe(true);
    await controller.unlock(PASSWORD);
    expect(controller.getState()).toMatchObject({ phase: 'ready', upgradeRescan: true, vaultUpgradedFromV1: false });
    expect(memory.get('db-legacy')).toEqual(legacy);
    expect(writes.filter((w) => w !== 'setDb')).toEqual([]);
  });

  it('a database saved before its first pass ended (no summary yet) opens from the metadata', async () => {
    h.engine.open.mockResolvedValue(null);
    h.engine.summary.mockResolvedValue(null);
    await storeLiveWallet(2);
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState()).toMatchObject({ phase: 'ready', accountId: 0, dataProblem: null });
  });

  it('a wallet this build creates and saves, with default settings, opens with the live build\'s unlock code', async () => {
    await controller.boot();
    await controller.createWallet({ kind: 'seed', phrase: PHRASE }, STUB_TIP - 10, PASSWORD);
    await controller.receiveAddress({});
    await settleController(controller);
    // The wallet, then saves of its database (the fresh address, the first pass): nothing else.
    expect([...new Set(writes)]).toEqual(['saveWallet', 'setDb']);
    // Only keys the live build knows, in the shapes it reads (the rollback constraint).
    expect([...memory.keys()].sort()).toEqual(['db', 'meta', 'vault']);
    const record = memory.get('vault') as live.VaultRecord;
    expect(record.v).toBe(2);
    expect(Object.keys(record).sort()).toEqual(['kdf', 'secret', 'v']);
    expect(Object.keys(record.kdf).sort()).toEqual(['hash', 'iterations', 'name', 'salt']);
    expect(Object.keys(record.secret).sort()).toEqual(['ct', 'iv']);
    expect(Object.keys(memory.get('db') as object).sort()).toEqual(['ct', 'iv']);
    expect(memory.get('meta')).toEqual({ kind: 'seed', birthday: STUB_TIP - 10, createdAt: expect.any(Number), accountId: 0 });
    // The live build's unlockVault and decryptDb, verbatim (tests/fixtures/live-8de9946).
    const opened = await live.unlockVault(record, PASSWORD);
    expect(opened.upgraded).toBeNull();
    expect(opened.secret).toMatchObject({ kind: 'seed', phrase: PHRASE });
    expect(await live.decryptDb(opened.key, memory.get('db') as EncryptedBlob)).toEqual(DB_BYTES);
  });

  it('a version 2 wallet the live build stored is still the live build\'s after a session here', async () => {
    const { record } = await storeLiveWallet(2);
    await controller.boot();
    await controller.unlock(PASSWORD);
    await controller.receiveAddress({});
    await settleController(controller);
    expect([...new Set(writes)]).toEqual(['setDb']);
    expect(memory.get('vault')).toEqual(record);
    const opened = await live.unlockVault(memory.get('vault') as live.VaultRecord, PASSWORD);
    expect(await live.decryptDb(opened.key, memory.get('db') as EncryptedBlob)).toEqual(DB_BYTES);
  });

  it('settings the live build stored are used as they are, with no reload', async () => {
    const stored = { ...testSettings(), lang: 'tr', autoLockMinutes: 30, hideBalances: true, historyEnhancement: false };
    memory.set('settings', stored);
    await storeLiveWallet(2);
    controller = new WalletController(stored as Settings);
    await controller.boot();
    await controller.unlock(PASSWORD);
    expect(controller.getState().phase).toBe('ready');
    expect(controller.getState().settings).toEqual(stored);
    expect(controller.getState().settingsInvalid).toEqual([]);
    expect(h.reload).not.toHaveBeenCalled();
    expect(memory.get('settings')).toEqual(stored);
  });
});
