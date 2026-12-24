import { useEffect, useRef, useState, type RefObject } from 'react';
import { BookOpen, Lock, Users, type LucideIcon } from 'lucide-react';
import { FEATURES } from '../config/features';
import { LandingCtaButtons, type LandingActionProps } from './landingCtas';

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
/** The underline draws once the display line is this much on screen. */
const DRAW_VISIBLE_RATIO = 0.4;

/** Decorative restatements of the privacy paragraph. Every word comes from that paragraph. */
const WHERE_THINGS_LIVE: ReadonlyArray<{ Icon: LucideIcon; label: string; line: string }> = [
  {
    Icon: BookOpen,
    label: 'Your books',
    line: FEATURES.librarySync
      ? 'stay on your device unless you turn on library sync'
      : 'stay on your device',
  },
  { Icon: Users, label: 'Your notes', line: "reach your circle through Marge's server" },
  { Icon: Lock, label: 'Encrypted end to end?', line: 'Tick the box when you start the circle.' },
];

function motionIsSkipped(): boolean {
  if (typeof window === 'undefined') return true;
  if (typeof IntersectionObserver === 'undefined') return true;
  if (typeof window.matchMedia !== 'function') return true;
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

/**
 * True once the display line has been at least 40% on screen. Starts true when motion is
 * skipped (reduced motion, or no IntersectionObserver / matchMedia), so the stroke is drawn
 * from the start. The stroke draws once and never reverses.
 */
function useUnderlineDrawn(targetRef: RefObject<HTMLElement | null>): boolean {
  const [drawn, setDrawn] = useState(motionIsSkipped);

  useEffect(() => {
    if (drawn) return;
    const node = targetRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        const seen = entries.some(
          (entry) => entry.isIntersecting && entry.intersectionRatio >= DRAW_VISIBLE_RATIO
        );
        if (seen) {
          setDrawn(true);
          io.disconnect();
        }
      },
      { threshold: [0, DRAW_VISIBLE_RATIO] }
    );
    io.observe(node);
    return () => io.disconnect();
  }, [drawn, targetRef]);

  return drawn;
}

/**
 * Section 5: privacy and closing, followed by the footer.
 * Top: a paper-wash privacy block with three decorative cards.
 * Bottom: the dark closing panel, the page's finale.
 * "Meet me in the margin." is a display line, not a heading; the page has one h1.
 */
export function PrivacyClosingSection(props: LandingActionProps) {
  const lineRef = useRef<HTMLDivElement>(null);
  const underlineDrawn = useUnderlineDrawn(lineRef);

  return (
    <>
      <section
        id="privacy"
        aria-labelledby="privacy-heading"
        data-testid="privacy-closing"
        className="scroll-mt-20"
      >
        <div className="marge-landing-finale-paper">
          <div className="mx-auto max-w-[1200px] px-4 py-20 sm:px-6 sm:py-28 lg:px-8 lg:py-32">
            <div className="mx-auto max-w-[720px] text-center space-y-4">
              <p className="text-xs font-medium tracking-wide text-[#6B645F]">Private by default</p>
              <h2
                id="privacy-heading"
                className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.1]"
                style={{ fontSize: 'clamp(1.95rem, 3.4vw, 3rem)', textWrap: 'balance' }}
              >
                No feed. No followers. No strangers.
              </h2>
              <p className="mx-auto max-w-[58ch] text-[15px] sm:text-base leading-[1.68] text-[#4E4843]">
                {FEATURES.librarySync
                  ? 'Your books stay on your device unless you turn on library sync. Then Marge keeps an encrypted copy with your account. We hold the key so that signing in is all you need, which means we could technically open it.'
                  : 'Your books stay on your device.'}{' '}
                Your notes reach your circle through Marge's server, and stay in the circle unless
                someone shares one as a card. Want them encrypted end to end? Tick the box when you
                start the circle.
              </p>
            </div>

            <div
              aria-hidden="true"
              data-testid="where-things-live"
              className="marge-landing-finale-cards mx-auto mt-12 max-w-[760px] sm:mt-14"
            >
              {WHERE_THINGS_LIVE.map(({ Icon, label, line }) => (
                <div key={label} className="marge-landing-finale-card">
                  <Icon className="h-5 w-5 text-[#B45309]" strokeWidth={1.75} aria-hidden="true" />
                  <p className="mt-3 text-sm font-semibold text-[#1C1917]">{label}</p>
                  <p className="mt-1 text-sm leading-[1.5] text-[#4E4843]">{line}</p>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="marge-landing-finale-dusk">
          <div className="mx-auto max-w-[760px] px-4 py-24 text-center sm:px-6 sm:py-32">
            <h2
              className="marge-font-source-serif font-semibold tracking-tight text-[#FAF8F5] leading-[1.1]"
              style={{ fontSize: 'clamp(1.95rem, 3.4vw, 3rem)', textWrap: 'balance' }}
            >
              Pick the book. Text one friend.
            </h2>
            <p className="mx-auto mt-4 max-w-[48ch] text-[15px] sm:text-base leading-[1.68] text-[#D9D2CB]">
              Tell them where you're up to. Leave something on the line that got you. Then send the
              link, and say it plainly:
            </p>

            <div ref={lineRef} className="marge-landing-finale-line mt-7">
              <span aria-hidden="true" className="marge-landing-finale-glow" />
              <p className="marge-landing-display">
                Meet me in the{' '}
                <span className="marge-landing-finale-word">
                  margin
                  <svg
                    aria-hidden="true"
                    className="marge-landing-finale-underline"
                    data-drawn={underlineDrawn ? 'true' : 'false'}
                    viewBox="0 0 200 16"
                    preserveAspectRatio="none"
                    focusable="false"
                  >
                    <path
                      className="marge-landing-finale-stroke"
                      d="M3 11 C 40 4, 92 3, 130 7 S 186 11, 197 6"
                      pathLength={1}
                      vectorEffect="non-scaling-stroke"
                      strokeDashoffset={underlineDrawn ? 0 : 1}
                    />
                  </svg>
                </span>
                .
              </p>
            </div>

            <div className="mt-9">
              <LandingCtaButtons {...props} prefix="closing" align="center" tone="dark" />
            </div>
          </div>
        </div>
      </section>

      <footer className="border-t border-[#E5DFD5] bg-[#FAF8F5] py-8">
        <div className="mx-auto flex max-w-[1200px] flex-col items-start justify-between gap-4 px-4 text-xs text-[#6B645F] sm:flex-row sm:items-center sm:px-6 lg:px-8">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="marge-font-source-serif text-base font-semibold text-[#1C1917]">
              Marge
            </span>
            <span aria-hidden="true">·</span>
            <span className="italic">Read together on Marge.</span>
          </div>

          <nav aria-label="Footer" className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <a href="#margin" className="min-h-[44px] inline-flex items-center transition-colors hover:text-[#1C1917]">
              A friend's note
            </a>
            <a href="#cards" className="min-h-[44px] inline-flex items-center transition-colors hover:text-[#1C1917]">
              Share cards
            </a>
            <a href="#start" className="min-h-[44px] inline-flex items-center transition-colors hover:text-[#1C1917]">
              How it starts
            </a>
            <a href="/privacy.html" className="min-h-[44px] inline-flex items-center transition-colors hover:text-[#1C1917]">
              Privacy policy
            </a>
            <a href="/terms.html" className="min-h-[44px] inline-flex items-center transition-colors hover:text-[#1C1917]">
              Terms
            </a>
          </nav>
        </div>
      </footer>
    </>
  );
}
