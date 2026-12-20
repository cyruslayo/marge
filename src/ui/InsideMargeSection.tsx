import { ArrowRight, BookOpen } from 'lucide-react';
import readerDesktopImg from '../assets/screens-v2/marge-reader-desktop.png';
import readerMobileImg from '../assets/screens-v2/marge-reader-mobile.png';
import shelfDesktopImg from '../assets/screens-v2/marge-shelf-desktop.png';
import shelfMobileImg from '../assets/screens-v2/marge-shelf-mobile.png';
import circleDesktopImg from '../assets/screens-v2/marge-circles-desktop.png';
import circleMobileImg from '../assets/screens-v2/marge-circles-mobile.png';
import notebookDesktopImg from '../assets/screens-v2/marge-notebook-desktop.png';
import notebookMobileImg from '../assets/screens-v2/marge-notebook-mobile.png';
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
    label: 'Reader & Shared Margins',
    headline: 'Distraction-free pages with shared margins built right in.',
    detail:
      'Swipe across any sentence to highlight, leave a margin comment, or record a voice reaction. Chapters, Display settings, and Circle stay tucked quietly at the bottom until you tap.',
    windowTitle: 'The Glass Archipelago · Chapter I',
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
    label: 'Private Bookshelf',
    headline: 'Your entire library stays privately on your device.',
    detail:
      'Import EPUB, PDF, DOCX, or Markdown files, or bring in Kindle and Readwise highlights. Marge stores your books locally for offline reading, tracks progress automatically, and shows who is reading alongside you in each circle.',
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
    label: 'Private Reading Circles',
    headline: 'One invite link. Everyone brings their own copy.',
    detail:
      'Start a reading circle in seconds and share one invite link. Friends bring their own copy of the book. Only a cryptographic text fingerprint syncs to the relay—so margin notes align to the exact sentence across different editions.',
    windowTitle: 'Reading Circle & Share',
    desktopSrc: '/previews/v2/marge-circles-desktop.mp4',
    mobileSrc: '/previews/v2/marge-circles-mobile.mp4',
    desktopReducedSrc: circleDesktopImg,
    mobileReducedSrc: circleMobileImg,
    alt: 'Looping demo of Marge reading circle setup creating a reader profile and generating a live invite link',
    ctaKind: 'sample',
  },
  {
    id: 'screen-notebook',
    index: '04.',
    label: 'Keepsake Notebook',
    headline: 'Every quote, reply, and voice memo kept in one archive.',
    detail:
      'Search across every book, filter by friend or note type, keep circle notes from later pages hidden until you catch up, jump back to any passage, or export your notebook to Markdown.',
    windowTitle: 'All Notes · Spoiler-safe Archive',
    desktopSrc: '/previews/v2/marge-notebook-desktop.mp4',
    mobileSrc: '/previews/v2/marge-notebook-mobile.mp4',
    desktopReducedSrc: notebookDesktopImg,
    mobileReducedSrc: notebookMobileImg,
    alt: 'Looping demo of Marge Keepsake Notebook showing notes from later pages only once you reach them, filtering by note type and friend, searching quotes, and jumping straight back to the passage',
    ctaKind: 'library',
  },
] as const;

export function InsideMargeSection({
  loadingSample,
  onOpenLibrary,
  onTrySampleBook,
}: InsideMargeSectionProps) {
  return (
    <section
      id="inside-marge"
      aria-labelledby="inside-marge-heading"
      data-testid="inside-marge"
      className="border-b border-[#E5DFD5] bg-[#F5F1EB] py-20 sm:py-28 lg:py-32"
    >
      <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
        <div className="max-w-2xl space-y-4">
          <p className="text-xs font-medium tracking-wide text-[#6B645F]">Inside Marge</p>
          <h2
            id="inside-marge-heading"
            className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.08]"
            style={{
              fontSize: 'clamp(2rem, 3.4vw, 3rem)',
              textWrap: 'balance',
            }}
          >
            Four quiet spaces built around the page itself.
          </h2>
          <p className="max-w-[54ch] text-[15px] sm:text-base leading-[1.68] text-[#5C554F]">
            From your offline bookshelf to reading circles beside each chapter, every screen adapts
            cleanly to desktop, tablet, and phone.
          </p>
        </div>

        <div className="mt-16 sm:mt-20 divide-y divide-[#DFD7CA]">
          {APP_SUBSECTIONS.map((sub, idx) => (
            <article
              key={sub.id}
              id={sub.id}
              data-testid={`subsection-${sub.id}`}
              className={`scroll-mt-20 space-y-10 sm:space-y-12 ${
                idx === 0 ? 'pt-0 pb-20 sm:pb-28' : 'py-20 sm:py-28'
              } ${idx === APP_SUBSECTIONS.length - 1 ? 'pb-0 sm:pb-0' : ''}`}
            >
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-end lg:gap-10">
                <div className="lg:col-span-5 space-y-3">
                  <p className="text-xs font-medium tracking-wide text-[#B45309]">
                    <span className="marge-tabular mr-1.5">{sub.index}</span>
                    {sub.label}
                  </p>
                  <h3
                    className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.12]"
                    style={{
                      fontSize: 'clamp(1.6rem, 2.5vw, 2.25rem)',
                      textWrap: 'balance',
                    }}
                  >
                    {sub.headline}
                  </h3>
                </div>

                <div className="lg:col-span-7 flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between lg:pl-6">
                  <p className="max-w-[52ch] text-[15px] leading-[1.68] text-[#5C554F]">
                    {sub.detail}
                  </p>
                  {sub.ctaKind === 'sample' ? (
                    <button
                      type="button"
                      disabled={loadingSample}
                      onClick={onTrySampleBook}
                      className="inline-flex min-h-[40px] items-center gap-1.5 text-sm font-medium text-[#1C1917] transition-colors hover:text-[#B45309] disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <BookOpen className="h-4 w-4 text-[#B45309]" aria-hidden="true" />
                      <span>{loadingSample ? 'Opening...' : 'Try Chapter I'}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={onOpenLibrary}
                      className="inline-flex min-h-[40px] items-center gap-1.5 text-sm font-medium text-[#1C1917] transition-colors hover:text-[#B45309] whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <span>Open Shelf</span>
                      <ArrowRight className="h-4 w-4" aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>

              <ResponsiveAppScreen
                testId={`screen-${sub.id}`}
                desktopSrc={sub.desktopSrc}
                mobileSrc={sub.mobileSrc}
                desktopReducedSrc={sub.desktopReducedSrc}
                mobileReducedSrc={sub.mobileReducedSrc}
                alt={sub.alt}
                windowTitle={sub.windowTitle}
                fallbackTitle={sub.label}
                fallbackDetail={sub.detail}
              />
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
