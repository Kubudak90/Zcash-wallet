import { describe, expect, it } from 'vitest';

import { RepairableWalletError } from '../../src/engine/types';
import {
  STUCK_MIN_MS,
  STUCK_MIN_PASSES,
  isServerSideError,
  isStuck,
  isWalletBusy,
  nextStuckStreak,
  repairableOffer,
  type StuckStreak,
} from '../../src/lib/repair';

// The rules of the opt-in repair offer that need no controller (audit 2026-11-14, REPAIR;
// reviewer D4-R9): which errors offer a repair, and when a sync that keeps failing counts as stuck.

describe('repairableOffer', () => {
  it('offers a repair for the engine\'s two coded errors, by their class and code only', () => {
    expect(repairableOffer(new RepairableWalletError('TreeConflict', null, { cause: new Error('TreeConflict: roots') }))).toEqual({
      reason: 'conflict',
      detail: 'TreeConflict: roots',
    });
    expect(repairableOffer(new RepairableWalletError('ValueOutOfRange', 12))).toMatchObject({ reason: 'range' });
  });

  it('never reads a code out of a message, or off a plain error (reviewer D4-R9)', () => {
    expect(repairableOffer(new Error('TreeConflict: a server can write this'))).toBeNull();
    expect(repairableOffer(Object.assign(new Error('x'), { code: 'TreeConflict' }))).toBeNull();
    expect(repairableOffer('ValueOutOfRange: text')).toBeNull();
    expect(repairableOffer(null)).toBeNull();
  });
});

describe('isWalletBusy', () => {
  it('is the engine\'s refusal while a pass or a payment holds the database, by its code', () => {
    expect(isWalletBusy(Object.assign(new Error('WalletBusy: in use'), { code: 'WalletBusy' }))).toBe(true);
    expect(isWalletBusy(new Error('WalletBusy: in use'))).toBe(false);
    expect(isWalletBusy(undefined)).toBe(false);
  });
});

describe('isServerSideError', () => {
  it.each([
    'Error returned from GRPC server: status: Unavailable, message: "upstream connect error", details: [], metadata: MetadataMap { headers: {} }',
    'Syncing Error: Server(Status { code: OutOfRange, message: "GetBlock: block 3533801 is newer than the latest block" })',
    'Syncing Error: status: Internal, message: "block not found"',
    'grpc-status 11 OutOfRange',
    'TypeError: Failed to fetch',
    'NetworkError when attempting to fetch resource.',
    'Load failed',
    'transport error',
    'the request timed out',
    'operation timeout',
    'no answer from the server for the chain tip',
    'connection reset by peer',
    'HTTP 502',
  ])('a transport or gRPC-status failure is the server\'s: %s', (message) => {
    expect(isServerSideError(message)).toBe(true);
  });

  it.each([
    'fake pass failure',
    'Syncing Error: Error while scanning: block 3533801 does not continue the chain',
    'Memory client error: Other error: the note is not in the tree',
    'Balance(Overflow)',
  ])('anything else may be the wallet\'s own: %s', (message) => {
    expect(isServerSideError(message)).toBe(false);
  });
});

describe('the stuck rule (reviewer D4-R9)', () => {
  const T0 = 1_800_000_000_000;
  const failure = (now: number, patch: Partial<Parameters<typeof nextStuckStreak>[1]> = {}) => ({
    message: 'fake pass failure',
    position: '3533700',
    tipAnswered: true,
    now,
    ...patch,
  });
  /** `passes` identical failures, `stepMs` apart, from T0. */
  const run = (passes: number, stepMs: number, patch = {}) => {
    let streak: StuckStreak | null = null;
    for (let i = 0; i < passes; i++) streak = nextStuckStreak(streak, failure(T0 + i * stepMs, patch));
    return streak;
  };

  it('needs both: at least 10 passes and at least 30 minutes', () => {
    expect(STUCK_MIN_PASSES).toBe(10);
    expect(STUCK_MIN_MS).toBe(30 * 60_000);
    // 10 failures within two minutes (the retry is 10 s): not stuck.
    const quick = run(10, 12_000);
    expect(quick?.passes).toBe(10);
    expect(isStuck(quick, T0 + 9 * 12_000)).toBe(false);
    // Nine failures over 40 minutes: not stuck either.
    const few = run(9, 5 * 60_000);
    expect(isStuck(few, T0 + 8 * 5 * 60_000)).toBe(false);
    // The same failure every 10 s for 30 minutes: stuck, and only then.
    const long = run(181, 10_000);
    expect(isStuck(run(180, 10_000), T0 + 179 * 10_000)).toBe(false);
    expect(isStuck(long, T0 + 180 * 10_000)).toBe(true);
  });

  it('starts over when the message or the wallet\'s position changes', () => {
    const streak = run(200, 10_000);
    expect(isStuck(streak, T0 + 200 * 10_000)).toBe(true);
    const moved = nextStuckStreak(streak, failure(T0 + 200 * 10_000, { position: '3533701' }));
    expect(moved).toMatchObject({ passes: 1, since: T0 + 200 * 10_000 });
    const other = nextStuckStreak(streak, failure(T0 + 200 * 10_000, { message: 'another failure' }));
    expect(other).toMatchObject({ passes: 1 });
  });

  it('counts nothing while the tip read does not answer, for a server-side failure, or without a position', () => {
    const streak = run(200, 10_000);
    const at = T0 + 200 * 10_000;
    expect(nextStuckStreak(streak, failure(at, { tipAnswered: false }))).toBeNull();
    expect(nextStuckStreak(streak, failure(at, { message: 'TypeError: Failed to fetch' }))).toBeNull();
    expect(nextStuckStreak(streak, failure(at, { position: null }))).toBeNull();
    expect(run(200, 10_000, { message: 'status: Unavailable, message: "x"' })).toBeNull();
    expect(isStuck(null, at)).toBe(false);
  });
});
