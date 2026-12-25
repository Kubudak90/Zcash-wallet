// The network upgrades the vendored WebZjs builds transactions for, and the
// ones it lacks, so WebzjsEngine.networkStatus() can tell whether the network
// still accepts what it builds.
//
// These lists MUST change with vendor/ (WEBZJS_COMMIT in scripts/build-webzjs.sh,
// patches/webzjs/ and engine/webzjs.Cargo.lock). They mirror zcash_protocol's
// BranchId and MainNetwork::activation_height in the librustzcash crates the
// patched WebZjs builds with: today zcash_protocol 0.12.1 (crates.io, 2026-12),
// which implements NU6.2, NU6.3 (Ironwood), NU7 and NU8. Add an upgrade here only
// once the vendored engine really implements it.

import { BLOCK_TIME_SECONDS, CHAIN_ANCHOR, NU7_ACTIVATION_HEIGHT, NU7_BLOCK_TIME_SECONDS } from '../lib/birthday';

import { localStatus, networkStatusFor, type EngineRules, type KnownUpgrade, type LightdInfo } from './lightd';
import type { NetworkStatus } from './types';

export const WEBZJS_UPGRADES: readonly KnownUpgrade[] = [
  { name: 'Overwinter', branchId: '5ba81b19', activation: 347_500 },
  { name: 'Sapling', branchId: '76b809bb', activation: 419_200 },
  { name: 'Blossom', branchId: '2bb40e60', activation: 653_600 },
  { name: 'Heartwood', branchId: 'f5b9230b', activation: 903_000 },
  { name: 'Canopy', branchId: 'e9ff75a6', activation: 1_046_400 },
  { name: 'NU5', branchId: 'c2d6d0b4', activation: 1_687_104 },
  { name: 'NU6', branchId: 'c8e71055', activation: 2_726_400 },
  { name: 'NU6.1', branchId: '4dec4df0', activation: 3_146_400 },
  { name: 'NU6.2', branchId: '5437f330', activation: 3_364_600 },
  { name: 'NU6.3', branchId: '37a5165b', activation: 3_428_143 },
  { name: 'NU7', branchId: '77190ad9', activation: 3_543_405 },
  { name: 'NU8', branchId: '42e13092', activation: 3_685_000 },
];

/**
 * Scheduled or active mainnet upgrades the vendored engine does not implement
 * (branch ids from ZIP 200's registry; heights as upstream zcash_protocol
 * and the live servers report them).
 * Remove one only once the engine implements it; add any newly scheduled one.
 */
export const WEBZJS_MISSING_UPGRADES: readonly KnownUpgrade[] = [];

export const WEBZJS_RULES: EngineRules = { known: WEBZJS_UPGRADES, missing: WEBZJS_MISSING_UPGRADES };

/**
 * Seconds per block the floor counts below NU7's activation height: slower than mainnet has
 * ever averaged since Blossom (about 75.4 s, target 75 s), so the floor stays under the real height.
 */
const FLOOR_BLOCK_SECONDS = 80;
/**
 * And from NU7's activation height on, where the target is 25 s (ZIP 218): 20% slower, the
 * margin 80 s has over 75.4 s and more (audit 2026-11-14, INFO-3). Counting 80 s there too left
 * the floor about 2,400 blocks further behind the chain every day, so a server stuck days in
 * the past was not told from a current one.
 */
const FLOOR_FAST_BLOCK_SECONDS = 30;
/** A device clock this far ahead still does not raise the floor. */
const CLOCK_SLACK_MS = 2 * 86_400_000;

/**
 * A mainnet height the chain has surely reached at `now`: the blocks since CHAIN_ANCHOR, each
 * at the floor's pace for its height (80 s up to NU7's activation height, 30 s from it on), on
 * a clock set back by the slack.
 */
export function chainFloor(now: Date): number {
  const seconds = Math.max(0, (now.getTime() - CLOCK_SLACK_MS - CHAIN_ANCHOR.time) / 1000);
  // The blocks from the anchor up to NU7's activation height, at the slow pace.
  const slowBlocks = Math.max(0, NU7_ACTIVATION_HEIGHT - CHAIN_ANCHOR.height);
  const slow = Math.min(slowBlocks, Math.floor(seconds / FLOOR_BLOCK_SECONDS));
  const left = seconds - slow * FLOOR_BLOCK_SECONDS;
  const fast = slow < slowBlocks ? 0 : Math.floor(left / FLOOR_FAST_BLOCK_SECONDS);
  return CHAIN_ANCHOR.height + slow + fast;
}

/**
 * The first moment at which chainFloor reaches `height` (chainFloor(t) >= height), as a time in
 * milliseconds: its inverse. An earlier payment whose expiry height the floor has reached can no
 * longer be mined in any later block, and the engine stops making new payments spend something
 * of it (patches/webzjs/0008, set_chain_floor). An estimate in the floor's own terms: the floor
 * counts blocks slower than the chain runs and from a clock set back by two days, so the chain
 * itself passes `height` well before this; and a device clock that is wrong moves it with it.
 * At or below CHAIN_ANCHOR's height: the anchor's time plus the slack.
 */
