import { type RefObject, useEffect, useRef } from 'react';

const TURN_PX = 50;
const LINE_PX = 40;
/** A pause this long ends a flick, even one whose momentum stutters. */
const QUIET_MS = 350;
/** A mouse wheel sends large steps, each on its own. A trackpad's come in a stream. */
const NOTCH_PX = 80;
const NOTCH_GAP_MS = 120;

/** Pages view: a flick of the wheel or trackpad turns one page, however long it coasts. */
export function usePageWheel(
  rootRef: RefObject<HTMLElement | null>,
  active: boolean,
  enabled: boolean,
  turnPage: (delta: -1 | 1) => void
): void {
  // Read at the time of each event: subscribing again mid-flick would forget the flick.
  const latest = useRef({ enabled, turnPage });
  latest.current = { enabled, turnPage };

  useEffect(() => {
    const root = rootRef.current;
    if (!active || !root) return;
    let total = 0;
    let spent = false;
    /** Events have come in a stream, so a late, large one is a flick held up by a busy page. */
    let flowing = false;
    let lastAt = -Infinity;

    const onWheel = (e: WheelEvent) => {
      // Ctrl and the wheel, or a pinch, is zoom.
      if (e.ctrlKey) return;
      const sideways = Math.abs(e.deltaX) > Math.abs(e.deltaY);
      if (sideways && e.target instanceof Element && e.target.closest('[data-overflowing]')) return;
      const scroller = e.target instanceof Element && e.target.closest('[data-wheel-scroll]');
      if (scroller && scroller.scrollHeight > scroller.clientHeight) return;
      // Nothing else here scrolls, and a sideways swipe must not leave the book.
      e.preventDefault();
      const raw = sideways ? e.deltaX : e.deltaY;
      const step = e.deltaMode === 1 ? raw * LINE_PX : e.deltaMode === 2 ? raw * NOTCH_PX : raw;
      const gap = e.timeStamp - lastAt;
      lastAt = e.timeStamp;
      if (gap > QUIET_MS) {
        total = 0;
        spent = false;
        flowing = false;
      } else if (gap <= NOTCH_GAP_MS) {
        flowing = true;
      } else if (!flowing && Math.abs(step) >= NOTCH_PX) {
        total = 0;
        spent = false;
      }
      if (!latest.current.enabled) spent = true;
      if (spent) return;
      total += step;
      if (Math.abs(total) < TURN_PX) return;
      spent = true;
      latest.current.turnPage(total > 0 ? 1 : -1);
    };

    root.addEventListener('wheel', onWheel, { passive: false });
    return () => root.removeEventListener('wheel', onWheel);
  }, [rootRef, active]);
}
