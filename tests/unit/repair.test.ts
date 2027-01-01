import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DB_BYTES,
  ENGINE_FRESH_UA,
  PASSWORD,
  PHRASE,
  STUB_TIP,
  failNext,
  memory,
  settleController,
  setupController,
  stopController,
  storeWallet,
  testSettings,
  writes,
  type Harness,
} from './helpers/controller-harness';
import * as live from '../fixtures/live-8de9946/vault';

vi.mock('../../src/lib/storage', async () => (await import('./helpers/controller-harness')).storageModule());
vi.mock('../../src/engine', async (importOriginal) =>
  (await import('./helpers/controller-harness')).engineModule(await importOriginal()),
);

import {
  RebuildConsentError,
  RepairConsentError,
  RepairRefusedError,
  RepairRescanError,
  WalletController,
  WalletDataError,
} from '../../src/state/controller';
import { OldDatabaseFormatError, RepairableWalletError, ServerDataRefusedError, type Summary } from '../../src/engine';
import { tipCeiling } from '../../src/engine/webzjs-upgrades';
import { NO_EARLIER_PAYMENTS } from '../../src/lib/earlierPayments';
import { storage } from '../../src/lib/storage';
import { decryptDb, encryptDb, type DbKey, type EncryptedBlob, type VaultRecord } from '../../src/lib/vault';

// The opt-in repair rescan (audit 2026-11-14, REPAIR; reviewer issues D4-R4, D4-R9): the offer
// is raised and shown, never acted on; repairWallet() replaces the stored database, keeps the
// one from before and the account's id in one write, or leaves everything as it was.

const RESCAN_FROM = STUB_TIP - 10;
/** What the stub engine exports once repaired. */
const REPAIRED = new Uint8Array([9, 8, 7, 6, 5]);
const BALANCES = { orchard: 0n, sapling: 0n, ironwood: 0n, transparent: 0n, pending: 0n };
const AT_TIP: Summary = { tipHeight: STUB_TIP, scannedHeight: STUB_TIP, balances: BALANCES };
const FAR_BEHIND: Summary = { tipHeight: STUB_TIP, scannedHeight: STUB_TIP - 5_000, balances: BALANCES };

const treeConflict = () =>
  new RepairableWalletError('TreeConflict', null, { cause: new Error('TreeConflict: Inserted root conflicts with existing root') });
const outOfRange = () =>
  new RepairableWalletError('ValueOutOfRange', null, { cause: new Error('ValueOutOfRange: notes sum above MAX_MONEY') });
const walletBusy = () => Object.assign(new Error('WalletBusy: the wallet database is in use'), { code: 'WalletBusy' });

let h: Harness;
let controller: WalletController;

/** The controller's private parts the tests reach into, on purpose (as the harness does). */
const inner = () =>
  controller as unknown as { syncing: boolean; key: DbKey | null; persisting: Promise<unknown>; kickSync(): void };

/** Waits, in real time, until `cond` holds; fake timers do not advance meanwhile. */
async function until(cond: () => boolean, what: string): Promise<void> {
  const end = performance.now() + 3_000;
  while (!cond()) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Until no pass runs and every save has landed. */
async function idle(): Promise<void> {
  await until(() => !inner().syncing, 'the pass to end');
  await inner().persisting;
  await new Promise((resolve) => setImmediate(resolve));
}

/** Fake time for the sync loop only; crypto and setImmediate stay real. */
function fakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(1_800_000_000_000);
}

/** Lets `ms` of fake time pass, a step at a time, so every pass in it runs to its end. */
async function elapse(ms: number, step = 5_000): Promise<void> {
  for (let t = 0; t < ms; t += step) await vi.advanceTimersByTimeAsync(step);
}

async function openWallet(options: Parameters<typeof storeWallet>[0] = {}) {
  const stored = await storeWallet(options);
  await controller.boot();
  await controller.unlock(PASSWORD);
  return stored;
}

/** Everything stored, as a copy: what "byte for byte as before" is compared with. */
const snapshot = () => structuredClone(Object.fromEntries(memory));

/**
 * The stub engine as a wallet that needs a repair: every pass fails with TreeConflict until
 * repair() has run; after it the export is another database and there is no summary until a
 * pass has ended. `hold()` parks the next passes until `release()`.
 */
function brokenWallet(after: Summary = AT_TIP) {
  const model = { repaired: false, synced: false, held: false, release: () => {}, gate: Promise.resolve() };
  h.engine.repair.mockImplementation(async () => {
    model.repaired = true;
    model.synced = false;
    return { rescanFrom: RESCAN_FROM };
  });
  h.engine.exportDb.mockImplementation(async () => (model.repaired ? REPAIRED : DB_BYTES).slice());
  h.engine.sync.mockImplementation(async () => {
    if (!model.repaired) throw treeConflict();
    await model.gate;
    model.synced = true;
  });
  h.engine.summary.mockImplementation(async () => (model.repaired && !model.synced ? null : after));
  return Object.assign(model, {
    hold() {
      model.gate = new Promise<void>((resolve) => (model.release = resolve));
    },
  });
}

