// Calls back after a stretch without user input, or (when asked) once the tab has stayed in the
// background for HIDDEN_LOCK_MS. The auto-lock of an open wallet (App) and the screens that hold a
// typed password or an unsaved recovery phrase (the lock screen, Create, Restore, the password
// step) share it (audit 2026-11-14, L10). The rules are lib/autoLock.ts's dueAutoLock.

import { useCallback, useEffect, useRef, useState } from 'react';

import { HIDDEN_LOCK_MS, dueAutoLock, type AutoLockReason } from '../lib/autoLock';

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
const WAKE_EVENTS = ['focus', 'pageshow'] as const;
const WAKE_CHECK_MS = 15_000;

/**
 * Calls `onIdle` once `minutes` pass without input, or with `hidden` once the tab has been in the
 * background for HIDDEN_LOCK_MS; then once more only after new input (or, with `hidden`, the tab
 * went away or came back) and another such stretch. Timers stand still while the device sleeps or the tab is frozen, so the
 * elapsed wall-clock time is also checked when the page wakes up, on input and every 15 s: the
 * first input after a long sleep counts as idle, it does not restart the count.
 */
export function useIdle(
  active: boolean,
  minutes: number,
  onIdle: (reason: AutoLockReason) => void,
  { hidden: watchHidden = false }: { hidden?: boolean } = {},
): void {
  // The latest callback, without restarting the timers each render.
  const callback = useRef(onIdle);
  callback.current = onIdle;

  useEffect(() => {
    if (!active) return;
    let last = Date.now();
    let hiddenSince: number | null = watchHidden && document.hidden ? last : null;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
    let fired = false;
    const check = () => {
      if (fired) return;
      const reason = dueAutoLock({ now: Date.now(), lastActivity: last, minutes, hiddenSince });
      if (!reason) return;
      fired = true;
      callback.current(reason);
    };
    const reset = () => {
      last = Date.now();
      clearTimeout(idleTimer);
      idleTimer = setTimeout(check, minutes * 60_000);
    };
    const onActivity = () => {
      // After it fired, new input starts the next stretch.
      if (fired) {
        fired = false;
        reset();
        return;
      }
      check();
      if (!fired) reset();
    };
    const onVisibility = () => {
      if (!watchHidden) return;
      if (document.visibilityState === 'hidden') {
        // Fired before: going away starts the next stretch, so the minute in the background counts.
        if (fired) {
          fired = false;
          reset();
        }
        hiddenSince ??= Date.now();
        clearTimeout(hiddenTimer);
        hiddenTimer = setTimeout(check, HIDDEN_LOCK_MS);
      } else {
        clearTimeout(hiddenTimer);
        if (fired) {
          // Fired while away: being back starts the next stretch.
          fired = false;
          hiddenSince = null;
          reset();
          return;
        }
        // Back after a sleep, the timers may not have run: the clock decides.
        check();
        hiddenSince = null;
      }
    };
    reset();
    if (hiddenSince !== null) hiddenTimer = setTimeout(check, HIDDEN_LOCK_MS);
    const interval = setInterval(check, WAKE_CHECK_MS);
    ACTIVITY_EVENTS.forEach((e) => window.addEventListener(e, onActivity, { passive: true }));
    WAKE_EVENTS.forEach((e) => window.addEventListener(e, check));
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimeout(idleTimer);
      clearTimeout(hiddenTimer);
      clearInterval(interval);
      ACTIVITY_EVENTS.forEach((e) => window.removeEventListener(e, onActivity));
      WAKE_EVENTS.forEach((e) => window.removeEventListener(e, check));
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, minutes, watchHidden]);
}

/**
 * The idle return of the Create and Restore flows: `onCancel` (back to Welcome, dropping the
 * phrase or key held so far) after `minutes` without input, as useIdle counts them. Not while
 * the wallet is being created: the returned function wraps the password step's submit, and from
 * its call until it settles nothing fires (audit 2026-11-14, L10, review of the fix). A server
 * that holds a request open, or a device that sleeps right after Finish, kept a creation in
 * flight past the idle time; Welcome then showed, and a second flow could start while the first
 * was still writing its wallet (the controller refuses that one too: CreationRefusedError).
 * After a creation that failed the count starts again, with the error on screen.
 */
export function useSetupIdle(minutes: number, onCancel: () => void): <T>(create: () => Promise<T>) => Promise<T> {
  const [creating, setCreating] = useState(false);
  // Read by the callback as well: a timer due in the same tick as the submit runs before the
  // render that stops it.
  const inFlight = useRef(false);
  useIdle(!creating, minutes, () => {
    if (!inFlight.current) onCancel();
  });
  return useCallback(async (create) => {
    inFlight.current = true;
    setCreating(true);
    try {
      return await create();
    } finally {
      inFlight.current = false;
      setCreating(false);
    }
  }, []);
}
