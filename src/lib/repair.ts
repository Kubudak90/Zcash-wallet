// The rules of the opt-in repair rescan that need no controller state (audit 2026-11-14,
// REPAIR): which errors offer it, and when a sync that keeps failing counts as stuck. Pure, so
// the thresholds can be unit-tested (tests/unit/repair-rules.test.ts). The offer is only ever
// shown; nothing here, and nothing in the controller, repairs on its own.

import { RepairableWalletError } from '../engine/types';

/**
 * Why a repair rescan is offered: the wallet's note commitment trees conflict with the chain the
 * server reports ('conflict'), it holds amounts no valid chain contains ('range'), its summary
 * fails for another reason ('summary'), or its sync has failed the same way for a long time
 * without moving on ('stuck').
 */
export type RepairReason = 'conflict' | 'range' | 'summary' | 'stuck';

/** WalletState.repairOffer: the reason, and the engine's own words for the details. */
export interface RepairOffer {
  reason: RepairReason;
  detail: string;
}

/**
 * The offer an error of the engine stands for; null for any other. Only the class the engine
 * adapter makes from the engine's `code` property counts (engine/webzjs-errors.ts walletError):
 * never the text of an error, which a server can write, nor a `code` on any other object
 * (reviewer D4-R9).
 */
export function repairableOffer(e: unknown): RepairOffer | null {
  if (!(e instanceof RepairableWalletError)) return null;
  return { reason: e.code === 'TreeConflict' ? 'conflict' : 'range', detail: e.message };
}

/** The engine's refusal of repair() while a pass, a payment or another writer holds the database. */
export function isWalletBusy(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'WalletBusy';
}

/** A sync counts as stuck only after at least this many failed passes in a row, */
export const STUCK_MIN_PASSES = 10;
/**
 * and only once they span at least this long (reviewer D4-R9): the retry is every 10 s, so a
 * count alone would offer a rescan of hours within a minute of a server hiccup.
 */
export const STUCK_MIN_MS = 30 * 60_000;

/**
 * Failures that are the server's or the connection's, which no rescan cures: tonic's Status
 * (its Display is `status: <Code>, message: …`, its Debug `Status { code: … }`), the gRPC-web
 * trailers, the browser's fetch errors, timeouts and HTTP statuses. Matched by text, which is
 * all these errors have; a wrong yes only keeps the stuck offer away.
 */
const SERVER_SIDE: readonly RegExp[] = [
  /\bstatus: [A-Z][A-Za-z]+\b/,
  /\bStatus \{/,
  /grpc[- ]?status/i,
  /\bgrpc\b/i,
  /lightwalletd/i,
  /transport/i,
  /fetch/i,
  /network ?error/i,
  /\bload failed\b/i,
  /time(d)? ?out/i,
  /no answer from the server/i,
  /connect/i,
  /\bHTTP\b/i,
  /\boffline\b/i,
];

/** Whether a failed pass's message reads as a transport or gRPC-status failure (see SERVER_SIDE). */
export function isServerSideError(message: string): boolean {
  return SERVER_SIDE.some((pattern) => pattern.test(message));
}

/** Failed passes in a row with the same message, at the same place in the chain. */
export interface StuckStreak {
  message: string;
  position: string;
  /** When the first of them failed. */
  since: number;
  passes: number;
}

/**
 * The streak after one more failed pass. It counts only a failure that may be the wallet's own:
 * the server answered the tip read just before the pass (`tipAnswered`), the message is not a
 * transport or gRPC-status failure, and the wallet's position (`position`: how far it has
 * scanned) is known. Anything else ends the streak (null). Another message or position starts
 * a new one.
 */
export function nextStuckStreak(
  streak: StuckStreak | null,
  failure: { message: string; position: string | null; tipAnswered: boolean; now: number },
): StuckStreak | null {
  const { message, position, tipAnswered, now } = failure;
  if (!tipAnswered || position === null || isServerSideError(message)) return null;
  if (streak && streak.message === message && streak.position === position) return { ...streak, passes: streak.passes + 1 };
  return { message, position, since: now, passes: 1 };
}

/** Whether `streak` has reached both thresholds at `now`. */
export function isStuck(streak: StuckStreak | null, now: number): boolean {
  return streak !== null && streak.passes >= STUCK_MIN_PASSES && now - streak.since >= STUCK_MIN_MS;
}
