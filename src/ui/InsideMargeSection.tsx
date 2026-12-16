import { useEffect, useRef, useState } from 'react';
import { ArrowRight, BookOpen } from 'lucide-react';
import readerDesktopImg from '../assets/screens-v2/marge-reader-desktop.png';
import readerMobileImg from '../assets/screens-v2/marge-reader-mobile.png';
import shelfDesktopImg from '../assets/screens-v2/marge-shelf-desktop.png';
import shelfMobileImg from '../assets/screens-v2/marge-shelf-mobile.png';
import circleDesktopImg from '../assets/screens-v2/marge-circles-desktop.png';
import circleMobileImg from '../assets/screens-v2/marge-circles-mobile.png';
import notebookDesktopImg from '../assets/screens-v2/marge-notebook-desktop.png';
import notebookMobileImg from '../assets/screens-v2/marge-notebook-mobile.png';
import discoverDesktopImg from '../assets/screens-v2/marge-discover-desktop.png';
import discoverMobileImg from '../assets/screens-v2/marge-discover-mobile.png';
import liveStageDesktopImg from '../assets/screens-v2/marge-live-stage-desktop.png';
import liveStageMobileImg from '../assets/screens-v2/marge-live-stage-mobile.png';
import { ResponsiveAppScreen } from './ResponsiveAppScreen';

interface InsideMargeSectionProps {
  loadingSample: boolean;
  onOpenLibrary: () => void;
  onTrySampleBook: () => void;
}

interface AppScreenSubsection {
  id: string;
  index: string;
  label: string;
  headline: string;
  detail: string;
  windowTitle: string;
  desktopSrc: string;
  mobileSrc: string;
  desktopReducedSrc: string;
  mobileReducedSrc: string;
  alt: string;
  ctaKind: 'sample' | 'library';
}

const APP_SUBSECTIONS: readonly AppScreenSubsection[] = [
  {
    id: 'screen-reader',
    index: '01.',
    label: 'Reader',
    headline: 'Pages without clutter, margins full of friends.',
    detail:
      'Swipe across a sentence to highlight it, leave a margin note, or record a voice reaction. Everything else tucks away until you tap.',
    windowTitle: 'The Glass Archipelago · Chapter I · Shield On',
    desktopSrc: '/previews/v2/marge-reader-desktop.mp4',
    mobileSrc: '/previews/v2/marge-reader-mobile.mp4',
    desktopReducedSrc: readerDesktopImg,
    mobileReducedSrc: readerMobileImg,
    alt: 'Looping demo of Marge Reader open to Chapter I of The Glass Archipelago showing one-swipe highlighting, margin comments, thread drawer, and Paper to Sepia theme switching',
    ctaKind: 'sample',
  },
  {
    id: 'screen-shelf',
    index: '02.',
    label: 'Bookshelf',
    headline: 'Your whole library, kept private.',
    detail:
      'Drop in any DRM-free EPUB. Books are stored on your device for offline reading, progress is tracked for you, and each circle shows who is reading alongside you.',
    windowTitle: 'Marge · Local Bookshelf · Offline Ready',
    desktopSrc: '/previews/v2/marge-shelf-desktop.mp4',
    mobileSrc: '/previews/v2/marge-shelf-mobile.mp4',
    desktopReducedSrc: shelfDesktopImg,
    mobileReducedSrc: shelfMobileImg,
    alt: 'Looping demo of Marge Private Bookshelf filtering by reading circles, toggling list and grid layouts, sorting, searching by title, and opening Chapter I',
    ctaKind: 'library',
  },
  {
    id: 'screen-circles',
    index: '03.',
    label: 'Reading circles',
    headline: 'One invite link. Everyone brings their own copy.',
    detail:
      'Start a book club or a beta-reader circle in seconds. Only a private fingerprint of each sentence is shared—never the book—so notes land on the exact line in every edition.',
    windowTitle: 'Reading Circle & Share · BYO-EPUB',
    desktopSrc: '/previews/v2/marge-circles-desktop.mp4',
    mobileSrc: '/previews/v2/marge-circles-mobile.mp4',
    desktopReducedSrc: circleDesktopImg,
    mobileReducedSrc: circleMobileImg,
    alt: 'Looping demo of Marge Reading Circle setup creating a reader profile, switching between Author Beta Circle and BYO-EPUB Club, and generating a live invite link',
    ctaKind: 'sample',
  },
  {
    id: 'screen-notebook',
    index: '04.',
    label: 'Notebook',
    headline: 'Every quote, reply, and voice memo—saved.',
    detail:
      'Search across every book, filter by friend or type, jump back to the passage, or export it all to Markdown. Notes from ahead of your page stay hidden.',
    windowTitle: 'All Notes · Spoiler-Shielded Archive',
    desktopSrc: '/previews/v2/marge-notebook-desktop.mp4',
    mobileSrc: '/previews/v2/marge-notebook-mobile.mp4',
    desktopReducedSrc: notebookDesktopImg,
    mobileReducedSrc: notebookMobileImg,
    alt: 'Looping demo of Marge Keepsake Notebook revealing spoiler-shielded notes ahead of your page, filtering by note type and friend, searching quotes, and jumping straight back to the passage',
    ctaKind: 'library',
  },
  {
    id: 'screen-discover',
    index: '05.',
    label: 'Discover',
    headline: 'Find a club, or read along with the author.',
    detail:
      'Browse open circles by interest, or add a commentary track to your copy and follow the notes beside each chapter.',
    windowTitle: 'Discover · Open Circles · Commentary Tracks',
    desktopSrc: '/previews/v2/marge-discover-desktop.mp4',
    mobileSrc: '/previews/v2/marge-discover-mobile.mp4',
    desktopReducedSrc: discoverDesktopImg,
    mobileReducedSrc: discoverMobileImg,
    alt: 'Looping demo of Marge Discover browsing open reading circles by category, switching to Commentary Tracks, and stepping through Director’s Commentary inside the reader',
    ctaKind: 'library',
  },
  {
    id: 'screen-live-stage',
    index: '06.',
    label: 'Live night',
    headline: 'Book club night, right inside the chapter.',
    detail:
      'Start live voice with your circle, raise a hand to jump in, and sync everyone to the same page.',
    windowTitle: 'Chapter Lounge · Live Stage · Synced Page',
    desktopSrc: '/previews/v2/marge-live-stage-desktop.mp4',
    mobileSrc: '/previews/v2/marge-live-stage-mobile.mp4',
    desktopReducedSrc: liveStageDesktopImg,
    mobileReducedSrc: liveStageMobileImg,
    alt: 'Looping demo of Marge Live Stage starting live voice in a chapter, toggling Raise Hand, and triggering Sync Page so everyone lands on the same line',
    ctaKind: 'library',
  },
] as const;

