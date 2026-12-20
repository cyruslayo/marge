import { useEffect, useRef } from 'react';
import { createAnimatable, createScope, onScroll, waapi, type AnimatableObject } from 'animejs';
import { computePointerTilt, SCROLL_SYNC_DAMP } from './landingParallax';
import { LandingCtaButtons, type LandingActionProps } from './landingCtas';
import { HeroSameSentenceDemo } from './landing/demos/HeroSameSentenceDemo';

interface ParallaxHeroProps extends LandingActionProps {
  sampleError: string | null;
}

interface TiltRig {
  p0: AnimatableObject;
}

export function ParallaxHero({
  bookCount,
  loadingSample,
  sampleError,
  onOpenLibrary,
  onTrySampleBook,
}: ParallaxHeroProps) {
  const heroRef = useRef<HTMLElement | null>(null);
  const heroBoundsRef = useRef<{ left: number; top: number; width: number; height: number } | null>(
    null
  );
  const tiltRigRef = useRef<TiltRig | null>(null);

  const plane0ScrollRef = useRef<HTMLDivElement | null>(null);
  const plane0TiltRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const heroEl = heroRef.current;
    if (!heroEl) return;

    const updateCachedBounds = () => {
      const rect = heroEl.getBoundingClientRect();
      heroBoundsRef.current = {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      };
    };

    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateCachedBounds) : null;
    resizeObserver?.observe(heroEl);

    const scope = createScope({
      root: heroRef,
      mediaQueries: {
        desktop: '(min-width: 1024px)',
        coarse: '(pointer: coarse)',
        reduced: '(prefers-reduced-motion: reduce)',
      },
    }).add((self) => {
      const isDesktop = Boolean(self?.matches.desktop);
      const isCoarse = Boolean(self?.matches.coarse);
      const isReduced = Boolean(self?.matches.reduced);
      const scale = isReduced ? 0 : isDesktop && !isCoarse ? 1 : 0.3;

      const plane0Travel = Math.round(28 * scale);
      const el = plane0ScrollRef.current;

      if (el && scale > 0 && plane0Travel !== 0) {
        waapi.animate(el, {
          transform: ['translate3d(0px, 0px, 0px)', `translate3d(0px, ${plane0Travel}px, 0px)`],
          ease: 'linear',
          autoplay: onScroll({
            target: heroEl,
            enter: { target: 'top', container: 'top' },
            leave: { target: 'bottom', container: 'top' },
            sync: SCROLL_SYNC_DAMP,
          }),
        });
      }

      const p0El = plane0TiltRef.current;
      if (!isReduced && isDesktop && !isCoarse && p0El) {
        tiltRigRef.current = {
          p0: createAnimatable(p0El, { x: 260, y: 260, ease: 'out(3)' }),
        };
      } else {
        tiltRigRef.current = null;
      }

      return () => {
        tiltRigRef.current = null;
      };
    });

    return () => {
      resizeObserver?.disconnect();
      scope.revert();
    };
  }, []);

  const handlePointerEnter = () => {
    const heroEl = heroRef.current;
    if (!heroEl || !tiltRigRef.current) return;
    const rect = heroEl.getBoundingClientRect();
    heroBoundsRef.current = {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLElement>) => {
    const rig = tiltRigRef.current;
    if (!rig || event.pointerType !== 'mouse') return;
    const bounds = heroBoundsRef.current;
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;

    const normX = ((event.clientX - bounds.left) / bounds.width - 0.5) * 2;
    const normY = ((event.clientY - bounds.top) / bounds.height - 0.5) * 2;
    const tilt = computePointerTilt(normX, normY, 7, true);

    rig.p0.x(tilt.x * -0.35);
    rig.p0.y(tilt.y * -0.35);
  };

  const handlePointerLeave = () => {
    const rig = tiltRigRef.current;
    if (!rig) return;
    rig.p0.x(0);
    rig.p0.y(0);
  };

  return (
    <section
      id="top"
      aria-labelledby="hero-heading"
      ref={heroRef}
      data-testid="parallax-hero"
      onPointerEnter={handlePointerEnter}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      className="relative overflow-x-clip border-b border-[#E5DFD5] bg-[#FAF8F5]"
    >
      <div className="relative mx-auto max-w-[1200px] px-4 pt-10 pb-16 sm:px-6 sm:pt-14 sm:pb-20 lg:px-8 lg:pt-16 lg:pb-24">
        <div className="mx-auto max-w-[780px] text-center space-y-5">
          <p className="mx-auto max-w-[54ch] text-xs font-medium leading-relaxed tracking-wide text-[#6B645F]">
            For the group chat that keeps saying "we should start a book club."
          </p>

          <h1
            id="hero-heading"
            className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.06]"
            style={{
              fontSize: 'clamp(2.35rem, 4.1vw, 3.65rem)',
              textWrap: 'balance',
            }}
          >
            You both stopped at the same sentence.
          </h1>

          <p className="mx-auto max-w-[56ch] text-[15px] sm:text-[16px] leading-[1.65] text-[#4E4843]">
            Read a book with your friends, each at your own pace. Reach the line that got you, and
            find out it got them too: their highlight, their note, right there in the margin.
          </p>

          <div className="pt-1">
            <LandingCtaButtons
              bookCount={bookCount}
              loadingSample={loadingSample}
              onOpenLibrary={onOpenLibrary}
              onTrySampleBook={onTrySampleBook}
              prefix="hero"
              align="center"
            />
          </div>

          {sampleError && (
            <p role="alert" className="text-sm text-[#9A3412]">
              {sampleError}
            </p>
          )}

          <p className="text-xs text-[#6B645F]">
            Free for you and two friends <span aria-hidden="true">·</span> No account to try
          </p>
        </div>

        {/* Live, scripted demo of the reader: a DOM replica that acts out one short story. */}
        <div
          data-testid="parallax-stage"
          className="relative mx-auto mt-9 sm:mt-11 max-w-[1040px] lg:px-6"
        >
          <div ref={plane0ScrollRef} data-parallax-plane="0" className="marge-parallax-plane">
            <div ref={plane0TiltRef} className="marge-gpu-isolated">
              <HeroSameSentenceDemo />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