export function floorReachesAt(height: number): number {
  const blocks = Math.max(0, Math.ceil(height) - CHAIN_ANCHOR.height);
  const slowBlocks = Math.max(0, NU7_ACTIVATION_HEIGHT - CHAIN_ANCHOR.height);
  const slow = Math.min(blocks, slowBlocks);
  const seconds = slow * FLOOR_BLOCK_SECONDS + (blocks - slow) * FLOOR_FAST_BLOCK_SECONDS;
  return CHAIN_ANCHOR.time + CLOCK_SLACK_MS + seconds * 1000;
}

/** A device clock this far behind still does not lower the tip ceiling under the real chain. */
const CEILING_CLOCK_SLACK_MS = 86_400_000;
/**
 * How much faster than its target spacing the tip ceiling lets the chain run: 5%. Mainnet has
 * averaged a little slower than its target since Blossom (about 75.4 s against 75 s); the
 * difficulty adjustment holds it there.
 */
const CEILING_SPEEDUP = 1.05;
/** A CHAIN_ANCHOR older than this deserves a new one (anchorAgeWarning). */
export const ANCHOR_MAX_AGE_DAYS = 120;

/**
 * The highest mainnet height the chain can have reached at `now`: the blocks since
 * CHAIN_ANCHOR at 5% under the target spacing of each height (75 s up to NU7's activation
 * height, 25 s from it on), on a clock set forward by a day (audit 2026-11-14, M2). The
 * counterpart of chainFloor.
 *
 * The engine does not raise the wallet's chain tip above it (WebWallet.set_tip_ceiling), builds
 * and sends nothing while a tip is above it, and a server whose tip is above it is not believed
 * (NetworkStatus.tipAboveClock): a wallet's tip is what a server says, and a tip far ahead of
 * the real chain made an unsent payment look expired. An honest server with a right device
 * clock never reaches it: the chain would have to run 5% fast since the anchor, or the clock
 * be a day behind. With a clock further behind, sync stops at the ceiling and spending is
 * refused with a message to check the clock; nothing is lost.
 *
 * Not lib/birthday.ts chainCeiling, which caps a new wallet's birthday and may lie under the
 * honest tip (no speed-up, a 400-block margin); this one must never do that.
 *
 * It loosens as the anchor ages (5% of the blocks since), so the anchor is moved forward with
 * releases; see anchorAgeWarning.
 */
export function tipCeiling(now: Date): number {
  const seconds = (Math.max(0, now.getTime() - CHAIN_ANCHOR.time + CEILING_CLOCK_SLACK_MS) / 1000) * CEILING_SPEEDUP;
  const slowBlocks = Math.max(0, NU7_ACTIVATION_HEIGHT - 1 - CHAIN_ANCHOR.height);
  const slowSeconds = slowBlocks * BLOCK_TIME_SECONDS;
  if (seconds <= slowSeconds) return CHAIN_ANCHOR.height + Math.ceil(seconds / BLOCK_TIME_SECONDS);
  return CHAIN_ANCHOR.height + slowBlocks + Math.ceil((seconds - slowSeconds) / NU7_BLOCK_TIME_SECONDS);
}

/**
 * What to say about CHAIN_ANCHOR's age at `now`, or null while it is fresh enough: the tip
 * ceiling runs 5% ahead of the chain for every day since the anchor, so an old anchor protects
 * less. A warning for the release checklist and the test log, never a failure (reviewer R9: a
 * check that turns red with time would block an urgent fix behind an anchor refresh).
 */
export function anchorAgeWarning(now: Date): string | null {
  const days = Math.floor((now.getTime() - CHAIN_ANCHOR.time) / 86_400_000);
  if (days <= ANCHOR_MAX_AGE_DAYS) return null;
  return `CHAIN_ANCHOR (src/lib/birthday.ts) is ${days} days old: the tip ceiling (tipCeiling) now runs about ${Math.round(
    days * 0.05,
  )} days of blocks ahead of the chain. Move the anchor to a recent block (height and time from a block explorer) with the next release.`;
}

/** WebzjsEngine.networkStatus(): a server's answer judged against this engine's rules. */
export function webzjsNetworkStatus(info: LightdInfo, now: Date): NetworkStatus {
  const ceiling = tipCeiling(now);
  return { ...networkStatusFor(info, WEBZJS_RULES, 'main', chainFloor(now), ceiling), ceiling };
}

/** WebzjsEngine.localNetworkStatus(): what this engine knows without a server. */
export function webzjsLocalStatus(now: Date): NetworkStatus | null {
  return localStatus(WEBZJS_RULES, chainFloor(now));
}