const offer = () => controller.getState().repairOffer;
const backup = () => memory.get('db-repair-backup') as { salt: string; iv: string; ct: string } | undefined;

beforeEach(() => {
  h = setupController({ repair: vi.fn(async () => ({ rescanFrom: RESCAN_FROM })) });
  controller = new WalletController(testSettings());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  stopController(controller);
  vi.useRealTimers();
  await settleController(controller);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a wallet with no problem never sees a repair', () => {
  it('pass after pass: no offer, no rescan mark, nothing repaired or stored for one', async () => {
    fakeClock();
    await openWallet();
    for (let pass = 0; pass < 5; pass++) {
      await idle();
      await elapse(30_000);
    }
    await idle();
    expect(h.engine.sync.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(controller.getState()).toMatchObject({ repairOffer: null, repairRescan: null, repairing: false, dataProblem: null });
    expect(h.engine.repair).not.toHaveBeenCalled();
    expect([...new Set(writes)]).toEqual(['setDb']);
    expect([...memory.keys()].sort()).toEqual(['db', 'meta', 'vault']);
  });

  it('unlocking with the repair consent given does not repair a database that opens', async () => {
    await storeWallet();
    await controller.boot();
    await controller.unlock(PASSWORD, { repair: true });
    await idle();
    expect(controller.getState()).toMatchObject({ phase: 'ready', repairRescan: null, repairOffer: null });
    expect(h.engine.repair).not.toHaveBeenCalled();
    expect(writes).not.toContain('saveRepair');
    expect(backup()).toBeUndefined();
  });
});

describe('the repair offer is raised, and never acted on', () => {
  it('TreeConflict from a pass: offered at once, still only offered six passes later', async () => {
    fakeClock();
    h.engine.sync.mockImplementation(async () => {
      throw treeConflict();
    });
    await openWallet();
    await idle();
    expect(offer()).toEqual({ reason: 'conflict', detail: 'TreeConflict: Inserted root conflicts with existing root' });
    const stored = snapshot();
    await elapse(60_000);
    expect(h.engine.sync.mock.calls.length).toBeGreaterThanOrEqual(6);
    expect(offer()?.reason).toBe('conflict');
    expect(controller.getState().sync.status).toBe('error');
    expect(h.engine.repair).not.toHaveBeenCalled();
    expect(writes).not.toContain('saveRepair');
    expect(snapshot()).toEqual(stored);
  });

  it('a good pass clears it', async () => {
    fakeClock();
    h.engine.sync.mockRejectedValueOnce(treeConflict());
    await openWallet();
    await idle();
    expect(offer()?.reason).toBe('conflict');
    await elapse(10_000);
    await idle();
    expect(offer()).toBeNull();
    expect(h.engine.repair).not.toHaveBeenCalled();
  });

  it('ValueOutOfRange from the summary: offered with the data problem, gone when a summary works', async () => {
    h.engine.sync.mockImplementation(() => new Promise<void>(() => {}));
    h.engine.open.mockResolvedValue(null);
    h.engine.summary.mockRejectedValue(outOfRange());
    await openWallet();
    expect(controller.getState().dataProblem?.reason).toBe('summary');
    expect(offer()).toEqual({ reason: 'range', detail: 'ValueOutOfRange: notes sum above MAX_MONEY' });
    h.engine.summary.mockResolvedValue(AT_TIP);
    await controller.refresh();
    expect(controller.getState().dataProblem).toBeNull();
    expect(offer()).toBeNull();
    expect(h.engine.repair).not.toHaveBeenCalled();
  });

  it('a summary that fails for another reason: offered as that', async () => {
    h.engine.sync.mockImplementation(() => new Promise<void>(() => {}));
    h.engine.open.mockResolvedValue(null);
    h.engine.summary.mockRejectedValue(new Error('Balance(Overflow)'));
    await openWallet();
    expect(offer()).toEqual({ reason: 'summary', detail: 'Balance(Overflow)' });
  });

  it('words that only read like the engine\'s code offer nothing (reviewer D4-R9)', async () => {
    fakeClock();
    h.engine.sync.mockImplementation(async () => {
      throw Object.assign(new Error('TreeConflict: a server wrote this'), { code: 'TreeConflict' });
    });
    await openWallet();
    await idle();
    await elapse(60_000);
    expect(h.engine.sync.mock.calls.length).toBeGreaterThanOrEqual(6);
    expect(offer()).toBeNull();
    expect(controller.getState().sync.status).toBe('error');
  });

  it('a refused answer of the server: named as the server\'s, never a repair offer, never a stuck sync', async () => {
    fakeClock();
    h.engine.sync.mockImplementation(async () => {
      throw new ServerDataRefusedError({ cause: new Error('ServerDataRefused: a note above MAX_MONEY') });
    });
    await openWallet();
    await idle();
    expect(controller.getState().serverRefused).toBe(true);
    expect(offer()).toBeNull();
    // Well past the stuck rule's ten passes and thirty minutes: still no offer.
    await elapse(45 * 60_000);
    expect(h.engine.sync.mock.calls.length).toBeGreaterThan(10);
    expect(controller.getState().serverRefused).toBe(true);
    expect(offer()).toBeNull();
    expect(h.engine.repair).not.toHaveBeenCalled();
    // A pass that ends well takes the notice away.
    h.engine.sync.mockImplementation(async () => {});
    await elapse(10_000);
    await idle();
    expect(controller.getState().serverRefused).toBe(false);
  });

  it('an engine that cannot repair is offered nothing', async () => {
    h = setupController();
    controller = new WalletController(testSettings());
    h.engine.sync.mockImplementation(async () => {
      throw treeConflict();
    });
    await openWallet();
    await idle();
    expect(controller.getState().sync.status).toBe('error');
    expect(offer()).toBeNull();
    await expect(controller.repairWallet()).rejects.toBeInstanceOf(RepairRefusedError);
  });
});

describe('a sync stuck on the same failure (reviewer D4-R9)', () => {
  const MIN = 60_000;
  const failing = (message: string) =>
    h.engine.sync.mockImplementation(async () => {
      throw new Error(message);
    });

  it('is offered after 30 minutes of the same failure at the same height, not before', async () => {
    fakeClock();
    failing('fake pass failure');
    await openWallet();
    await idle();
    // Ten failures and more within two minutes (the retry is 10 s): nothing.
    await elapse(2 * MIN);
    expect(h.engine.sync.mock.calls.length).toBeGreaterThanOrEqual(10);
    expect(offer()).toBeNull();
    await elapse(27 * MIN);
    expect(offer()).toBeNull();
    await elapse(2 * MIN);
    expect(offer()).toEqual({ reason: 'stuck', detail: 'fake pass failure' });
    expect(h.engine.repair).not.toHaveBeenCalled();
    expect(writes).not.toContain('saveRepair');
  });

  it('a good pass clears it, and the count starts over', async () => {
    fakeClock();
    failing('fake pass failure');
    await openWallet();
    await idle();
    await elapse(31 * MIN);
    expect(offer()?.reason).toBe('stuck');
    h.engine.sync.mockImplementation(async () => {});
    await elapse(10_000);
    await idle();
    expect(offer()).toBeNull();
    failing('fake pass failure');
    await elapse(29 * MIN);
    expect(offer()).toBeNull();
  });

  it.each([
    'Error returned from GRPC server: status: Unavailable, message: "upstream connect error", details: [], metadata: MetadataMap { headers: {} }',
    'TypeError: Failed to fetch',
  ])('transport and gRPC-status failures never count: %s', async (message) => {
    fakeClock();
    failing(message);
    await openWallet();
    await idle();
    await elapse(40 * MIN);
    expect(h.engine.sync.mock.calls.length).toBeGreaterThan(100);
    expect(offer()).toBeNull();
  });

  it('nor does any failure while the server does not answer the tip read', async () => {
    fakeClock();
    failing('fake pass failure');
    await openWallet();
    await idle();
    h.engine.latestHeight.mockRejectedValue(new Error('no answer'));
    await elapse(40 * MIN);
    expect(offer()).toBeNull();
    // It answers again: the 30 minutes count from there.
    h.engine.latestHeight.mockResolvedValue(STUB_TIP);
    await elapse(29 * MIN);
    expect(offer()).toBeNull();
    await elapse(2 * MIN);
    expect(offer()?.reason).toBe('stuck');
  });
});

describe('repairWallet()', () => {
  it('writes the repaired database, the one from before and the account in one write, then rescans', async () => {
    const model = brokenWallet();
    // Metadata from before the engine named accounts in it: the repair must record the account.
    const { record } = await openWallet({ meta: { kind: 'seed', birthday: RESCAN_FROM, createdAt: 1_800_000_000_000 } });
    await idle();
    expect(offer()?.reason).toBe('conflict');
    writes.length = 0;
    const storedBefore = memory.get('db') as EncryptedBlob;
    model.hold();

    await controller.repairWallet();

    expect(h.engine.repair).toHaveBeenCalledTimes(1);
    // One write: the database, the copy and the metadata together.
    expect(writes).toEqual(['saveRepair']);
    const key = inner().key!;
    expect(memory.get('db')).not.toEqual(storedBefore);
    expect(await decryptDb(key, memory.get('db') as EncryptedBlob)).toEqual(REPAIRED);
    expect(Object.keys(backup()!).sort()).toEqual(['ct', 'iv', 'salt']);
    expect(backup()!.salt).toBe(record.kdf.salt);
    expect(await decryptDb(key, backup()!)).toEqual(DB_BYTES);
    expect(memory.get('meta')).toEqual({ kind: 'seed', birthday: RESCAN_FROM, createdAt: 1_800_000_000_000, accountId: 0 });
    expect(memory.get('vault')).toEqual(record);

    // Rescanning: no offer, no balance yet, and nothing can be spent.
    expect(controller.getState()).toMatchObject({
      repairOffer: null,
      repairing: false,
      repairRescan: { rescanFrom: RESCAN_FROM },
      summary: null,
      dataProblem: null,
    });
    expect(controller.getState().meta?.accountId).toBe(0);
    expect(controller.getState().sync.error).toBeNull();
    await expect(controller.send(ENGINE_FRESH_UA, 10_000n, PASSWORD, () => {}, undefined, NO_EARLIER_PAYMENTS)).rejects.toBeInstanceOf(RepairRescanError);
    await expect(controller.shield(PASSWORD, () => {})).rejects.toBeInstanceOf(RepairRescanError);
    expect(h.engine.send).not.toHaveBeenCalled();
    expect(h.engine.shield).not.toHaveBeenCalled();
    expect(backup()).toBeDefined();

    // The pass reaches the tip and is saved: only then the copy goes, and spending is back.
    model.release();
    await until(() => controller.getState().repairRescan === null, 'the rescan to end');
    expect(writes).toEqual(['saveRepair', 'setDb', 'dropRepairBackup']);
    expect(backup()).toBeUndefined();
    expect(controller.getState().summary).toEqual(AT_TIP);
    await controller.send(ENGINE_FRESH_UA, 10_000n, PASSWORD, () => {}, undefined, NO_EARLIER_PAYMENTS);
    expect(h.engine.send).toHaveBeenCalledTimes(1);
    expect(h.engine.repair).toHaveBeenCalledTimes(1);
  });

  it('keeps the copy until a saved pass has reached the tip', async () => {
    const model = brokenWallet(FAR_BEHIND);
    await openWallet();
    await idle();
    await controller.repairWallet();
    await idle();
    // Saved, but thousands of blocks behind.
    expect(writes).toContain('setDb');
    expect(controller.getState().summary).toEqual(FAR_BEHIND);
    expect(backup()).toBeDefined();
    expect(controller.getState().repairRescan).not.toBeNull();

    // At the tip by the wallet's count, but the server does not say where the tip is.
    h.engine.summary.mockImplementation(async () => AT_TIP);
    h.engine.latestHeight.mockRejectedValue(new Error('no answer'));
    inner().kickSync();
    await until(() => controller.getState().summary?.scannedHeight === STUB_TIP, 'the pass');
    await idle();
    expect(backup()).toBeDefined();
    expect(controller.getState().repairRescan).not.toBeNull();
    expect(writes).not.toContain('dropRepairBackup');

    h.engine.latestHeight.mockResolvedValue(STUB_TIP);
    inner().kickSync();
    await until(() => controller.getState().repairRescan === null, 'the rescan to end');
    expect(backup()).toBeUndefined();
    expect(model.repaired).toBe(true);
    expect(h.engine.repair).toHaveBeenCalledTimes(1);
  });

  // Review of the M2 fix: the tip the controller keeps was the highest any answer of the session
  // named, so one answer above what the clock allows the chain kept "reached the tip" false for
  // the rest of the session: the copy stayed, and spending stayed refused.
  it('one tip answer above what the clock allows does not keep the copy for the rest of the session', async () => {
    brokenWallet(AT_TIP);
    await openWallet();
    await idle();
    // One server of the pool reports a tip that cannot exist yet.
    h.engine.latestHeight.mockResolvedValue(tipCeiling(new Date()) + 50_000);
    await controller.repairWallet();
    await idle();
    // Not believed, so the wallet's own count says nothing about the tip: the copy stays.
    expect(controller.getState().summary).toEqual(AT_TIP);
    expect(backup()).toBeDefined();
    expect(controller.getState().repairRescan).not.toBeNull();
    expect(controller.getState().sync.networkTip ?? 0).toBeLessThanOrEqual(tipCeiling(new Date()));

    // The next answers are honest: the rescan has reached the tip.
    h.engine.latestHeight.mockResolvedValue(STUB_TIP);
    inner().kickSync();
    await until(() => controller.getState().repairRescan === null, 'the rescan to end');
    expect(backup()).toBeUndefined();
    expect(controller.getState().sync).toMatchObject({ networkTip: STUB_TIP, catchUp: null, status: 'idle' });
    await controller.send(ENGINE_FRESH_UA, 10_000n, PASSWORD, () => {}, undefined, NO_EARLIER_PAYMENTS);
    expect(h.engine.send).toHaveBeenCalledTimes(1);
  });

  // A pass counts as having reached the tip only once it is saved: what is stored is then the
  // rescanned database, and only then the copy from before may go.
  it('a pass at the tip that was not saved drops nothing: not its own copy, not what another wallet stored', async () => {
    const model = brokenWallet(AT_TIP);
    await openWallet();
    await idle();
    model.hold();
    await controller.repairWallet();
    await inner().persisting;
    expect(backup()).toBeDefined();
    // Another tab removed this wallet and stored another, mid-rescan after an engine upgrade,
    // while the pass here was running: its save finds another vault, and writes nothing.
    await storeWallet({ password: 'another wallet here' });
    const others = { iv: 'b3RoZXIgaXY=', ct: 'b3RoZXIgY3Q=' };
    memory.set('db-legacy', others);
    writes.length = 0;
    model.release();
    await until(() => h.reload.mock.calls.length > 0, 'the reload');
    await idle();
    expect(writes).toEqual([]);
    expect(memory.get('db-legacy')).toEqual(others);
    // As far as this page knows the rescan is not done: nothing says it reached the tip.
    expect(controller.getState().repairRescan).not.toBeNull();
    expect(controller.getState().summary).toEqual(AT_TIP);
  });

  it('nor does the copy an engine upgrade kept go without a save', async () => {
    // Version 2, an older engine's database: rebuilt without asking, the old blob kept as db-legacy.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    h.engine.open.mockImplementation(async (db: Uint8Array | null) => {
      if (db) throw new OldDatabaseFormatError();
      return null;
    });
    h.engine.sync.mockImplementation(() => gate);
    await openWallet();
    await inner().persisting;
    expect(controller.getState().upgradeRescan).toBe(true);
    expect(memory.has('db-legacy')).toBe(true);
    // Replaced in another tab, by a wallet with a copy of its own.
    await storeWallet({ password: 'another wallet here' });
    const others = { iv: 'b3RoZXIgaXY=', ct: 'b3RoZXIgY3Q=' };
    memory.set('db-legacy', others);
    writes.length = 0;
    release();
    await until(() => h.reload.mock.calls.length > 0, 'the reload');
    await idle();
    expect(writes).toEqual([]);
    expect(memory.get('db-legacy')).toEqual(others);
    expect(controller.getState().upgradeRescan).toBe(true);
  });

  // The repair's export and write run in line with the saves (persist): none under way may
  // land after it with an older export, and none asked for meanwhile may overtake it.
  it('waits for a save under way, so no export from before the repair is written over the repaired database', async () => {
    brokenWallet();
    await openWallet();
    await idle();
    writes.length = 0;
    // A save (a fresh address, say) is being written: the browser has not finished it.
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => (finish = resolve));
    const setDb = storage.setDb.bind(storage);
    const spy = vi.spyOn(storage, 'setDb').mockImplementationOnce(async (blob, salt) => {
      await slow;
      return setDb(blob, salt);
    });
    const saved = (controller as unknown as { persist(): Promise<boolean> }).persist();
    await until(() => spy.mock.calls.length === 1, 'the save to reach storage');

    const repaired = controller.repairWallet();
    for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
    // Behind the save: the engine has not been asked, and nothing is written.
    expect(h.engine.repair).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    finish();
    expect(await saved).toBe(true);
    await repaired;
    expect(writes).toEqual(['setDb', 'saveRepair']);
    expect(await decryptDb(inner().key!, memory.get('db') as EncryptedBlob)).toEqual(REPAIRED);
    expect(await decryptDb(inner().key!, backup()!)).toEqual(DB_BYTES);
  });

  it('a save asked for during the repair lands after it, with the repaired database', async () => {
    const model = brokenWallet();
    await openWallet();
    await idle();
    writes.length = 0;
    let proceed!: () => void;
    const held = new Promise<void>((resolve) => (proceed = resolve));
    h.engine.repair.mockImplementation(async () => {
      await held;
      model.repaired = true;
      model.synced = false;
      return { rescanFrom: RESCAN_FROM };
    });
    model.hold();
    const repaired = controller.repairWallet();
    await until(() => h.engine.repair.mock.calls.length === 1, 'the repair to reach the engine');
    // A fresh address is recorded meanwhile: its save must not export or write before the repair has.
    const exportsBefore = h.engine.exportDb.mock.calls.length;
    const saved = (controller as unknown as { persist(): Promise<boolean> }).persist();
    for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(h.engine.exportDb.mock.calls.length).toBe(exportsBefore);
    expect(writes).toEqual([]);
    proceed();
    await repaired;
    await saved;
    expect(writes.slice(0, 2)).toEqual(['saveRepair', 'setDb']);
    expect(await decryptDb(inner().key!, memory.get('db') as EncryptedBlob)).toEqual(REPAIRED);
    model.release();
  });

  it('a second repair before the rescan ended keeps the first copy, the original', async () => {
    brokenWallet(FAR_BEHIND);
    await openWallet();
    await idle();
    await controller.repairWallet();
    await idle();
    const original = backup();
    await controller.repairWallet();
    await idle();
    expect(h.engine.repair).toHaveBeenCalledTimes(2);
    expect(backup()).toEqual(original);
    expect(await decryptDb(inner().key!, backup()!)).toEqual(DB_BYTES);
  });

  it('a wallet reopened before the next pass opens from the metadata, still rescanning', async () => {
    const model = brokenWallet();
    await openWallet({ meta: { kind: 'seed', birthday: RESCAN_FROM, createdAt: 1_800_000_000_000 } });
    await idle();
    model.hold();
    await controller.repairWallet();
    stopController(controller);

    // After a reload: the repaired database has no summary, so the engine names no account.
    h.engine.open.mockResolvedValue(null);
    const next = new WalletController(testSettings());
    h.locks.held = false;
    await next.boot();
    expect(next.getState()).toMatchObject({ phase: 'locked', repairRescan: { rescanFrom: null } });
    await next.unlock(PASSWORD);
    expect(next.getState()).toMatchObject({ phase: 'ready', accountId: 0, repairRescan: { rescanFrom: null }, dataProblem: null });
    expect(h.engine.open).toHaveBeenLastCalledWith(REPAIRED);
    await expect(next.send(ENGINE_FRESH_UA, 10_000n, PASSWORD, () => {}, undefined, NO_EARLIER_PAYMENTS)).rejects.toBeInstanceOf(RepairRescanError);
    stopController(next);
    model.release();
    await settleController(next);
  });

  it('what a repair stores still opens with the live build\'s unlock code (rollback)', async () => {
    const model = brokenWallet();
    await openWallet();
    await idle();
    model.hold();
    await controller.repairWallet();
    // The keys the live build knows, in the shapes it reads, and one more it never reads.
    expect([...memory.keys()].sort()).toEqual(['db', 'db-repair-backup', 'meta', 'vault']);
    expect(Object.keys(memory.get('db') as object).sort()).toEqual(['ct', 'iv']);
    const opened = await live.unlockVault(memory.get('vault') as live.VaultRecord, PASSWORD);
    expect(opened.upgraded).toBeNull();
    expect(await live.decryptDb(opened.key, memory.get('db') as EncryptedBlob)).toEqual(REPAIRED);
    model.release();
  });

  describe('when it fails, the wallet is as before', () => {
    it('the engine\'s repair fails: nothing stored changes, the error is passed on, the offer stands', async () => {
      brokenWallet();
      await openWallet();
      await idle();
      writes.length = 0;
      const stored = snapshot();
      h.engine.repair.mockRejectedValue(new Error('reset_for_rescan failed'));
      const passes = h.engine.sync.mock.calls.length;
      await expect(controller.repairWallet()).rejects.toThrow('reset_for_rescan failed');
      expect(snapshot()).toEqual(stored);
      expect(writes).toEqual([]);
      expect(controller.getState()).toMatchObject({ repairing: false, repairRescan: null });
      // The engine was not touched: it is not reopened.
      expect(h.engine.open).toHaveBeenCalledTimes(1);
      // The sync loop goes on, and says again what is wrong.
      await until(() => h.engine.sync.mock.calls.length > passes, 'the next pass');
      await idle();
      expect(offer()?.reason).toBe('conflict');
    });

    it('the export before it fails: the engine is never asked to repair', async () => {
      brokenWallet();
      await openWallet();
      await idle();
      writes.length = 0;
      const stored = snapshot();
      h.engine.exportDb.mockRejectedValue(new Error('out of memory'));
      await expect(controller.repairWallet()).rejects.toThrow('out of memory');
      expect(h.engine.repair).not.toHaveBeenCalled();
      expect(snapshot()).toEqual(stored);
      expect(writes).toEqual([]);
    });

    it('the write fails: nothing stored changes, and the engine goes back to the database from before', async () => {
      brokenWallet();
      await openWallet();
      await idle();
      writes.length = 0;
      const stored = snapshot();
      failNext.saveRepair = true;
      await expect(controller.repairWallet()).rejects.toThrow('the browser refused the write');
      expect(h.engine.repair).toHaveBeenCalledTimes(1);
      expect(snapshot()).toEqual(stored);
      expect(writes).toEqual([]);
      // In memory too: the engine reopened what it held before the repair.
      expect(h.engine.open).toHaveBeenCalledTimes(2);
      expect(h.engine.open).toHaveBeenLastCalledWith(DB_BYTES);
      expect(controller.getState()).toMatchObject({ repairing: false, repairRescan: null, phase: 'ready' });
      expect(h.reload).not.toHaveBeenCalled();
    });

    it('the wallet was replaced in another tab meanwhile: nothing is written, and the page reloads', async () => {
      brokenWallet();
      await openWallet();
      await idle();
      const other = (await storeWallet({ password: 'another wallet here' })).record;
      const stored = snapshot();
      writes.length = 0;
      await expect(controller.repairWallet()).rejects.toThrow(/removed or replaced/);
      expect(snapshot()).toEqual(stored);
      expect(memory.get('vault')).toEqual(other);
      expect(writes).toEqual([]);
      expect(h.reload).toHaveBeenCalledTimes(1);
    });
  });

  describe('is refused', () => {
    it('on the lock screen', async () => {
      await storeWallet();
      await controller.boot();
      await expect(controller.repairWallet()).rejects.toBeInstanceOf(RepairRefusedError);
      expect(h.engine.repair).not.toHaveBeenCalled();
    });

    it('while a payment runs', async () => {
      await openWallet();
      await idle();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      h.engine.send.mockImplementation(async () => gate);
      const sent = controller.send(ENGINE_FRESH_UA, 10_000n, PASSWORD, () => {}, undefined, NO_EARLIER_PAYMENTS);
      await until(() => h.engine.send.mock.calls.length === 1, 'the send');
      await expect(controller.repairWallet()).rejects.toBeInstanceOf(RepairRefusedError);
      expect(h.engine.repair).not.toHaveBeenCalled();
      release();
      await sent;
    });

    it('while another repair runs, and no payment starts during one', async () => {
      brokenWallet();
      await openWallet();
      await idle();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      h.engine.repair.mockImplementation(async () => {
        await gate;
        return { rescanFrom: RESCAN_FROM };
      });
      const first = controller.repairWallet();
      await until(() => h.engine.repair.mock.calls.length === 1, 'the repair');
      expect(controller.getState().repairing).toBe(true);
      await expect(controller.repairWallet()).rejects.toBeInstanceOf(RepairRefusedError);
      await expect(controller.send(ENGINE_FRESH_UA, 10_000n, PASSWORD, () => {}, undefined, NO_EARLIER_PAYMENTS)).rejects.toBeInstanceOf(RepairRescanError);
      expect(h.engine.send).not.toHaveBeenCalled();
      release();
      await first;
      expect(h.engine.repair).toHaveBeenCalledTimes(1);
    });
  });

  describe('and the database being in use', () => {
    it('waits for the running pass, and starts no other, before it asks the engine', async () => {
      let running = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      h.engine.sync.mockImplementation(async () => {
        running = true;
        await gate;
        running = false;
        throw treeConflict();
      });
      // As the engine does: refused while a pass holds the database.
      h.engine.repair.mockImplementation(async () => {
        if (running) throw walletBusy();
        return { rescanFrom: RESCAN_FROM };
      });
      await openWallet();
      await until(() => running, 'the pass');
      const repaired = controller.repairWallet();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(controller.getState().repairing).toBe(true);
      expect(h.engine.repair).not.toHaveBeenCalled();
      release();
      await repaired;
      expect(h.engine.repair).toHaveBeenCalledTimes(1);
      // One pass before the repair; none was started while it waited or ran.
      expect(writes.filter((w) => w === 'saveRepair')).toHaveLength(1);
      expect(controller.getState().repairRescan).toEqual({ rescanFrom: RESCAN_FROM });
    });

    // Review of the fix: the wait for the running pass had no bound, so behind a pass a server
    // holds open the confirmation span for ever and nothing else of the wallet could be used.
    it('gives up on a pass that does not end, refused with nothing changed, and the wallet goes on', async () => {
      let running = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      h.engine.sync.mockImplementationOnce(async () => {
        running = true;
        await gate;
        running = false;
      });
      await openWallet();
      await until(() => running, 'the pass');
      await inner().persisting;
      const stored = snapshot();
      fakeClock();
      const refused = controller.repairWallet().catch((e: unknown) => e);
      await elapse(60_000);
      // Still waiting: a pass that is only slow gets its time.
      expect(controller.getState().repairing).toBe(true);
      await elapse(10 * 60_000);
      const error = await refused;
      expect(error).toBeInstanceOf(RepairRefusedError);
      expect((error as Error).message).toMatch(/sync pass/);
      expect(h.engine.repair).not.toHaveBeenCalled();
      expect(snapshot()).toEqual(stored);
      expect(controller.getState()).toMatchObject({ phase: 'ready', repairing: false, repairRescan: null });
      // Usable again: a payment is not refused for a repair that is not running...
      await controller.send(ENGINE_FRESH_UA, 10_000n, PASSWORD, () => {}, undefined, NO_EARLIER_PAYMENTS);
      expect(h.engine.send).toHaveBeenCalledTimes(1);
      // ...and once the pass does end, the loop goes on by itself. Its save is encrypted in real
      // time, which the fake clock does not wait for: on a slow machine the minute was over
      // before the next pass was scheduled.
      release();
      await idle();
      await elapse(60_000);
      expect(h.engine.sync.mock.calls.length).toBeGreaterThan(1);
    });

    it('asks again when something else held it for a moment', async () => {
      brokenWallet();
      await openWallet();
      await idle();
      let refusals = 2;
      h.engine.repair.mockImplementation(async () => {
        if (refusals-- > 0) throw walletBusy();
        return { rescanFrom: RESCAN_FROM };
      });
      await controller.repairWallet();
      expect(h.engine.repair).toHaveBeenCalledTimes(3);
      expect(writes.filter((w) => w === 'saveRepair')).toHaveLength(1);
    });

    it('gives up after a while, with nothing changed', async () => {
      brokenWallet();
      await openWallet();
      await idle();
      const stored = snapshot();
      fakeClock();
      h.engine.repair.mockImplementation(async () => {
        throw walletBusy();
      });
      const refused = controller.repairWallet().catch((e: unknown) => e);
      await elapse(60_000, 250);
      expect(await refused).toMatchObject({ code: 'WalletBusy' });
      expect(snapshot()).toEqual(stored);
      expect(controller.getState()).toMatchObject({ repairing: false, repairRescan: null });
    });
  });
});

