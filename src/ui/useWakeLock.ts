import { useEffect, useRef } from 'react';
import { onReaderActive } from './readerActivity';

/**
 * Keeps the screen on while someone is reading. A page can take minutes without a touch, but a
 * book left open lets the screen sleep once the reader has been away a while. `busy` (read-aloud
 * playing) counts as being here.
 */
export function useWakeLock(enabled: boolean, busy = false): void {
  const busyRef = useRef(busy);
  const updateRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!enabled || !navigator.wakeLock) return;
    let here = true;
    let stopped = false;
    let asking = false;
    let lock: WakeLockSentinel | null = null;

    const wanted = () =>
      !stopped && (here || busyRef.current) && document.visibilityState === 'visible';
    const update = async () => {
      if (!wanted()) {
        const held = lock;
        lock = null;
        void held?.release().catch(() => {});
        return;
      }
      if (asking || (lock && !lock.released)) return;
      asking = true;
      try {
        lock = await navigator.wakeLock.request('screen');
      } catch {
        // Refused, for example on low battery. The next touch or key asks again.
      }
      asking = false;
      // The reader may have left while the browser was answering.
      if (lock && !wanted()) void update();
    };
    const refresh = () => void update();
    updateRef.current = refresh;

    const stopWatching = onReaderActive((active) => {
      here = active;
      refresh();
    });
    // The browser drops the lock whenever the page is hidden, however briefly.
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('pointerdown', refresh, { passive: true });
    window.addEventListener('keydown', refresh);
    refresh();
    return () => {
      stopped = true;
      updateRef.current = () => {};
      stopWatching();
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('pointerdown', refresh);
      window.removeEventListener('keydown', refresh);
      refresh();
    };
  }, [enabled]);

  useEffect(() => {
    busyRef.current = busy;
    updateRef.current();
  }, [busy]);
}
