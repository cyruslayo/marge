/**
 * Pure parallax, scrollytelling, and "Paper & Ink" 60-120fps motion tokens.
 * Kept DOM-free so critically damped springs, overlap budgets, continuous
 * waveform clip math, and activation bands can be unit-tested deterministically.
 */

export interface ParallaxDeviceProfile {
  viewportWidth: number;
  isCoarsePointer: boolean;
  reducedMotion: boolean;
}

export interface PointerOffset {
  x: number;
  y: number;
}

export type NoteDemoMode = 'highlight' | 'note' | 'thread';
export type PrivacyDemoMode = 'solo' | 'circle';

export interface ChoreographyStep<T> {
  readonly delayMs: number;
  readonly value: T;
}

/**
 * Rule 1 — "Paper & Ink" Easing & Critically Damped Springs (Zero Bounce).
 * Damping ratio zeta = damping / (2 * sqrt(stiffness * mass)) >= 1.0 ensures
 * surfaces settle like linen paper with zero elastic rubber-band overshoot.
 */
export const PAPER_EASE = [0.22, 1, 0.36, 1] as const;
export const PAPER_EXIT_EASE = [0.4, 0, 1, 1] as const;
export const ANIME_PAPER_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)' as const;
export const ANIME_PAPER_EXIT_EASE = 'cubic-bezier(0.4, 0, 1, 1)' as const;

/** Anime.js ScrollObserver smooth sync factor: liquid 1:1 GPU scrub with subtle inertia. */
export const SCROLL_SYNC_DAMP = 0.45 as const;

export const PAPER_SPRING = {
  type: 'spring' as const,
  stiffness: 340,
  damping: 38,
  mass: 1,
};

export const SLIDER_SPRING = {
  type: 'spring' as const,
  stiffness: 240,
  damping: 32,
  mass: 1,
};

/** Liquid 1:1 GPU scroll spring: tight response with subtle damped inertia, zero bounce. */
export const SCROLL_DAMP_SPRING = {
  stiffness: 260,
  damping: 34,
  mass: 0.5,
  restDelta: 0.0005,
} as const;

/** Smooth desktop pointer-tilt spring for hero depth planes. */
export const POINTER_TILT_SPRING = {
  stiffness: 180,
  damping: 28,
  mass: 0.6,
  restDelta: 0.01,
} as const;

/**
 * Rule 4 — Asymmetric Enter / Exit Durations & Overlapping Continuity (seconds).
 * Exits clear swiftly (140–200ms); entrances overlap cleanly inside fixed-height
 * frames (340–440ms) with zero dead-air void.
 */
export const MOTION_TIMING = {
  enter: 0.34,
  exit: 0.14,
  stageEnter: 0.34,
  stageExit: 0.14,
  blurReveal: 0.44,
  blurRelock: 0.22,
  drawerEnter: 0.34,
  drawerExit: 0.16,
  /** Overlapping continuity delays (seconds) */
  overlapCrossfade: 0.08,
  overlapCardWarm: 0.04,
  overlapLockExit: 0.05,
  overlapBlurReveal: 0.09,
  overlapNoteEnter: 0.04,
  overlapThreadReply: 0.22,
  overlapDrawerOpen: 0.04,
  overlapPreviewInner: 0.1,
} as const;

/** Millisecond timing table for Anime.js v4/v5 WAAPI animations & timelines. */
export const ANIME_TIMING_MS = {
  enter: Math.round(MOTION_TIMING.enter * 1000),
  exit: Math.round(MOTION_TIMING.exit * 1000),
  stageEnter: Math.round(MOTION_TIMING.stageEnter * 1000),
  stageExit: Math.round(MOTION_TIMING.stageExit * 1000),
  blurReveal: Math.round(MOTION_TIMING.blurReveal * 1000),
  blurRelock: Math.round(MOTION_TIMING.blurRelock * 1000),
  drawerEnter: Math.round(MOTION_TIMING.drawerEnter * 1000),
  drawerExit: Math.round(MOTION_TIMING.drawerExit * 1000),
  overlapCrossfade: Math.round(MOTION_TIMING.overlapCrossfade * 1000),
  overlapCardWarm: Math.round(MOTION_TIMING.overlapCardWarm * 1000),
  overlapLockExit: Math.round(MOTION_TIMING.overlapLockExit * 1000),
  overlapBlurReveal: Math.round(MOTION_TIMING.overlapBlurReveal * 1000),
  overlapThreadReply: Math.round(MOTION_TIMING.overlapThreadReply * 1000),
  overlapPreviewInner: Math.round(MOTION_TIMING.overlapPreviewInner * 1000),
} as const;

