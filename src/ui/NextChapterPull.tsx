import { useEffect, useRef, useState } from 'react';

const TOUCH_PULL_PX = 110;
const WHEEL_PULL_PX = 240;
/** A pause this long separates a new scroll from the momentum of the last, even a stuttering one. */
const WHEEL_QUIET_MS = 350;
const WHEEL_FORGET_MS = 1200;

function atPageEnd(): boolean {
  return document.documentElement.scrollHeight - window.innerHeight - window.scrollY <= 4;
}

/**
 * Scroll view: scrolling on past the end of a chapter opens the next one. Only a scroll that
 * begins at the end counts, so a fling that lands there never carries the reader past it.
 */
export function NextChapterPull({
  title,
  enabled,
  onAdvance,
}: {
  title: string;
  enabled: boolean;
  onAdvance: () => void;
}) {
  const [progress, setProgress] = useState(0);
  const onAdvanceRef = useRef(onAdvance);
  onAdvanceRef.current = onAdvance;

  useEffect(() => {
    if (!enabled) return;
    let startX = 0;
    let startY: number | null = null;
    let pull = 0;
    let wheelArmed = false;
    let wheelTotal = 0;
    let lastWheelAt = -Infinity;
    let forgetTimer = 0;

    const reset = () => {
      startY = null;
      pull = 0;
      wheelTotal = 0;
      window.clearTimeout(forgetTimer);
      setProgress(0);
    };
    const advance = () => {
      wheelArmed = false;
      reset();
      onAdvanceRef.current();
    };

    const onTouchStart = (e: TouchEvent) => {
      const one = e.touches.length === 1 && atPageEnd() && !window.getSelection()?.toString();
      reset();
      if (!one) return;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
    };
    const onTouchMove = (e: TouchEvent) => {
      if (startY === null) return;
      const up = startY - e.touches[0].clientY;
      const across = Math.abs(e.touches[0].clientX - startX);
      pull = up > across && atPageEnd() ? Math.min(1, up / TOUCH_PULL_PX) : 0;
      setProgress(pull);
    };
    const onTouchEnd = () => {
      if (pull >= 1) advance();
      else if (startY !== null) reset();
    };

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return;
      const quiet = e.timeStamp - lastWheelAt > WHEEL_QUIET_MS;
      lastWheelAt = e.timeStamp;
      if (quiet) wheelArmed = atPageEnd();
      if (e.deltaY <= 0 || !atPageEnd()) {
        wheelArmed = false;
        if (wheelTotal > 0) reset();
        return;
      }
      if (!wheelArmed) return;
      wheelTotal += e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY;
      if (wheelTotal >= WHEEL_PULL_PX) {
        advance();
        return;
      }
      setProgress(wheelTotal / WHEEL_PULL_PX);
      window.clearTimeout(forgetTimer);
      forgetTimer = window.setTimeout(reset, WHEEL_FORGET_MS);
    };

    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: true });
    window.addEventListener('touchend', onTouchEnd);
    window.addEventListener('touchcancel', reset);
    window.addEventListener('wheel', onWheel, { passive: true });
    return () => {
      reset();
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('touchcancel', reset);
      window.removeEventListener('wheel', onWheel);
    };
  }, [enabled]);

  // The buttons above do the same for keyboards and screen readers.
  return (
    <div aria-hidden="true" className="marge-muted mt-8 text-center font-sans text-xs">
      <p className="truncate">
        {progress >= 1 ? 'Let go to open ' : 'Keep scrolling for '}
        <span className="font-medium">{title}</span>
      </p>
      <div className="marge-track mx-auto mt-3 h-0.5 w-24 overflow-hidden rounded-full">
        <div
          style={{ transform: `scaleX(${progress})`, backgroundColor: 'var(--reader-accent)' }}
          className="h-full origin-left transition-transform duration-100"
        />
      </div>
    </div>
  );
}