/** How long each demo stays up before the explorer moves to the next feature. */
const AUTO_ADVANCE_MS = 9000;

export function InsideMargeSection({
  loadingSample,
  onOpenLibrary,
  onTrySampleBook,
}: InsideMargeSectionProps) {
  const [activeId, setActiveId] = useState<string>(APP_SUBSECTIONS[0].id);
  const active = APP_SUBSECTIONS.find((sub) => sub.id === activeId) ?? APP_SUBSECTIONS[0];

  // Auto-advance runs until the visitor picks a tab themselves; it also holds still while
  // the pointer or focus is inside, while the section is off screen, and for reduced motion.
  const [autoPlay, setAutoPlay] = useState(true);
  const [engaged, setEngaged] = useState(false);
  const [inView, setInView] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const sectionRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const mql = globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!mql) return;
    const onChange = () => setReducedMotion(mql.matches);
    onChange();
    mql.addEventListener?.('change', onChange);
    return () => mql.removeEventListener?.('change', onChange);
  }, []);

  useEffect(() => {
    const el = sectionRef.current;
    if (!el || typeof IntersectionObserver !== 'function') return;
    const observer = new IntersectionObserver(
      (entries) => entries.forEach((entry) => setInView(entry.isIntersecting)),
      { threshold: 0.35 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const running = autoPlay && !reducedMotion;
  const progressPaused = engaged || !inView;

  const advance = () => {
    const index = APP_SUBSECTIONS.findIndex((sub) => sub.id === activeId);
    setActiveId(APP_SUBSECTIONS[(index + 1) % APP_SUBSECTIONS.length].id);
  };

  return (
    <section
      ref={sectionRef}
      id="inside-marge"
      aria-labelledby="inside-marge-heading"
      data-testid="inside-marge"
      className="scroll-mt-14 border-b border-[#E5DFD5] bg-[#F5F1EB] py-20 sm:py-24 lg:py-28"
    >
      <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
        <div className="max-w-2xl space-y-4">
          <p className="text-xs font-medium tracking-wide text-[#6B645F]">Everything inside</p>
          <h2
            id="inside-marge-heading"
            className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.08]"
            style={{ fontSize: 'clamp(2rem, 3.4vw, 3rem)', textWrap: 'balance' }}
          >
            Everything your book club needs, in one quiet place.
          </h2>
          <p className="max-w-[54ch] text-[15px] sm:text-base leading-[1.68] text-[#5C554F]">
            Pick a feature to watch it work. Every screen adapts to desktop, tablet, and phone.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Marge features"
          onMouseEnter={() => setEngaged(true)}
          onMouseLeave={() => setEngaged(false)}
          onFocus={() => setEngaged(true)}
          onBlur={() => setEngaged(false)}
          className="-mx-4 mt-10 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:px-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {APP_SUBSECTIONS.map((sub) => {
            const selected = sub.id === active.id;
            return (
              <button
                key={sub.id}
                type="button"
                role="tab"
                id={`tab-${sub.id}`}
                aria-selected={selected}
                aria-controls="inside-marge-panel"
                onClick={() => {
                  setAutoPlay(false);
                  setActiveId(sub.id);
                }}
                className={`relative min-h-[44px] shrink-0 overflow-hidden rounded-full border px-4 py-2 text-sm font-medium whitespace-nowrap transition-colors duration-150 cursor-pointer ${
                  selected
                    ? 'border-[#1C1917] bg-[#1C1917] text-[#FAF8F5]'
                    : 'border-[#D8CFC2] bg-[#FAF8F5] text-[#3B3530] hover:border-[#B45309]/50'
                }`}
              >
                {sub.label}
                {selected && running && (
                  <span
                    key={sub.id}
                    aria-hidden="true"
                    data-testid="tab-progress"
                    onAnimationEnd={advance}
                    className="absolute inset-x-0 bottom-0 h-[3px] origin-left bg-[#D97706]"
                    style={{
                      animation: `marge-tab-progress ${AUTO_ADVANCE_MS}ms linear forwards`,
                      animationPlayState: progressPaused ? 'paused' : 'running',
                    }}
                  />
                )}
              </button>
            );
          })}
        </div>

        <div
          id="inside-marge-panel"
          role="tabpanel"
          aria-labelledby={`tab-${active.id}`}
          data-testid={`subsection-${active.id}`}
          onMouseEnter={() => setEngaged(true)}
          onMouseLeave={() => setEngaged(false)}
          className="mt-10 space-y-8"
        >
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12 lg:items-end lg:gap-10">
            <h3
              className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.12] lg:col-span-5"
              style={{ fontSize: 'clamp(1.6rem, 2.5vw, 2.25rem)', textWrap: 'balance' }}
            >
              {active.headline}
            </h3>
            <div className="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between lg:col-span-7 lg:pl-6">
              <p className="max-w-[52ch] text-[15px] leading-[1.68] text-[#5C554F]">
                {active.detail}
              </p>
              {active.ctaKind === 'sample' ? (
                <button
                  type="button"
                  disabled={loadingSample}
                  onClick={onTrySampleBook}
                  className="inline-flex min-h-[44px] items-center gap-1.5 text-sm font-medium text-[#1C1917] transition-colors hover:text-[#B45309] disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <BookOpen className="h-4 w-4 text-[#B45309]" aria-hidden="true" />
                  <span>{loadingSample ? 'Opening...' : 'Try it in Chapter I'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onOpenLibrary}
                  className="inline-flex min-h-[44px] items-center gap-1.5 text-sm font-medium text-[#1C1917] transition-colors hover:text-[#B45309] whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <span>Open your shelf</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          <ResponsiveAppScreen
            key={active.id}
            testId={`screen-${active.id}`}
            desktopSrc={active.desktopSrc}
            mobileSrc={active.mobileSrc}
            desktopReducedSrc={active.desktopReducedSrc}
            mobileReducedSrc={active.mobileReducedSrc}
            alt={active.alt}
            windowTitle={active.windowTitle}
            fallbackTitle={active.label}
            fallbackDetail={active.detail}
            priority
          />
        </div>
      </div>
    </section>
  );
}