/**
 * Rule 2 — Anticipation pause before starting an in-view preview so the eye
 * always registers the resting "before" state first.
 */
export const CHOREOGRAPHY_SETTLE_MS = 500;

/**
 * Rule 5 — Staging activation band used with `threshold: 0` (`amount: 'some'`).
 */
export const DEMO_VIEWPORT_MARGIN = '-20% 0px -20% 0px' as const;

/** Tighter center band for stacked vertical proof cards on mobile. */
export const MOBILE_CARD_VIEWPORT_MARGIN = '-28% 0px -28% 0px' as const;

/**
 * Rule 2 — Human reading dwell schedules (measured after CHOREOGRAPHY_SETTLE_MS).
 */
export const SPOILER_SEQUENCE: readonly ChoreographyStep<number>[] = [
  { delayMs: 0, value: 1 },
  { delayMs: 1600, value: 2 },
  { delayMs: 4100, value: 3 },
];

export const MARGINALIA_SEQUENCE: readonly ChoreographyStep<NoteDemoMode>[] = [
  { delayMs: 0, value: 'highlight' },
  { delayMs: 1600, value: 'note' },
  { delayMs: 4100, value: 'thread' },
];

export const PRIVACY_SEQUENCE: readonly ChoreographyStep<PrivacyDemoMode>[] = [
  { delayMs: 0, value: 'solo' },
  { delayMs: 1800, value: 'circle' },
];

export const PROOF_SEQUENCE: readonly ChoreographyStep<number>[] = [
  { delayMs: 0, value: 0 },
  { delayMs: 3200, value: 1 },
  { delayMs: 6400, value: 2 },
];

/** Clamps a finite number into [min, max]. */
export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * Computes spring damping ratio zeta = damping / (2 * sqrt(stiffness * mass)).
 * Values >= 1.0 are critically damped / overdamped (zero overshoot bounce).
 */
export function computeSpringDampingRatio(
  stiffness: number,
  damping: number,
  mass = 1
): number {
  const denom = 2 * Math.sqrt(Math.max(1e-6, stiffness * Math.max(1e-6, mass)));
  return Math.round((damping / denom) * 1000) / 1000;
}

/**
 * Computes the right-edge inset percentage [100..0] for a waveform reveal.
 */
export function computeWaveformClipPercent(progress: number): number {
  const p = clamp(progress, 0, 1);
  return Math.round((1 - p) * 10000) / 100;
}

/**
 * Pure GPU compositor transform offset [-100..0]% for sliding a full-width
 * waveform reveal mask and playhead track with `transform: translateX(...)`
 * (zero CSS `left` or `clip-path` layout/paint work).
 */
export function computeWaveformTrackOffsetPercent(progress: number): number {
  const p = clamp(progress, 0, 1);
  const raw = Math.round((p - 1) * 10000) / 100;
  return raw === 0 ? 0 : raw;
}

/**
 * Resolves the active scrollytelling beat purely from cached document offsets
 * (`docTop`, `height`) and current `scrollY` — zero per-frame `getBoundingClientRect()`.
 */
export function computeCachedBeatIndex(
  scrollY: number,
  cachedBeats: readonly { docTop: number; height: number }[],
  viewportHeight: number,
  focalRatio = 0.42
): number {
  if (cachedBeats.length === 0) return 0;
  const safeScrollY = Number.isFinite(scrollY) ? scrollY : 0;
  const relativeRects = cachedBeats.map((b) => ({
    top: b.docTop - safeScrollY,
    height: b.height,
  }));
  return resolveScrollBeatState(relativeRects, viewportHeight, focalRatio).activeBeat;
}

/**
 * Computes deterministic translateX percentage for an equal-width segmented
 * indicator pill so tab switches run on GPU transform with zero FLIP jitter.
 */
export function computeSegmentedPillOffset(activeIndex: number, totalCount: number): number {
  if (totalCount <= 1) return 0;
  const safeIndex = Math.round(clamp(activeIndex, 0, totalCount - 1));
  return safeIndex * 100;
}

/**
 * Pure equivalent of `IntersectionObserver({ rootMargin: '-20% 0px -20% 0px', threshold: 0 })`.
 */
export function isElementInActivationBand(
  rectTop: number,
  rectBottom: number,
  viewportHeight: number,
  insetRatio = 0.2
): boolean {
  if (viewportHeight <= 0 || rectBottom <= rectTop) return false;
  const inset = clamp(insetRatio, 0, 0.45);
  const bandTop = viewportHeight * inset;
  const bandBottom = viewportHeight * (1 - inset);
  return rectBottom > bandTop && rectTop < bandBottom;
}

