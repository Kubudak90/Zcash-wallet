import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { decodeLightdInfo, grpcWebUnary, type LightdInfo } from '../../src/engine/lightd';
import {
  WEBZJS_MISSING_UPGRADES,
  WEBZJS_UPGRADES,
  chainFloor,
  webzjsLocalStatus,
  webzjsNetworkStatus,
} from '../../src/engine/webzjs-upgrades';
import { NU7_ACTIVATION_HEIGHT } from '../../src/lib/birthday';
import { networkView } from '../../src/lib/network';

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

  it('knows NU6.2, NU6.3 and NU7, and lacks nothing', () => {
    expect(WEBZJS_MISSING_UPGRADES).toEqual([]);
    expect(WEBZJS_UPGRADES.slice(-3)).toEqual([
      { name: 'NU6.2', branchId: '5437f330', activation: 3_364_600 },
      { name: 'NU6.3', branchId: '37a5165b', activation: 3_428_143 },
      { name: 'NU7', branchId: '77190ad9', activation: 3_543_405 },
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