describe('the repair copy is never left behind', () => {
  const leftover = (salt: string) => ({ salt, iv: 'bGVmdG92ZXI=', ct: 'AAAA' });

  it('"Remove wallet" removes it', async () => {
    const model = brokenWallet();
    await openWallet();
    await idle();
    model.hold();
    await controller.repairWallet();
    expect(backup()).toBeDefined();
    await controller.wipe();
    expect([...memory.keys()]).toEqual([]);
    model.release();
  });

  it('a new wallet is never stored next to an earlier one\'s copy', async () => {
    await controller.boot();
    // Left by a wallet that a build without the key removed, after this page booted.
    memory.set('db-repair-backup', leftover('c29tZSBvdGhlciBzYWx0'));
    await controller.createWallet({ kind: 'seed', phrase: PHRASE }, STUB_TIP - 10, PASSWORD);
    expect(backup()).toBeUndefined();
    expect(controller.getState().repairRescan).toBeNull();
  });

  it('boot drops a copy that is not the stored vault\'s, and one with no vault at all', async () => {
    await storeWallet();
    memory.set('db-repair-backup', leftover('c29tZSBvdGhlciBzYWx0'));
    await controller.boot();
    expect(backup()).toBeUndefined();
    expect(controller.getState()).toMatchObject({ phase: 'locked', repairRescan: null });

    memory.clear();
    memory.set('db-repair-backup', leftover('c29tZSBvdGhlciBzYWx0'));
    const fresh = new WalletController(testSettings());
    await fresh.boot();
    expect(fresh.getState().phase).toBe('welcome');
    expect(backup()).toBeUndefined();
  });

  it('boot keeps the stored vault\'s own copy: its rescan is not done', async () => {
    const { record, key } = await storeWallet();
    const own = { salt: record.kdf.salt, ...(await encryptDb(key, DB_BYTES)) };
    memory.set('db-repair-backup', own);
    await controller.boot();
    expect(backup()).toEqual(own);
    expect(controller.getState().repairRescan).toEqual({ rescanFrom: null });
    expect(writes).toEqual([]);
  });
});