/** Computes normalized progress [0, 1] as an element travels through the viewport. */
export function computeSectionProgress(
  rectTop: number,
  rectHeight: number,
  viewportHeight: number
): number {
  const span = Math.max(1, viewportHeight + Math.max(0, rectHeight));
  return clamp((viewportHeight - rectTop) / span, 0, 1);
}

/** Computes normalized reading progress [0, 1] for a single scrollytelling beat. */
export function computeBeatScrollProgress(
  rectTop: number,
  rectHeight: number,
  viewportHeight: number,
  focalRatio = 0.42
): number {
  const height = Math.max(1, rectHeight);
  const focalY = Math.max(0, viewportHeight) * clamp(focalRatio, 0.1, 0.9);
  return clamp((focalY - rectTop) / height, 0, 1);
}

/** Selects which beat currently owns the viewport focal line. */
export function resolveScrollBeatState(
  rects: readonly { top: number; height: number }[],
  viewportHeight: number,
  focalRatio = 0.42
): { activeBeat: number; beatProgress: number } {
  if (rects.length === 0) return { activeBeat: 0, beatProgress: 0 };

  const focalY = Math.max(0, viewportHeight) * clamp(focalRatio, 0.1, 0.9);

  if (focalY <= rects[0].top) {
    return { activeBeat: 0, beatProgress: 0 };
  }

  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    const bottom = r.top + Math.max(1, r.height);
    if (focalY <= bottom) {
      return {
        activeBeat: i,
        beatProgress: computeBeatScrollProgress(r.top, r.height, viewportHeight, focalRatio),
      };
    }
    const next = rects[i + 1];
    if (next && focalY < next.top) {
      return { activeBeat: i, beatProgress: 1 };
    }
  }

  return { activeBeat: rects.length - 1, beatProgress: 1 };
}

/** Resolves the active step value in a timed choreography sequence at `elapsedMs`. */
export function resolveChoreographyStep<T>(
  sequence: readonly ChoreographyStep<T>[],
  elapsedMs: number
): T {
  const safeElapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  let current = sequence[0].value;
  for (const step of sequence) {
    if (safeElapsed >= step.delayMs) {
      current = step.value;
    } else {
      break;
    }
  }
  return current;
}

/** Computes hero scroll progress [0, 1] from top of document. */
export function computeHeroScrollProgress(scrollY: number, heroHeight: number): number {
  const height = Math.max(1, heroHeight);
  return clamp(scrollY / height, 0, 1);
}

/** Adaptive parallax intensity across desktop, mobile touch, and reduced motion. */
export function getParallaxScale(profile: ParallaxDeviceProfile): number {
  if (profile.reducedMotion) return 0;
  if (profile.isCoarsePointer || profile.viewportWidth < 1024) return 0.35;
  return 1;
}

/** Maps normalized progress [0, 1] centered around 0.5 into a pixel translation. */
export function computeLayerOffset(
  progress: number,
  maxTravelPx: number,
  scale: number
): number {
  if (scale <= 0 || maxTravelPx === 0) return 0;
  const centered = clamp(progress, 0, 1) - 0.5;
  const raw = centered * 2 * maxTravelPx * scale;
  return Math.round(raw * 100) / 100;
}

/** Computes subtle damped pointer-tilt offset in pixels for fine-pointer desktop heroes. */
export function computePointerTilt(
  normX: number,
  normY: number,
  maxPx: number,
  enabled: boolean
): PointerOffset {
  if (!enabled || maxPx <= 0) return { x: 0, y: 0 };
  const x = Math.round(clamp(normX, -1, 1) * maxPx * 100) / 100;
  const y = Math.round(clamp(normY, -1, 1) * maxPx * 100) / 100;
  return { x, y };
}

/** Resolves which scrollytelling beat (0..totalBeats-1) owns a given progress [0, 1]. */
export function resolveActiveBeat(progress: number, totalBeats: number): number {
  if (totalBeats <= 1) return 0;
  const p = clamp(progress, 0, 1);
  if (p >= 1) return totalBeats - 1;
  return Math.min(totalBeats - 1, Math.floor(p * totalBeats));
}

/** Spoiler Shield rule: notes anchored at or before the reader's chapter are visible. */
export function isNoteRevealed(noteChapter: number, readerChapter: number): boolean {
  return noteChapter <= readerChapter;
}

/** Formats elapsed seconds for the voice memo preview card with tabular digits. */
export function formatMemoTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}
