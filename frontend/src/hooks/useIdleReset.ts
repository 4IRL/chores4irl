// Calls `onIdle` once the user has given no input for `timeoutMs`, measured by the wall clock, and
// re-arms after each fire. Only direct user input counts as activity: pointerdown, keydown, wheel,
// touchstart and input on `window` (capture, passive). `pointermove`, `scroll` and `focus` don't:
// app re-layouts move content under a resting pointer, scroll clamps fire scroll events, and window
// focus is live refresh's trigger, none of them user input. A deadline that finds a modal dialog
// open skips the call and waits a full timeout again. Returning to a visible page (visibilitychange,
// pageshow) checks the deadline at once, so a reset missed while hidden or frozen catches up.
import { useEffect, useRef } from 'react';
import { isModalDialogOpen } from '@utils/openDialog';

export const IDLE_RESET_MS = 5 * 60_000;

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'input'] as const;
const LISTENER_OPTIONS: AddEventListenerOptions = { capture: true, passive: true };

export function useIdleReset(options: { onIdle: () => void; timeoutMs?: number }): void {
  const { onIdle, timeoutMs = IDLE_RESET_MS } = options;

  const onIdleRef = useRef(onIdle);
  useEffect(() => {
    onIdleRef.current = onIdle;
  });

  useEffect(() => {
    let lastActivity = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;

    function schedule(ms: number) {
      clearTimeout(timer);
      timer = setTimeout(check, ms);
    }

    function check() {
      const idleFor = Date.now() - lastActivity;
      // The wall clock went backwards: start a fresh timeout rather than wait out the jump.
      if (idleFor < 0) {
        lastActivity = Date.now();
        schedule(timeoutMs);
        return;
      }
      if (idleFor < timeoutMs) {
        schedule(timeoutMs - idleFor);
        return;
      }
      lastActivity = Date.now();
      // Re-arm before calling onIdle so a throwing callback cannot stop the idle reset for good.
      schedule(timeoutMs);
      if (!isModalDialogOpen()) onIdleRef.current();
    }

    // No timer churn per event: the pending timer reschedules itself for the remaining time.
    const onActivity = () => {
      lastActivity = Date.now();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') check();
    };

    for (const type of ACTIVITY_EVENTS) {
      window.addEventListener(type, onActivity, LISTENER_OPTIONS);
    }
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', check);
    schedule(timeoutMs);

    return () => {
      for (const type of ACTIVITY_EVENTS) {
        window.removeEventListener(type, onActivity, LISTENER_OPTIONS);
      }
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', check);
      clearTimeout(timer);
    };
  }, [timeoutMs]);
}
