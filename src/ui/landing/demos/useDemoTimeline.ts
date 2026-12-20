import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { createTimeline, type Timeline } from 'animejs';

export interface DemoTimelineOptions {
  /** Element the demo lives in: observed for visibility and size. */
  targetRef: RefObject<HTMLElement | null>;
  /** Adds the demo's tweens to a fresh, non-autoplaying looping timeline. */
  buildTimeline: (tl: Timeline) => void;
  /** Pause between loops, in ms. */
  loopDelayMs?: number;
  /** Fraction of the target that must be on screen before it plays. */
  threshold?: number;
}

export interface DemoTimelineControls {
  /**
   * True when nothing should animate (reduced motion, or no IntersectionObserver / matchMedia).
   * The scene then renders its end state statically through React, not through animejs.
   */
  staticFrame: boolean;
  /** True when the user has paused the demo. */
  paused: boolean;
  togglePause: () => void;
  /** Restarts the loop from the resting page. */
  replay: () => void;
}

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const RESIZE_REBUILD_DELAY_MS = 150;
const PHONE_BREAKPOINT_PX = 640;

/** Phone layout (<640px) is the only width class that changes the script. */
export function isPhoneWidth(): boolean {
  return typeof window !== 'undefined' && window.innerWidth < PHONE_BREAKPOINT_PX;
}

/**
 * Drives a scripted animejs timeline that plays only while its target is on screen
 * and the document is visible. The timeline is built lazily on first view, and rebuilt
 * after resizes so DOM measurements stay correct. Cleanup reverts the timeline and
 * disconnects every observer.
 */
export function useDemoTimeline({
  targetRef,
  buildTimeline,
  loopDelayMs = 1500,
  threshold = 0.35,
}: DemoTimelineOptions): DemoTimelineControls {
  const [staticFrame, setStaticFrame] = useState(false);
  const [paused, setPaused] = useState(false);

  const buildRef = useRef(buildTimeline);
  const pausedRef = useRef(false);
  const inViewRef = useRef(false);
  const hiddenRef = useRef(false);
  const phoneRef = useRef<boolean | null>(null);
  const tlRef = useRef<Timeline | null>(null);

  // Keep the latest builder without re-running the observer effect on every render.
  useEffect(() => {
    buildRef.current = buildTimeline;
  });

  const sync = useCallback(() => {
    const tl = tlRef.current;
    if (!tl) return;
    const shouldRun = inViewRef.current && !hiddenRef.current && !pausedRef.current;
    if (shouldRun) tl.play();
    else tl.pause();
  }, []);

  useEffect(() => {
    const target = targetRef.current;
    const supported =
      typeof IntersectionObserver !== 'undefined' && typeof window.matchMedia === 'function';
    const reduced = supported && window.matchMedia(REDUCED_MOTION_QUERY).matches;

    if (!target || !supported || reduced) {
      setStaticFrame(true);
      return;
    }
    setStaticFrame(false);

    let resizeTimer: number | undefined;

    const build = () => {
      // A rebuild after a resize keeps its place in the loop, unless the layout crossed the phone breakpoint.
      const prev = tlRef.current;
      const prevTime = prev ? prev.currentTime : 0;
      const prevPhone = phoneRef.current;
      prev?.revert();
      const tl = createTimeline({ autoplay: false, loop: true, loopDelay: loopDelayMs });
      buildRef.current(tl);
      const phone = isPhoneWidth();
      phoneRef.current = phone;
      if (prev && phone === prevPhone) tl.seek(prevTime);
      tlRef.current = tl;
      sync();
    };

    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        inViewRef.current = entry.isIntersecting && entry.intersectionRatio >= threshold;
        if (inViewRef.current && !tlRef.current) build();
        else sync();
      },
      { threshold: [0, threshold] }
    );
    io.observe(target);

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (!tlRef.current) return;
            window.clearTimeout(resizeTimer);
            resizeTimer = window.setTimeout(build, RESIZE_REBUILD_DELAY_MS);
          })
        : null;
    ro?.observe(target);

    const onVisibility = () => {
      hiddenRef.current = document.hidden;
      sync();
    };
    hiddenRef.current = document.hidden;
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.clearTimeout(resizeTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      io.disconnect();
      ro?.disconnect();
      tlRef.current?.revert();
      tlRef.current = null;
      inViewRef.current = false;
    };
  }, [targetRef, loopDelayMs, threshold, sync]);

  const togglePause = useCallback(() => {
    pausedRef.current = !pausedRef.current;
    setPaused(pausedRef.current);
    sync();
  }, [sync]);

  const replay = useCallback(() => {
    pausedRef.current = false;
    setPaused(false);
    const tl = tlRef.current;
    if (tl) {
      tl.restart();
      sync();
    }
  }, [sync]);

  return { staticFrame, paused, togglePause, replay };
}
