import { afterEach, describe, expect, it, vi } from 'vitest';

import { FakeEngine, type FakeKnobs } from '../../src/engine/fake';
import { AddressMismatchError, RepairableWalletError, ServerDataRefusedError, SpendRefusedError } from '../../src/engine/types';

// The fake engine's repair, and the knobs that put a wallet in need of one (audit 2026-11-14,
// ERR-CODES, REPAIR): what the UI tests of the repair offer will drive. The errors go through
// the adapter's own mapping (src/engine/webzjs-errors.ts walletError), as WebzjsEngine's do.

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
/** Near the fake's tip (3,533,800), so its passes are short. */
const BIRTHDAY = 3_533_790;
const AUTH = { phrase: PHRASE, beforeBroadcast: async () => {} };

const knobs = () => (globalThis as { __fakeEngine?: FakeKnobs }).__fakeEngine;
const setKnobs = (k: FakeKnobs) => {
  (globalThis as { __fakeEngine?: FakeKnobs }).__fakeEngine = k;
};

async function wallet(db: Uint8Array | null = null) {
  const engine = new FakeEngine();
  const repair = vi.spyOn(engine, 'repair');
  const opened = await engine.open(db);
  const id = db ? 0 : await engine.addSeedAccount(PHRASE, BIRTHDAY);
  return { engine, id, opened, repair };
}

afterEach(() => {
  delete (globalThis as { __fakeEngine?: FakeKnobs }).__fakeEngine;
});

