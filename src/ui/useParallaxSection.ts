import { useEffect, useState } from 'react';
import { getParallaxScale } from './landingParallax';

export interface DeviceMotionState {
  scale: number;
  allowTilt: boolean;
  reducedMotion: boolean;
  isDesktop: boolean;
}

function readDeviceMotion(): DeviceMotionState {
  if (typeof window === 'undefined') {
    return { scale: 1, allowTilt: true, reducedMotion: false, isDesktop: true };
  }
  const reducedMotion =
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  const isCoarsePointer =
    window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const isDesktop = window.innerWidth >= 1024;
  const scale = getParallaxScale({
    viewportWidth: window.innerWidth,
    isCoarsePointer,
    reducedMotion,
  });
  return {
    scale,
    allowTilt: !reducedMotion && !isCoarsePointer && isDesktop,
    reducedMotion,
    isDesktop,
  };
}

/**
 * Subscribes once to viewport & media-query changes so scroll-linked GPU
 * parallax never polls `matchMedia` or `getBoundingClientRect` during scrolling.
 */
export function useDeviceMotionProfile(): DeviceMotionState {
  const [profile, setProfile] = useState<DeviceMotionState>(() => readDeviceMotion());

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const sync = () => {
      const next = readDeviceMotion();
      setProfile((prev) =>
        prev.scale === next.scale &&
        prev.allowTilt === next.allowTilt &&
        prev.reducedMotion === next.reducedMotion &&
        prev.isDesktop === next.isDesktop
          ? prev
          : next
      );
    };

    const reducedMq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const coarseMq = window.matchMedia?.('(pointer: coarse)');

    sync();
    window.addEventListener('resize', sync, { passive: true });
    reducedMq?.addEventListener?.('change', sync);
    coarseMq?.addEventListener?.('change', sync);

    return () => {
      window.removeEventListener('resize', sync);
      reducedMq?.removeEventListener?.('change', sync);
      coarseMq?.removeEventListener?.('change', sync);
    };
  }, []);

  return profile;
}
