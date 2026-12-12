import { describe, expect, it } from 'vitest';
import {
  ANIME_TIMING_MS,
  CHOREOGRAPHY_SETTLE_MS,
  clamp,
  computeBeatScrollProgress,
  computeCachedBeatIndex,
  computeHeroScrollProgress,
  computeLayerOffset,
  computePointerTilt,
  computeSectionProgress,
  computeSegmentedPillOffset,
  computeSpringDampingRatio,
  computeWaveformClipPercent,
  computeWaveformTrackOffsetPercent,
  formatMemoTime,
  getParallaxScale,
  isElementInActivationBand,
  isNoteRevealed,
  MARGINALIA_SEQUENCE,
  MOTION_TIMING,
  PAPER_SPRING,
  POINTER_TILT_SPRING,
  PRIVACY_SEQUENCE,
  PROOF_SEQUENCE,
  resolveActiveBeat,
  resolveChoreographyStep,
  resolveScrollBeatState,
  SCROLL_DAMP_SPRING,
  SCROLL_SYNC_DAMP,
  SLIDER_SPRING,
  SPOILER_SEQUENCE,
} from './landingParallax';

describe('landingParallax pure calculations & 60-120fps motion rules', () => {
  it('enforces critically damped springs (zero bounce) across controls, scroll, and tilt', () => {
    expect(
      computeSpringDampingRatio(PAPER_SPRING.stiffness, PAPER_SPRING.damping, PAPER_SPRING.mass)
    ).toBeGreaterThanOrEqual(1);
    expect(
      computeSpringDampingRatio(SLIDER_SPRING.stiffness, SLIDER_SPRING.damping, SLIDER_SPRING.mass)
    ).toBeGreaterThanOrEqual(1);
    expect(
      computeSpringDampingRatio(
        SCROLL_DAMP_SPRING.stiffness,
        SCROLL_DAMP_SPRING.damping,
        SCROLL_DAMP_SPRING.mass
      )
    ).toBeGreaterThanOrEqual(1);
    expect(
      computeSpringDampingRatio(
        POINTER_TILT_SPRING.stiffness,
        POINTER_TILT_SPRING.damping,
        POINTER_TILT_SPRING.mass
      )
    ).toBeGreaterThanOrEqual(1);

    expect(MOTION_TIMING.exit).toBeLessThan(MOTION_TIMING.enter);
    expect(MOTION_TIMING.stageExit).toBeLessThan(MOTION_TIMING.stageEnter);
    expect(MOTION_TIMING.drawerExit).toBeLessThan(MOTION_TIMING.drawerEnter);
    expect(MOTION_TIMING.blurRelock).toBeLessThan(MOTION_TIMING.blurReveal);
    expect(MOTION_TIMING.overlapCrossfade).toBeLessThan(MOTION_TIMING.exit);
    expect(ANIME_TIMING_MS.exit).toBeLessThan(ANIME_TIMING_MS.enter);
    expect(ANIME_TIMING_MS.overlapCrossfade).toBeLessThan(ANIME_TIMING_MS.exit);
    expect(SCROLL_SYNC_DAMP).toBeGreaterThan(0);
    expect(SCROLL_SYNC_DAMP).toBeLessThanOrEqual(1);
    expect(CHOREOGRAPHY_SETTLE_MS).toBeGreaterThanOrEqual(450);
  });

  it('computes pure GPU waveform translateX track offsets, clip insets, cached beats, and pill offsets', () => {
    expect(computeWaveformClipPercent(0)).toBe(100);
    expect(computeWaveformClipPercent(0.25)).toBe(75);
    expect(computeWaveformClipPercent(0.5)).toBe(50);
    expect(computeWaveformClipPercent(1)).toBe(0);
    expect(computeWaveformClipPercent(1.5)).toBe(0);
    expect(computeWaveformClipPercent(-0.2)).toBe(100);

    expect(computeWaveformTrackOffsetPercent(0)).toBe(-100);
    expect(computeWaveformTrackOffsetPercent(0.25)).toBe(-75);
    expect(computeWaveformTrackOffsetPercent(0.5)).toBe(-50);
    expect(computeWaveformTrackOffsetPercent(1)).toBe(0);
    expect(computeWaveformTrackOffsetPercent(1.4)).toBe(0);
    expect(computeWaveformTrackOffsetPercent(-0.3)).toBe(-100);

    const cachedBeats = [
      { docTop: 900, height: 320 },
      { docTop: 1260, height: 320 },
      { docTop: 1620, height: 320 },
      { docTop: 1980, height: 320 },
    ];
    expect(computeCachedBeatIndex(400, cachedBeats, 900)).toBe(0);
    expect(computeCachedBeatIndex(950, cachedBeats, 900)).toBe(1);
    expect(computeCachedBeatIndex(1350, cachedBeats, 900)).toBe(2);
    expect(computeCachedBeatIndex(1800, cachedBeats, 900)).toBe(3);

    expect(computeSegmentedPillOffset(0, 3)).toBe(0);
    expect(computeSegmentedPillOffset(1, 3)).toBe(100);
    expect(computeSegmentedPillOffset(2, 3)).toBe(200);
    expect(computeSegmentedPillOffset(9, 3)).toBe(200);
    expect(computeSegmentedPillOffset(-1, 2)).toBe(0);
  });

  it('clamps finite and non-finite inputs safely', () => {
    expect(clamp(0.5, 0, 1)).toBe(0.5);
    expect(clamp(-2, 0, 1)).toBe(0);
    expect(clamp(5, 0, 1)).toBe(1);
    expect(clamp(Number.NaN, 0, 1)).toBe(0);
  });

  it('activates cleanly via rootMargin band for both normal and taller-than-viewport mobile cards', () => {
    expect(isElementInActivationBand(520, 1240, 600, 0.2)).toBe(false);
    expect(isElementInActivationBand(-60, 660, 600, 0.2)).toBe(true);
    expect(isElementInActivationBand(-800, 80, 600, 0.2)).toBe(false);
    expect(isElementInActivationBand(200, 450, 600, 0.2)).toBe(true);
  });

  it('computes section progress, beat progress, and stacked beat rects', () => {
    expect(computeSectionProgress(900, 600, 900)).toBe(0);
    expect(computeSectionProgress(-600, 600, 900)).toBe(1);
    expect(computeSectionProgress(150, 600, 900)).toBe(0.5);

    expect(computeBeatScrollProgress(420, 500, 1000)).toBe(0);
    expect(computeBeatScrollProgress(170, 500, 1000)).toBe(0.5);

    const rects = [
      { top: 100, height: 500 },
      { top: 660, height: 500 },
      { top: 1220, height: 500 },
    ];
    expect(resolveScrollBeatState(rects, 1000)).toEqual({ activeBeat: 0, beatProgress: 0.64 });
  });

  it('resolves calibrated human-reading dwell schedules cleanly', () => {
    expect(resolveChoreographyStep(SPOILER_SEQUENCE, 0)).toBe(1);
    expect(resolveChoreographyStep(SPOILER_SEQUENCE, 1500)).toBe(1);
    expect(resolveChoreographyStep(SPOILER_SEQUENCE, 1600)).toBe(2);
    expect(resolveChoreographyStep(SPOILER_SEQUENCE, 4000)).toBe(2);
    expect(resolveChoreographyStep(SPOILER_SEQUENCE, 4100)).toBe(3);

    expect(resolveChoreographyStep(MARGINALIA_SEQUENCE, 0)).toBe('highlight');
    expect(resolveChoreographyStep(MARGINALIA_SEQUENCE, 1600)).toBe('note');
    expect(resolveChoreographyStep(MARGINALIA_SEQUENCE, 4100)).toBe('thread');

    expect(resolveChoreographyStep(PRIVACY_SEQUENCE, 1000)).toBe('solo');
    expect(resolveChoreographyStep(PRIVACY_SEQUENCE, 1800)).toBe('circle');

    expect(resolveChoreographyStep(PROOF_SEQUENCE, 0)).toBe(0);
    expect(resolveChoreographyStep(PROOF_SEQUENCE, 3200)).toBe(1);
    expect(resolveChoreographyStep(PROOF_SEQUENCE, 6400)).toBe(2);
  });

  it('computes hero scroll progress, adaptive parallax scale, and pointer tilt', () => {
    expect(computeHeroScrollProgress(0, 800)).toBe(0);
    expect(computeHeroScrollProgress(400, 800)).toBe(0.5);
    expect(computeHeroScrollProgress(1200, 800)).toBe(1);

    expect(
      getParallaxScale({ viewportWidth: 1440, isCoarsePointer: false, reducedMotion: false })
    ).toBe(1);
    expect(
      getParallaxScale({ viewportWidth: 390, isCoarsePointer: true, reducedMotion: false })
    ).toBe(0.35);
    expect(
      getParallaxScale({ viewportWidth: 1440, isCoarsePointer: false, reducedMotion: true })
    ).toBe(0);

    expect(computeLayerOffset(1, 60, 1)).toBe(60);
    expect(computeLayerOffset(1, 60, 0.35)).toBe(21);
    expect(computePointerTilt(0.5, -1, 8, true)).toEqual({ x: 4, y: -8 });
    expect(computePointerTilt(0.5, -1, 8, false)).toEqual({ x: 0, y: 0 });
  });

  it('resolves scrollytelling beats, Spoiler Shield visibility, and voice memo clock', () => {
    expect(resolveActiveBeat(0, 4)).toBe(0);
    expect(resolveActiveBeat(0.55, 4)).toBe(2);
    expect(resolveActiveBeat(1, 4)).toBe(3);

    expect(isNoteRevealed(1, 1)).toBe(true);
    expect(isNoteRevealed(2, 1)).toBe(false);
    expect(isNoteRevealed(2, 2)).toBe(true);

    expect(formatMemoTime(0)).toBe('0:00');
    expect(formatMemoTime(7.9)).toBe('0:07');
    expect(formatMemoTime(14)).toBe('0:14');
  });
});