describe('unlocking a database the engine refuses to open as repairable (reviewer D4-R4)', () => {
  const refusing = () =>
    h.engine.open.mockImplementation(async (db: Uint8Array | null) => {
      if (db) throw outOfRange();
      return 0;
    });

  it('asks first, writing nothing and keeping the tab lock free', async () => {
    refusing();
    await storeWallet();
    const stored = snapshot();
    await controller.boot();
    const refused = await controller.unlock(PASSWORD).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RepairConsentError);
    expect(refused).toMatchObject({ reason: 'range', birthday: STUB_TIP - 10 });
    expect(writes).toEqual([]);
    expect(snapshot()).toEqual(stored);
    expect(h.locks.held).toBe(false);
    expect(controller.getState().phase).toBe('locked');
    expect(h.engine.repair).not.toHaveBeenCalled();
  });

  it('with the consent: rebuilds from the secret, keeps the stored database as the copy, in one write', async () => {
    refusing();
    const { record } = await storeWallet();
    const stored = memory.get('db') as EncryptedBlob;
    await controller.boot();
    h.engine.sync.mockImplementation(() => new Promise<void>(() => {}));
    h.engine.summary.mockResolvedValue(null);
    await controller.unlock(PASSWORD, { repair: true });
    expect(controller.getState()).toMatchObject({ phase: 'ready', accountId: 0, repairRescan: { rescanFrom: STUB_TIP - 10 } });
    // A fresh database, with the secret's account from the wallet's birthday.
    expect(h.engine.open).toHaveBeenLastCalledWith(null);
    expect(h.engine.addSeedAccount).toHaveBeenCalledWith(PHRASE, STUB_TIP - 10);
    expect(writes.filter((w) => w !== 'setDb')).toEqual(['saveRepair']);
    // The stored database, byte for byte, with the vault's salt.
    expect(backup()).toEqual({ salt: record.kdf.salt, iv: stored.iv, ct: stored.ct });
    expect(memory.get('db')).not.toEqual(stored);
    expect((memory.get('meta') as { accountId?: number }).accountId).toBe(0);
    expect(memory.has('db-legacy')).toBe(false);
    await expect(controller.send(ENGINE_FRESH_UA, 10_000n, PASSWORD, () => {}, undefined, NO_EARLIER_PAYMENTS)).rejects.toBeInstanceOf(RepairRescanError);
  });

  it('under a version 1 vault it is the repair that is asked for, and the vault is stored upgraded only after it', async () => {
    refusing();
    await storeWallet({ version: 1 });
    await controller.boot();
    const refused = await controller.unlock(PASSWORD).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RepairConsentError);
    expect(refused).not.toBeInstanceOf(RebuildConsentError);
    expect((memory.get('vault') as VaultRecord).v).toBe(1);
    expect(writes).toEqual([]);
    h.engine.sync.mockImplementation(() => new Promise<void>(() => {}));
    await controller.unlock(PASSWORD, { repair: true });
    expect(writes.filter((w) => w !== 'setDb')).toEqual(['saveRepair', 'upgradeVault']);
    expect(controller.getState()).toMatchObject({ phase: 'ready', vaultUpgradedFromV1: true });
  });

  it('any other failure to open is not a repair: nothing is offered, with or without the consent', async () => {
    h.engine.open.mockRejectedValue(new Error('RuntimeError: unreachable executed'));
    await storeWallet();
    await controller.boot();
    await expect(controller.unlock(PASSWORD)).rejects.toBeInstanceOf(WalletDataError);
    await expect(controller.unlock(PASSWORD, { repair: true })).rejects.toBeInstanceOf(WalletDataError);
    expect(writes).toEqual([]);
  });
});
