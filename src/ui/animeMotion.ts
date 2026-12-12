import { spring, waapi, type WAAPIAnimation, type WAAPIAnimationParams } from 'animejs';
import {
  ANIME_PAPER_EASE,
  ANIME_PAPER_EXIT_EASE,
  ANIME_TIMING_MS,
  PAPER_SPRING,
  SLIDER_SPRING,
} from './landingParallax';

/**
 * Critically damped Anime.js springs converted to native WAAPI CSS linear()
 * curves so segmented pills and progress bars settle smoothly off the main thread.
 */
export const ANIME_PAPER_SPRING = spring({
  stiffness: PAPER_SPRING.stiffness,
  damping: PAPER_SPRING.damping,
  mass: PAPER_SPRING.mass,
});

export const ANIME_SLIDER_SPRING = spring({
  stiffness: SLIDER_SPRING.stiffness,
  damping: SLIDER_SPRING.damping,
  mass: SLIDER_SPRING.mass,
});

function extractFinalValue(val: unknown): string | null {
  if (val === undefined || val === null) return null;
  if (Array.isArray(val)) {
    return val.length > 0 ? String(val[val.length - 1]) : null;
  }
  if (typeof val === 'object' && 'to' in (val as Record<string, unknown>)) {
    const toVal = (val as { to?: unknown }).to;
    return extractFinalValue(toVal);
  }
  return String(val);
}

/**
 * Runs a direct compositor-thread WAAPI animation (`transform` / `opacity`)
 * via Anime.js `waapi.animate`. Uses direct CSS `transform` instead of custom
 * properties so Chromium, WebKit, and Gecko keep the animation on the GPU
 * compositor thread. Commits final inline styles cleanly on completion and
 * settles instantaneously under reduced motion.
 */
export function runCompositorWaapi(
  el: HTMLElement | null,
  params: WAAPIAnimationParams,
  reducedMotion: boolean
): WAAPIAnimation | null {
  if (!el) return null;

  const finalOpacity = extractFinalValue(params.opacity);
  const finalTransform = extractFinalValue(params.transform);

  if (reducedMotion || typeof el.animate !== 'function') {
    if (finalOpacity !== null) el.style.opacity = finalOpacity;
    if (finalTransform !== null) el.style.transform = finalTransform;
    return null;
  }

  return waapi.animate(el, {
    ...params,
    onComplete: (self) => {
      if (finalOpacity !== null) el.style.opacity = finalOpacity;
      if (finalTransform !== null) el.style.transform = finalTransform;
      if (typeof params.onComplete === 'function') {
        params.onComplete.call(self, self);
      }
    },
  });
}

export interface PaneTransitionOptions {
  enterDuration?: number;
  exitDuration?: number;
  enterDelay?: number;
  enterOffsetY?: number;
  exitOffsetY?: number;
  immediate?: boolean;
}

/**
 * Crossfades an always-mounted pane inside a fixed-height grid stage using
 * pure GPU `opacity` + `transform: translate3d(...)`, eliminating mid-scroll
 * React mount/unmount spikes on frame 0 and preventing blank transition frames.
 */
export function syncPreMountedPane(
  el: HTMLElement | null,
  active: boolean,
  reducedMotion: boolean,
  options: PaneTransitionOptions = {}
): WAAPIAnimation | null {
  if (!el) return null;

  const {
    enterDuration = ANIME_TIMING_MS.enter,
    exitDuration = ANIME_TIMING_MS.exit,
    enterDelay = Math.round(ANIME_TIMING_MS.overlapCrossfade * 0.5),
    enterOffsetY = 6,
    exitOffsetY = -5,
    immediate = false,
  } = options;

  el.style.pointerEvents = active ? 'auto' : 'none';
  el.style.zIndex = active ? '2' : '1';

  if (immediate || reducedMotion || typeof el.animate !== 'function') {
    el.style.opacity = active ? '1' : '0';
    el.style.transform = 'translate3d(0px, 0px, 0px)';
    return null;
  }

  if (active) {
    return runCompositorWaapi(
      el,
      {
        opacity: [0, 1],
        transform: [`translate3d(0px, ${enterOffsetY}px, 0px)`, 'translate3d(0px, 0px, 0px)'],
        duration: enterDuration,
        delay: enterDelay,
        ease: ANIME_PAPER_EASE,
      },
      false
    );
  }

  return runCompositorWaapi(
    el,
    {
      opacity: [1, 0],
      transform: ['translate3d(0px, 0px, 0px)', `translate3d(0px, ${exitOffsetY}px, 0px)`],
      duration: exitDuration,
      delay: 0,
      ease: ANIME_PAPER_EXIT_EASE,
    },
    false
  );
}

/**
 * Slides an equal-width segmented pill indicator via compositor `transform: translate3d`.
 */
export function slideSegmentedPill(
  el: HTMLElement | null,
  offsetPercent: number,
  reducedMotion: boolean,
  immediate = false
): WAAPIAnimation | null {
  if (!el) return null;
  const targetTransform = `translate3d(${offsetPercent}%, 0px, 0px)`;
  if (immediate || reducedMotion || typeof el.animate !== 'function') {
    el.style.transform = targetTransform;
    return null;
  }
  return runCompositorWaapi(
    el,
    {
      transform: targetTransform,
      ease: ANIME_PAPER_SPRING,
    },
    false
  );
}
