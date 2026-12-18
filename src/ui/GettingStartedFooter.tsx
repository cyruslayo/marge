import { ArrowRight, BookOpen } from 'lucide-react';

interface GettingStartedFooterProps {
  loadingSample: boolean;
  onOpenLibrary: () => void;
  onTrySampleBook: () => void;
  onNavigateSection: (sectionId: string) => void;
}

const START_STEPS = [
  {
    number: '01.',
    title: 'Drop an EPUB—or open Chapter I',
    detail:
      'Add any DRM-free EPUB from your device, or explore the built-in sample edition of The Glass Archipelago right away.',
  },
  {
    number: '02.',
    title: 'Share one private circle link',
    detail:
      'Friends bring their own copy and join without creating an account. Marge aligns notes across editions automatically.',
  },
  {
    number: '03.',
    title: 'Read at your own pace',
    detail:
      'Leave highlights, threads, and voice reactions tonight—knowing every future chapter stays hidden until you arrive.',
  },
] as const;

export function GettingStartedFooter({
  loadingSample,
  onOpenLibrary,
  onTrySampleBook,
  onNavigateSection,
}: GettingStartedFooterProps) {
  return (
    <>
      <section
        id="start"
        aria-labelledby="start-heading"
        className="border-b border-[#E5DFD5] bg-[#F5F1EB] py-20 sm:py-28 lg:py-32"
      >
        <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
          <div className="max-w-2xl space-y-4">
            <p className="text-xs font-medium tracking-wide text-[#6B645F]">How it starts</p>
            <h2
              id="start-heading"
              className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.1]"
              style={{
                fontSize: 'clamp(1.95rem, 3.2vw, 2.85rem)',
                textWrap: 'balance',
              }}
            >
              Open a reading circle in under a minute.
            </h2>
          </div>

          <div className="mt-12 grid grid-cols-1 gap-10 border-t border-[#DFD7CA] pt-10 md:grid-cols-3 md:gap-12">
            {START_STEPS.map((step) => (
              <div key={step.number} className="space-y-3">
                <span className="marge-tabular text-xs font-medium text-[#B45309]">
                  {step.number}
                </span>
                <h3 className="marge-font-source-serif text-xl font-semibold text-[#1C1917]">
                  {step.title}
                </h3>
                <p className="text-sm leading-[1.68] text-[#5C554F]">{step.detail}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section
        aria-labelledby="closing-cta-heading"
        className="bg-[#FAF8F5] py-24 sm:py-32"
      >
        <div className="mx-auto max-w-[820px] px-4 text-center sm:px-6">
          <p className="text-xs font-medium tracking-wide text-[#6B645F]">
            No account <span aria-hidden="true">·</span> Works offline{' '}
            <span aria-hidden="true">·</span> Open in seconds
          </p>
          <h2
            id="closing-cta-heading"
            className="marge-font-source-serif mt-4 font-semibold tracking-tight text-[#1C1917] leading-[1.08]"
            style={{
              fontSize: 'clamp(2.1rem, 3.8vw, 3.35rem)',
              textWrap: 'balance',
            }}
          >
            Read together without giving away a word.
          </h2>
          <p className="mx-auto mt-4 max-w-[44ch] text-base leading-relaxed text-[#5C554F]">
            Bring any book from your shelf, or step straight into Chapter I of{' '}
            <em className="marge-font-source-serif italic text-[#1C1917]">
              The Glass Archipelago
            </em>
            .
          </p>

          <div className="mt-8 flex flex-wrap items-center justify-center gap-3.5">
            <button
              type="button"
              onClick={onOpenLibrary}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-[#1C1917] px-5 py-2.5 text-sm font-medium text-[#FAF8F5] transition-colors duration-150 hover:bg-[#332E2A] active:scale-[0.98] whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span>Open Your Shelf</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              disabled={loadingSample}
              onClick={onTrySampleBook}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-[#D8CFC2] bg-[#FAF8F5] px-4 py-2.5 text-sm font-medium text-[#1C1917] transition-colors duration-150 hover:border-[#B45309]/50 hover:bg-[#F3EFEA] disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <BookOpen className="h-4 w-4 text-[#B45309]" aria-hidden="true" />
              <span>{loadingSample ? 'Opening...' : 'Try The Glass Archipelago'}</span>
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
              Inside Marge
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
              onClick={() => onNavigateSection('voice-memos')}
              className="transition-colors hover:text-[#1C1917] cursor-pointer"
            >
              Voice Notes
            </button>
            <button
              type="button"
              onClick={onOpenLibrary}
              className="font-medium text-[#1C1917] transition-colors hover:text-[#B45309] cursor-pointer"
            >
              Open Library
            </button>
            <a href="/privacy.html" className="transition-colors hover:text-[#1C1917]">
              Privacy
            </a>
            <a href="/terms.html" className="transition-colors hover:text-[#1C1917]">
              Terms
            </a>
          </div>
        </div>
      </footer>
    </>
  );
}
