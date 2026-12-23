import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { decodeLightdInfo, grpcWebUnary, type LightdInfo } from '../../src/engine/lightd';
import {
  ANCHOR_MAX_AGE_DAYS,
  WEBZJS_MISSING_UPGRADES,
  WEBZJS_UPGRADES,
  anchorAgeWarning,
  chainFloor,
  tipCeiling,
  webzjsLocalStatus,
  webzjsNetworkStatus,
} from '../../src/engine/webzjs-upgrades';
import { NU7_ACTIVATION_HEIGHT } from '../../src/lib/birthday';
import { canSpend, networkView, nextCheck, spendingDisabled } from '../../src/lib/network';

const CAPTURED = new Uint8Array(readFileSync(new URL('../fixtures/lightdinfo.bin', import.meta.url)));
// The anchor chainFloor counts from: 3,533,575 at 2026-10-28 12:50:36 UTC.
const ANCHOR = Date.UTC(2026, 9, 28, 12, 50, 36);
const DAY = 86_400_000;

/**
 * The height an honest chain has `ms` after the anchor, a little slower than it has ever run:
 * 75.4 s per block up to NU7 (mainnet's average since Blossom), 26 s from it on (target 25 s).
 */
function honestHeight(ms: number): number {
  const preNu7 = NU7_ACTIVATION_HEIGHT - 3_533_575;
  const seconds = ms / 1000;
  return seconds <= preNu7 * 75.4
    ? 3_533_575 + Math.floor(seconds / 75.4)
    : NU7_ACTIVATION_HEIGHT + Math.floor((seconds - preNu7 * 75.4) / 26);
}

const stuck: LightdInfo = {
  version: 'v0.4.0',
  vendor: 'ECC LightWalletD',
  chainName: 'main',
  consensusBranchId: '4dec4df0',
  blockHeight: 3_300_000,
  upgradeName: '',
  upgradeHeight: 0,
};

