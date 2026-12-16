import { useEffect, useRef } from 'react';
import { createAnimatable, createScope, onScroll, waapi, type AnimatableObject } from 'animejs';
import { ArrowRight, BookOpen, ChevronDown, Shield } from 'lucide-react';
import heroDesktopImg from '../assets/screens-v2/marge-hero-desktop.png';
import heroMobileImg from '../assets/screens-v2/marge-hero-mobile.png';
import { computePointerTilt, SCROLL_SYNC_DAMP } from './landingParallax';
import { ResponsiveAppScreen } from './ResponsiveAppScreen';

interface ParallaxHeroProps {
  bookCount: number;
  loadingSample: boolean;
  sampleError: string | null;
  onOpenLibrary: () => void;
  onTrySampleBook: () => void;
  onScrollToStory: () => void;
}

interface TiltRig {
  p0: AnimatableObject;
  p2a: AnimatableObject;
}

export function ParallaxHero({
  bookCount,
  loadingSample,
  sampleError,
  onOpenLibrary,
  onTrySampleBook,
  onScrollToStory,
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
      ref={heroRef}
      data-testid="parallax-hero"
      onPointerEnter={handlePointerEnter}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      className="relative overflow-x-clip border-b border-[#E5DFD5] bg-[#FAF8F5]"
    >
      <div className="relative mx-auto max-w-[1200px] px-4 pt-10 pb-16 sm:px-6 sm:pt-14 sm:pb-20 lg:px-8 lg:pt-16 lg:pb-24">
        <div className="mx-auto max-w-[740px] text-center space-y-5">
          <p className="text-xs font-medium tracking-wide text-[#6B645F]">
            Local-First EPUB Reader <span aria-hidden="true">·</span> Shared Margins{' '}
            <span aria-hidden="true">·</span> Spoiler Shield
          </p>

          <h1
            className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.06]"
            style={{
              fontSize: 'clamp(2.35rem, 4.1vw, 3.65rem)',
              textWrap: 'balance',
            }}
          >
            Read the same book with friends—without a single spoiler.
          </h1>

          <p className="mx-auto max-w-[54ch] text-[15px] sm:text-[16px] leading-[1.65] text-[#4E4843]">
            Marge keeps your EPUBs privately on your device while letting friends leave highlights,
            margin threads, and voice reactions that stay hidden until you reach that page.
          </p>

          <div className="flex flex-wrap items-center justify-center gap-3.5 pt-1">
            <button
              type="button"
              onClick={onOpenLibrary}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-[#1C1917] px-5 py-2.5 text-sm font-medium text-[#FAF8F5] transition-colors duration-150 hover:bg-[#332E2A] active:scale-[0.98] whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span>{bookCount > 0 ? 'Open Your Library' : 'Open Your Shelf'}</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              disabled={loadingSample}
              onClick={onTrySampleBook}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-[#D8CFC2] bg-[#FAF8F5] px-4 py-2.5 text-sm font-medium text-[#1C1917] transition-colors duration-150 hover:border-[#B45309]/50 hover:bg-[#F3EFEA] disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <BookOpen className="h-4 w-4 text-[#B45309]" aria-hidden="true" />
              <span>{loadingSample ? 'Opening Chapter I...' : 'Try Chapter I Live'}</span>
            </button>
          </div>

          {sampleError && (
            <p role="alert" className="text-sm text-[#9A3412]">
              {sampleError}
            </p>
          )}

          <p className="text-xs text-[#6B645F]">
            Private on your device <span aria-hidden="true">·</span> Works offline{' '}
            <span aria-hidden="true">·</span>{' '}
            {bookCount > 0
              ? `${bookCount} ${bookCount === 1 ? 'book' : 'books'} on your shelf`
              : 'No account needed'}
          </p>
        </div>

        {/* Responsive Real Marge Reader Showcase (Desktop / Tablet / Mobile native captures) */}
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
                alt="Looping demo of Marge Reader: a friend's margin thread opens beside the page, the reader reacts, highlights a line, leaves a margin note, and opens a second friend's note"
                windowTitle="Marge Reader · The Glass Archipelago"
                priority
                metaRight={
                  <span className="inline-flex items-center gap-1.5 text-[#B45309]">
                    <Shield className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Spoiler Shield On</span>
                  </span>
                }
                fallbackTitle="The Glass Archipelago — Marge Reader"
                fallbackDetail="Distraction-free pages with spoiler-shielded shared margins."
              />
            </div>
          </div>

          {/* Left-top quiet floating margin card (desktop only so it never obscures the book text) */}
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
              <div className="flex items-center justify-between text-xs text-[#6B645F]">
                <span className="font-medium text-[#1C1917]">Tomi</span>
                <span className="marge-tabular text-[#B45309]">Unlocked · Ch. 1</span>
              </div>
              <p className="mt-2 text-[13px] leading-[1.55] text-[#3B3530]">
                That opening line about the sea-stacks—unreal. I had to reread it twice.
              </p>
            </aside>
          </div>
        </div>

        <div className="mt-10 flex justify-center lg:mt-12">
          <button
            type="button"
            onClick={onScrollToStory}
            className="inline-flex min-h-[40px] items-center gap-2 text-xs font-medium tracking-wide text-[#6B645F] transition-colors hover:text-[#1C1917] cursor-pointer"
          >
            <span>Explore inside Marge</span>
            <ChevronDown className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </section>
  );
}