describe('FakeEngine.repair', () => {
  it('a healthy wallet: nothing calls repair, and it only sends the scan back to the birthday', async () => {
    const { engine, id, repair } = await wallet();
    await engine.sync();
    const before = await engine.summary(id);
    expect(before?.scannedHeight).toBe(3_533_800);
    const history = await engine.history(id, 10);
    expect(repair).not.toHaveBeenCalled();

    expect(await engine.repair()).toEqual({ rescanFrom: BIRTHDAY });
    // No summary until the next pass, as after the engine's reset_for_rescan.
    expect(await engine.summary(id)).toBeNull();
    expect(knobs()?.repairs).toBe(1);
    await engine.sync();
    expect(await engine.summary(id)).toEqual(before);
    expect(await engine.history(id, 10)).toEqual(history);
    expect(repair).toHaveBeenCalledTimes(1);
  });

  it('TreeConflict: every pass fails with a RepairableWalletError until the database is repaired', async () => {
    setKnobs({ walletData: 'TreeConflict' });
    const { engine, id, repair } = await wallet();
    for (let pass = 0; pass < 2; pass++) {
      const e = await engine.sync().catch((x: unknown) => x);
      expect(e).toBeInstanceOf(RepairableWalletError);
      expect(e).toMatchObject({ code: 'TreeConflict', height: null });
      expect((e as Error).message).toMatch(/^TreeConflict: /);
    }
    // Neither open() nor sync() repaired on its own.
    expect(repair).not.toHaveBeenCalled();
    expect(knobs()?.repairs).toBeUndefined();

    expect(await engine.repair()).toEqual({ rescanFrom: BIRTHDAY });
    await engine.sync();
    expect((await engine.summary(id))?.balances.ironwood).toBe(125_000_000n);

    // Saved and opened again (a reload): still repaired, though the knob is still set.
    const again = await wallet(await engine.exportDb());
    expect(again.opened).toBe(0);
    await again.engine.sync();
    expect(again.repair).not.toHaveBeenCalled();
  });

  it('ValueOutOfRange: passes go on, the summary fails, and open() names no account', async () => {
    setKnobs({ walletData: 'ValueOutOfRange' });
    const { engine, id } = await wallet();
    // Before the first pass there is no summary, as ever.
    expect(await engine.summary(id)).toBeNull();
    await engine.sync();
    const e = await engine.summary(id).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RepairableWalletError);
    expect(e).toMatchObject({ code: 'ValueOutOfRange', height: null });

    const reopened = await wallet(await engine.exportDb());
    expect(reopened.opened).toBeNull();
    await expect(reopened.engine.summary(0)).rejects.toBeInstanceOf(RepairableWalletError);
    expect(reopened.repair).not.toHaveBeenCalled();

    await reopened.engine.repair();
    expect(await reopened.engine.summary(0)).toBeNull();
    await reopened.engine.sync();
    expect((await reopened.engine.summary(0))?.balances.transparent).toBe(50_000_000n);
    // The spend path is untouched by all this.
    await expect(reopened.engine.shield(0, AUTH)).resolves.toBeUndefined();
  });

  // Review of the audit fixes, item 3: what a server sends and the engine refuses is not a
  // wallet to repair. The knob is the server, not the wallet: with it gone (another server) the
  // same wallet syncs, and nothing was ever repaired.
  it('serverDataRefused: every pass fails with a ServerDataRefusedError, and the wallet is healthy', async () => {
    const { engine, id, repair } = await wallet();
    await engine.sync();
    const before = await engine.summary(id);
    setKnobs({ serverDataRefused: true });
    for (let pass = 0; pass < 2; pass++) {
      const e = await engine.sync().catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ServerDataRefusedError);
      expect(e).not.toBeInstanceOf(RepairableWalletError);
      expect((e as Error).message).toMatch(/lightwalletd server .* ServerDataRefused: /);
    }
    // The stored wallet is as it was: the summary still answers, and so does a save.
    expect(await engine.summary(id)).toEqual(before);
    setKnobs({});
    await engine.sync();
    expect(await engine.summary(id)).toEqual(before);
    expect(repair).not.toHaveBeenCalled();
    expect(knobs()?.repairs).toBeUndefined();
  });

  // Review of the M2 fix: the engine builds nothing on a chain tip it has not scanned up to.
  it('refuseSpend TipNotScanned: a spend is refused while building, as still syncing', async () => {
    const { engine, id } = await wallet();
    await engine.sync();
    setKnobs({ refuseSpend: 'TipNotScanned' });
    const stages: string[] = [];
    const e = await engine.shield(id, { ...AUTH, onStage: (s) => stages.push(s) }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SpendRefusedError);
    expect((e as SpendRefusedError).refusal).toEqual({ reason: 'stillSyncing' });
    expect((e as Error).message).toMatch(/^TipNotScanned: /);
    expect(stages).toEqual(['building']);
    // Once the wallet has caught up the same spend goes through.
    setKnobs({});
    await expect(engine.shield(id, AUTH)).resolves.toBeUndefined();
  });

  // What the UI tests of these two lines drive: the texts carry no code, so the adapter reads them.
  it('refuseSpend TransactionTooLarge, RecipientAddressExpiry: a payment is refused while building', async () => {
    // An Orchard receiver in ZIP 316 Revision 2's encoding (tests/unit/address.test.ts).
    const zu = 'zu14sq39mn3qlskk3qammfkm6wlsrvryegkxc70fjnkf5qppaeeyleaatlzvfxntsdcs5sxmflswm7vps4tru6frl4ctj5dklq7kqq7mker';
    const { engine, id } = await wallet();
    await engine.sync();
    const before = await engine.history(id, 10);
    for (const [refuseSpend, reason] of [
      ['TransactionTooLarge', 'tooLarge'],
      ['RecipientAddressExpiry', 'addressExpired'],
    ] as const) {
      setKnobs({ refuseSpend });
      const stages: string[] = [];
      const e = await engine.send(id, zu, 10_000_000n, { ...AUTH, onStage: (s) => stages.push(s) }).catch((x: unknown) => x);
      expect(e, refuseSpend).toBeInstanceOf(SpendRefusedError);
      expect((e as SpendRefusedError).refusal).toEqual({ reason });
      expect(stages).toEqual(['building']);
    }
    expect(await engine.history(id, 10)).toEqual(before);
    setKnobs({});
    await engine.send(id, zu, 10_000_000n, AUTH);
    // Paid at the shielded receiver, as to a u1 address.
    expect((await engine.history(id, 10))[0]).toMatchObject({ type: 'sent', pool: 'ironwood' });
  });

  it('is refused while a pass runs, changing nothing', async () => {
    const { engine, id } = await wallet();
    await engine.sync();
    const before = await engine.summary(id);
    setKnobs({ holdPass: true });
    const pass = engine.sync();
    await new Promise((r) => setTimeout(r, 20));
    await expect(engine.repair()).rejects.toMatchObject({ code: 'WalletBusy' });
    expect(knobs()?.repairs).toBeUndefined();
    setKnobs({});
    await pass;
    expect(await engine.summary(id)).toEqual(before);
  });
});

describe('FakeEngine open (knob openRefused)', () => {
  it('refuses a stored database with the engine\'s coded error, and still opens a fresh one', async () => {
    const { engine } = await wallet();
    const db = await engine.exportDb();
    setKnobs({ openRefused: 'ValueOutOfRange' });
    const e = await new FakeEngine().open(db).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RepairableWalletError);
    expect(e).toMatchObject({ code: 'ValueOutOfRange' });
    // What a rebuild from the secret opens.
    const fresh = await wallet();
    expect(fresh.id).toBe(0);
    expect(fresh.repair).not.toHaveBeenCalled();
  });
});

describe('FakeEngine address check', () => {
  it('refuses to hand out addresses with AddressMismatchError (knob addressMismatch)', async () => {
    const { engine, id } = await wallet();
    expect((await engine.addresses(id)).unified).toMatch(/^u1/);
    setKnobs({ addressMismatch: true });
    await expect(engine.addresses(id)).rejects.toBeInstanceOf(AddressMismatchError);
    await expect(engine.nextShieldedAddress(id)).rejects.toBeInstanceOf(AddressMismatchError);
  });
});