describe('WebZjs and the network it runs on', () => {
  it('keeps a floor under the real chain height, whatever the clock says', () => {
    expect(chainFloor(new Date(ANCHOR))).toBe(3_533_575);
    // A clock set back years, or only two days ahead, never lowers or raises it.
    expect(chainFloor(new Date(Date.UTC(2020, 0, 1)))).toBe(3_533_575);
    expect(chainFloor(new Date(ANCHOR + 2 * DAY))).toBe(3_533_575);
    // 80 s blocks after that, up to NU7: slower than mainnet's ~75.4 s average.
    expect(chainFloor(new Date(ANCHOR + 2 * DAY + 80_000_000))).toBe(3_533_575 + 1000);
    for (const days of [0, 1, 2, 3, 9, 10, 11, 12, 30, 120, 365, 400, 730]) {
      expect(chainFloor(new Date(ANCHOR + days * DAY)), `${days} days on`).toBeLessThanOrEqual(honestHeight(days * DAY));
      if (days > 2) expect(chainFloor(new Date(ANCHOR + days * DAY))).toBeLessThan(honestHeight((days - 2) * DAY));
    }
  });

  // Audit 2026-11-14, INFO-3: from NU7 (3,543,405) blocks are 25 s apart. A floor that went on
  // counting 80 s per block fell about 2,400 blocks further behind the chain every day, so a
  // server stuck days in the past passed for current (tipBelowClock, src/engine/lightd.ts).
  it('follows NU7\'s 25 s blocks from the activation height on', () => {
    // The blocks from the anchor up to NU7, at 80 s each; the time left, at 30 s per block.
    const preNu7Seconds = (NU7_ACTIVATION_HEIGHT - 3_533_575) * 80;
    const expected = (days: number) => NU7_ACTIVATION_HEIGHT + Math.floor(((days - 2) * 86_400 - preNu7Seconds) / 30);
    expect(chainFloor(new Date(ANCHOR + 30 * DAY))).toBeGreaterThanOrEqual(expected(30));
    expect(chainFloor(new Date(ANCHOR + 365 * DAY))).toBeGreaterThanOrEqual(expected(365));
    // Just under the activation height the pace is still 80 s; it never jumps.
    const atNu7 = ANCHOR + 2 * DAY + preNu7Seconds * 1000;
    expect(chainFloor(new Date(atNu7 - 1000))).toBe(NU7_ACTIVATION_HEIGHT - 1);
    expect(chainFloor(new Date(atNu7))).toBe(NU7_ACTIVATION_HEIGHT);
    expect(chainFloor(new Date(atNu7 + 30_000))).toBe(NU7_ACTIVATION_HEIGHT + 1);
    // A month after the anchor, a server stuck a week in the past is under the floor (before:
    // the floor was some 34,000 blocks, two weeks of them, under the chain, and it passed).
    const live = decodeLightdInfo(grpcWebUnary(CAPTURED));
    const nu7 = { ...live, consensusBranchId: '77190ad9', upgradeName: '', upgradeHeight: 0 };
    const now = new Date(ANCHOR + 30 * DAY);
    expect(webzjsNetworkStatus({ ...nu7, blockHeight: honestHeight(30 * DAY) }, now)).toMatchObject({ supported: true });
    expect(webzjsNetworkStatus({ ...nu7, blockHeight: honestHeight(23 * DAY) }, now)).toMatchObject({
      supported: false,
      behind: 'server',
      tipBelowClock: true,
    });
  });

  it('supports the network now and through NU7, whatever the clock says', () => {
    const live = decodeLightdInfo(grpcWebUnary(CAPTURED));
    // The captured answer (NU6.3, NU7 announced at 3,543,405) from a server at the anchor height.
    expect(webzjsNetworkStatus({ ...live, blockHeight: 3_533_575 }, new Date(ANCHOR))).toMatchObject({
      supported: true,
      upcoming: { name: 'NU7', height: 3_543_405, supported: true },
    });
    for (const now of [new Date(ANCHOR), new Date(Date.UTC(2020, 0, 1)), new Date(ANCHOR + 365 * DAY)]) {
      // Nothing it lacks, so the engine itself never reports itself outdated.
      expect(webzjsLocalStatus(now)).toBeNull();
      // A server stuck on NU6.1 at a height from before NU6.2 is behind, not the engine.
      expect(webzjsNetworkStatus(stuck, now)).toMatchObject({ supported: false, behind: 'server' });
    }
    // A year on, the captured answer is from a server far under the floor: that server is behind.
    expect(webzjsNetworkStatus(live, new Date(ANCHOR + 365 * DAY))).toMatchObject({ supported: false, behind: 'server' });
  });

  // NU8 (branch 42e13092) activated at 3,685,000; the engine knew it from this release on.
  it('supports NU8: announced before its height, and in force from it on', () => {
    const live = decodeLightdInfo(grpcWebUnary(CAPTURED));
    // A device clock at the anchor keeps the clock rules out of it.
    const status = (patch: object) => webzjsNetworkStatus({ ...live, ...patch }, new Date(ANCHOR + 50 * DAY));
    const announced = { consensusBranchId: '77190ad9', upgradeName: 'NU8', upgradeHeight: 3_685_000 };
    expect(status({ ...announced, blockHeight: 3_684_000 })).toMatchObject({
      supported: true,
      upcoming: { name: 'NU8', height: 3_685_000, supported: true },
    });
    const active = { consensusBranchId: '42e13092', upgradeName: '', upgradeHeight: 0 };
    expect(status({ ...active, blockHeight: 3_685_100 })).toMatchObject({ supported: true });
    // A server still on NU7's rules above the height is behind, not the engine.
    expect(status({ ...active, consensusBranchId: '77190ad9', blockHeight: 3_685_100 })).toMatchObject({ supported: false });
  });

  it('says the clock may be ahead when only the clock puts the server behind (review round 8, A-2)', () => {
    const live = decodeLightdInfo(grpcWebUnary(CAPTURED));
    const honest = { ...live, blockHeight: 3_533_575 + Math.floor((3 * DAY) / 75_400) };
    expect(webzjsNetworkStatus(honest, new Date(ANCHOR + 3 * DAY))).toMatchObject({ supported: true });
    // The same server, on a device whose clock is 30 days ahead: spending stays off (the floor
    // is what keeps a server stuck in the past from passing for current), but not on the server alone.
    const ahead = webzjsNetworkStatus(honest, new Date(ANCHOR + 33 * DAY));
    expect(ahead).toMatchObject({ supported: false, behind: 'server', tipBelowClock: true });
    expect(networkView({ status: ahead, error: null })).toEqual({ kind: 'serverBehind', clock: true });
    // A server on rules from before NU6.2 is behind whatever the clock says.
    const old = webzjsNetworkStatus(stuck, new Date(ANCHOR));
    expect(old.tipBelowClock).toBeUndefined();
    expect(networkView({ status: old, error: null })).toEqual({ kind: 'serverBehind' });
  });

  // Audit 2026-11-14, M2: the wallet's chain tip is what a server says. The ceiling is the
  // highest block the device's clock allows the chain; the engine does not sync past it.
  describe('tip ceiling', () => {
    /** The height of a chain that has kept exactly its target spacing since the anchor (75 s, then 25 s). */
    const targetHeight = (ms: number, speedup = 1): number => {
      const preNu7 = NU7_ACTIVATION_HEIGHT - 1 - 3_533_575;
      const seconds = (ms / 1000) * speedup;
      return seconds <= preNu7 * 75
        ? 3_533_575 + Math.floor(seconds / 75)
        : NU7_ACTIVATION_HEIGHT - 1 + Math.floor((seconds - preNu7 * 75) / 25);
    };

    it('is never under an honest chain while the device clock is right, or up to a day behind', () => {
      // At the anchor: a day of 75 s blocks, 5% more.
      expect(tipCeiling(new Date(ANCHOR))).toBe(3_533_575 + Math.ceil((86_400 * 1.05) / 75));
      for (const days of [0, 0.01, 1, 2, 8, 8.5, 9, 10, 30, 119, 120, 121, 365, 730]) {
        const ms = days * DAY;
        const ceiling = tipCeiling(new Date(ANCHOR + ms));
        // The chain as it has run (a little slow), at its target, and 4% fast all the way.
        expect(ceiling, `${days} days on`).toBeGreaterThan(honestHeight(ms));
        expect(ceiling, `${days} days on, at the target`).toBeGreaterThan(targetHeight(ms));
        expect(ceiling, `${days} days on, 4% fast`).toBeGreaterThan(targetHeight(ms, 1.04));
        // A device clock 23 hours behind still does not put the ceiling under the chain.
        expect(tipCeiling(new Date(ANCHOR + ms - 23 * 3_600_000)), `${days} days on, clock behind`).toBeGreaterThan(
          targetHeight(ms),
        );
        // And it stays near the chain: a day of blocks and 5% of those since the anchor, no more.
        const slack = Math.ceil(((86_400 * 1.05) / 25) * 3) + Math.ceil(0.05 * (targetHeight(ms) - 3_533_575)) + 2;
        expect(ceiling - targetHeight(ms), `${days} days on, lead`).toBeLessThanOrEqual(slack);
      }
      // It never jumps at NU7's activation, and never goes down.
      let last = 0;
      for (let s = 0; s < 12 * 86_400; s += 3_571) {
        const ceiling = tipCeiling(new Date(ANCHOR + s * 1000));
        expect(ceiling).toBeGreaterThanOrEqual(last);
        expect(ceiling - last).toBeLessThanOrEqual(last === 0 ? Infinity : Math.ceil((3_571 * 1.05) / 25) + 1);
        last = ceiling;
      }
      // A clock before the anchor counts as the anchor's time.
      expect(tipCeiling(new Date(Date.UTC(2020, 0, 1)))).toBe(tipCeiling(new Date(ANCHOR - DAY)));
      expect(tipCeiling(new Date(ANCHOR - DAY))).toBe(3_533_575);
    });

    it('is above the floor at every time', () => {
      for (const days of [-400, 0, 1, 2, 3, 9, 30, 365, 730]) {
        const now = new Date(ANCHOR + days * DAY);
        expect(tipCeiling(now), `${days} days`).toBeGreaterThanOrEqual(chainFloor(now));
      }
    });

    it('does not believe a server whose tip is above it: serverAhead, spending off', () => {
      const live = decodeLightdInfo(grpcWebUnary(CAPTURED));
      const nu7 = { ...live, consensusBranchId: '77190ad9', upgradeName: '', upgradeHeight: 0 };
      const now = new Date(ANCHOR + 30 * DAY);
      const ceiling = tipCeiling(now);
      // An honest server: supported, and the answer carries the ceiling it was judged by.
      const honest = webzjsNetworkStatus({ ...nu7, blockHeight: honestHeight(30 * DAY) }, now);
      expect(honest).toMatchObject({ supported: true, ceiling });
      expect(honest.tipAboveClock).toBeUndefined();
      // At the ceiling still fine; one block above it, not.
      expect(webzjsNetworkStatus({ ...nu7, blockHeight: ceiling }, now)).toMatchObject({ supported: true });
      const ahead = webzjsNetworkStatus({ ...nu7, blockHeight: ceiling + 1 }, now);
      expect(ahead).toMatchObject({ supported: false, behind: 'server', tipAboveClock: true, height: ceiling + 1, ceiling });
      const check = { status: ahead, error: null };
      expect(networkView(check)).toEqual({ kind: 'serverAhead' });
      expect(canSpend(check)).toBe(false);
      expect(spendingDisabled(networkView(check))).toBe(true);
      // A tip in the far future, whatever branch and upgrade it claims with it: the same answer,
      // never "this version is outdated" (which would stand for the page's lifetime).
      for (const info of [
        { ...nu7, blockHeight: 499_000_000 },
        { ...nu7, blockHeight: 499_000_000, consensusBranchId: 'deadbeef' },
        { ...live, blockHeight: ceiling + 5_000, upgradeName: 'NU8', upgradeHeight: ceiling + 5_010 },
      ]) {
        expect(networkView({ status: webzjsNetworkStatus(info, now), error: null })).toEqual({ kind: 'serverAhead' });
      }

      // The same honest server on a device whose clock is a month behind: the clock is what
      // puts it "ahead". The banner says to check the clock; spending waits.
      const behindClock = webzjsNetworkStatus({ ...nu7, blockHeight: honestHeight(30 * DAY) }, new Date(ANCHOR));
      expect(networkView({ status: behindClock, error: null })).toEqual({ kind: 'serverAhead' });

      // A tip above the ceiling, once seen, does not make the honest answer after it look
      // lagging: what the clock rules out was never the chain's tip.
      const after = nextCheck(check, honest, Math.max(ahead.height, 499_000_000));
      expect(after.status).toBe(honest);
      expect(canSpend(after)).toBe(true);
      // A tip seen under the ceiling still counts, as before.
      const lagging = nextCheck(check, { ...honest, height: honest.height - 100 }, honest.height);
      expect(networkView(lagging)).toEqual({ kind: 'serverBehind' });
    });

    // Reviewer R9: the anchor's age is a warning for the release checklist and this log. It
    // never fails: a check that turns red with time would hold an urgent fix behind a refresh.
    it('warns about an old CHAIN_ANCHOR, and never fails for it', () => {
      expect(anchorAgeWarning(new Date(ANCHOR))).toBeNull();
      expect(anchorAgeWarning(new Date(ANCHOR + ANCHOR_MAX_AGE_DAYS * DAY))).toBeNull();
      const old = anchorAgeWarning(new Date(ANCHOR + (ANCHOR_MAX_AGE_DAYS + 1) * DAY));
      expect(old).toMatch(/CHAIN_ANCHOR .* is 121 days old/);
      expect(anchorAgeWarning(new Date(Date.UTC(2020, 0, 1)))).toBeNull();
      const today = anchorAgeWarning(new Date());
      if (today !== null) console.warn(`warning: ${today}`);
    });
  });

  it('knows NU6.2, NU6.3, NU7 and NU8, and lacks nothing', () => {
    expect(WEBZJS_MISSING_UPGRADES).toEqual([]);
    expect(WEBZJS_UPGRADES.slice(-4)).toEqual([
      { name: 'NU6.2', branchId: '5437f330', activation: 3_364_600 },
      { name: 'NU6.3', branchId: '37a5165b', activation: 3_428_143 },
      { name: 'NU7', branchId: '77190ad9', activation: 3_543_405 },
      { name: 'NU8', branchId: '42e13092', activation: 3_685_000 },
    ]);
  });

  it('agrees with the birthday estimate on when NU7 activates', () => {
    const nu7 = [...WEBZJS_UPGRADES, ...WEBZJS_MISSING_UPGRADES].find((u) => u.name === 'NU7');
    expect(nu7?.activation).toBe(NU7_ACTIVATION_HEIGHT);
  });

  it('lists every upgrade once, oldest first, with registry branch ids', () => {
    const all = [...WEBZJS_UPGRADES, ...WEBZJS_MISSING_UPGRADES];
    for (let i = 1; i < all.length; i++) expect(all[i]!.activation).toBeGreaterThan(all[i - 1]!.activation);
    expect(new Set(all.map((u) => u.branchId)).size).toBe(all.length);
    for (const u of all) expect(u.branchId).toMatch(/^[0-9a-f]{8}$/);
  });
});
