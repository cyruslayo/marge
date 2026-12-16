import { ArrowRight, BookOpen } from 'lucide-react';

interface GettingStartedFooterProps {
  loadingSample: boolean;
  onOpenLibrary: () => void;
  onTrySampleBook: () => void;
  onNavigateSection: (sectionId: string) => void;
}

export function GettingStartedFooter({
  loadingSample,
  onOpenLibrary,
  onTrySampleBook,
  onNavigateSection,
}: GettingStartedFooterProps) {
  return (
    <>
      <section
        id="closing-cta"
        aria-labelledby="closing-cta-heading"
        className="bg-[#FAF8F5] py-24 sm:py-32"
      >
        <div className="mx-auto max-w-[820px] px-4 text-center sm:px-6">
          <p className="text-xs font-medium tracking-wide text-[#6B645F]">
            No account <span aria-hidden="true">·</span> No download{' '}
            <span aria-hidden="true">·</span> Works offline
          </p>
          <h2
            id="closing-cta-heading"
            className="marge-font-source-serif mt-4 font-semibold tracking-tight text-[#1C1917] leading-[1.08]"
            style={{
              fontSize: 'clamp(2.1rem, 3.8vw, 3.35rem)',
              textWrap: 'balance',
            }}
          >
            Your next book club night starts with Chapter I.
          </h2>
          <p className="mx-auto mt-4 max-w-[44ch] text-base leading-relaxed text-[#5C554F]">
            Try the sample book in one tap, or bring your own and invite a friend.
          </p>

          <div className="mt-8 flex flex-wrap items-center justify-center gap-3.5">
            <button
              type="button"
              disabled={loadingSample}
              onClick={onTrySampleBook}
              className="inline-flex min-h-[48px] items-center gap-2 rounded-lg bg-[#1C1917] px-6 py-3 text-[15px] font-medium text-[#FAF8F5] transition-colors duration-150 hover:bg-[#332E2A] active:scale-[0.98] disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <BookOpen className="h-4 w-4" aria-hidden="true" />
              <span>{loadingSample ? 'Opening Chapter I...' : 'Read Chapter I free'}</span>
            </button>
            <button
              type="button"
              onClick={onOpenLibrary}
              className="inline-flex min-h-[48px] items-center gap-2 rounded-lg border border-[#D8CFC2] bg-[#FAF8F5] px-5 py-3 text-[15px] font-medium text-[#1C1917] transition-colors duration-150 hover:border-[#B45309]/50 hover:bg-[#F3EFEA] whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span>Start a reading circle</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>

      <footer className="border-t border-[#E5DFD5] bg-[#FAF8F5] py-8">
        <div className="mx-auto flex max-w-[1200px] flex-col items-start justify-between gap-4 px-4 text-xs text-[#6B645F] sm:flex-row sm:items-center sm:px-6 lg:px-8">
          <div className="flex items-center gap-3">
            <span className="marge-font-source-serif text-base font-semibold text-[#1C1917]">
              Marge
            </span>
            <span aria-hidden="true">·</span>
            <span>Quiet reading with spoiler-shielded shared margins</span>
          </div>

          <div className="flex flex-wrap items-center gap-5">
            <button
              type="button"
              onClick={() => onNavigateSection('inside-marge')}
              className="transition-colors hover:text-[#1C1917] cursor-pointer"
            >
              Features
            </button>
            <button
              type="button"
              onClick={() => onNavigateSection('spoiler-shield')}
              className="transition-colors hover:text-[#1C1917] cursor-pointer"
            >
              Spoiler Shield
            </button>
            <button
              type="button"
              onClick={() => onNavigateSection('faq')}
              className="transition-colors hover:text-[#1C1917] cursor-pointer"
            >
              FAQ
            </button>
            <button
              type="button"
              onClick={onOpenLibrary}
              className="font-medium text-[#1C1917] transition-colors hover:text-[#B45309] cursor-pointer"
            >
              Start a reading circle
            </button>
          </div>
        </div>
      </footer>
    </>
  );
}
