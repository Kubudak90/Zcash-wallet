// The network upgrades the vendored WebZjs builds transactions for, and the
// ones it lacks, so WebzjsEngine.networkStatus() can tell whether the network
// still accepts what it builds.
//
// These lists MUST change with vendor/ (WEBZJS_COMMIT in scripts/build-webzjs.sh,
// patches/webzjs/ and engine/webzjs.Cargo.lock). They mirror zcash_protocol's
// BranchId and MainNetwork::activation_height in the librustzcash crates the
// patched WebZjs builds with: today zcash_protocol 0.11.0 (crates.io, 2026-10),
// which implements NU6.2, NU6.3 (Ironwood) and NU7. Add an upgrade here only
// once the vendored engine really implements it.

import { CHAIN_ANCHOR, NU7_ACTIVATION_HEIGHT } from '../lib/birthday';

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

/** WebzjsEngine.networkStatus(): a server's answer judged against this engine's rules. */
export function webzjsNetworkStatus(info: LightdInfo, now: Date): NetworkStatus {
  return networkStatusFor(info, WEBZJS_RULES, 'main', chainFloor(now));
}

/** WebzjsEngine.localNetworkStatus(): what this engine knows without a server. */
export function webzjsLocalStatus(now: Date): NetworkStatus | null {
  return localStatus(WEBZJS_RULES, chainFloor(now));
}
