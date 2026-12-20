import { useEffect, useRef } from 'react';
import { createAnimatable, createScope, onScroll, waapi, type AnimatableObject } from 'animejs';
import heroDesktopImg from '../assets/screens-v2/marge-hero-desktop.png';
import heroMobileImg from '../assets/screens-v2/marge-hero-mobile.png';
import { computePointerTilt, SCROLL_SYNC_DAMP } from './landingParallax';
import { LandingCtaButtons, type LandingActionProps } from './landingCtas';
import { ResponsiveAppScreen } from './ResponsiveAppScreen';

interface ParallaxHeroProps extends LandingActionProps {
  sampleError: string | null;
}

interface TiltRig {
  p0: AnimatableObject;
  p2a: AnimatableObject;
}

function SampleMarginNote() {
  return (
    <>
      <div className="flex items-center justify-between gap-2 text-xs text-[#6B645F]">
        <span className="font-medium text-[#1C1917]">Tomi</span>
        <span className="marge-tabular text-[#B45309]">Unlocked · Ch. 1</span>
      </div>
      <p className="mt-2 text-[13px] leading-[1.55] text-[#3B3530]">
        That opening line about the sea-stacks—unreal. I had to reread it twice.
      </p>
    </>
  );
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
  const plane2AScrollRef = useRef<HTMLDivElement | null>(null);

  const plane0TiltRef = useRef<HTMLDivElement | null>(null);
  const plane2ATiltRef = useRef<HTMLElement | null>(null);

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

      const planes: Array<{ el: HTMLElement | null; travelY: number }> = [
        { el: plane0ScrollRef.current, travelY: Math.round(28 * scale) },
        { el: plane2AScrollRef.current, travelY: Math.round(-48 * scale) },
      ];

      if (scale > 0) {
        planes.forEach(({ el, travelY }) => {
          if (!el || travelY === 0) return;
          waapi.animate(el, {
            transform: ['translate3d(0px, 0px, 0px)', `translate3d(0px, ${travelY}px, 0px)`],
            ease: 'linear',
            autoplay: onScroll({
              target: heroEl,
              enter: { target: 'top', container: 'top' },
              leave: { target: 'bottom', container: 'top' },
              sync: SCROLL_SYNC_DAMP,
            }),
          });
        });
      }

      if (!isReduced && isDesktop && !isCoarse) {
        const p0El = plane0TiltRef.current;
        const p2aEl = plane2ATiltRef.current;
        if (p0El && p2aEl) {
          tiltRigRef.current = {
            p0: createAnimatable(p0El, { x: 260, y: 260, ease: 'out(3)' }),
            p2a: createAnimatable(p2aEl, { x: 260, y: 260, ease: 'out(3)' }),
          };
        }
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
    rig.p2a.x(tilt.x * 0.8);
    rig.p2a.y(tilt.y * 0.8);
  };

  const handlePointerLeave = () => {
    const rig = tiltRigRef.current;
    if (!rig) return;
    rig.p0.x(0);
    rig.p0.y(0);
    rig.p2a.x(0);
    rig.p2a.y(0);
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

        {/* Responsive real Marge Reader showcase (desktop / tablet / mobile native captures) */}
        <div
          data-testid="parallax-stage"
          className="relative mx-auto mt-9 sm:mt-11 max-w-[1040px] lg:px-6"
        >
          <div ref={plane0ScrollRef} data-parallax-plane="0" className="marge-parallax-plane">
            <div ref={plane0TiltRef} className="marge-gpu-isolated">
              <ResponsiveAppScreen
                testId="hero-responsive-screen"
                desktopSrc="/previews/v2/marge-hero-desktop.mp4"
                mobileSrc="/previews/v2/marge-hero-mobile.mp4"
                desktopReducedSrc={heroDesktopImg}
                mobileReducedSrc={heroMobileImg}
                alt="Sample Marge Reader demo: a friend's margin note opens beside the page, the reader highlights a line, leaves a note, and plays a voice reaction"
                windowTitle="Marge Reader · The Glass Archipelago"
                priority
                fallbackTitle="The Glass Archipelago — Marge Reader"
                fallbackDetail="Pages with your friends' notes in the margin."
              />
            </div>
          </div>

          {/* Quiet floating sample note on desktop; in-flow note below the demo on phones. */}
          <div
            ref={plane2AScrollRef}
            data-parallax-plane="2a"
            className="marge-parallax-plane hidden lg:block lg:absolute z-20 -left-4 top-20 w-[236px]"
          >
            <aside
              ref={plane2ATiltRef}
              aria-label="Sample margin annotation"
              className="marge-gpu-isolated rounded-xl border border-[#DFD7CA] bg-[#F7F3EC] p-4 shadow-[0_18px_36px_-22px_rgba(28,25,23,0.3)]"
            >
              <SampleMarginNote />
            </aside>
          </div>

          <p className="mt-4 text-center text-xs text-[#6B645F]">
            Sample circle <span aria-hidden="true">·</span> The Glass Archipelago.
          </p>

          <aside
            aria-label="Sample margin annotation"
            className="mx-auto mt-4 w-full max-w-[348px] rounded-xl border border-[#DFD7CA] bg-[#F7F3EC] p-4 shadow-[0_18px_36px_-22px_rgba(28,25,23,0.3)] lg:hidden"
          >
            <SampleMarginNote />
          </aside>
        </div>
      </div>
    </section>
  );
}
