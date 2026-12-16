import { ArrowRight, BookOpen } from 'lucide-react';

interface LandingStoryProps {
  loadingSample: boolean;
  onOpenLibrary: () => void;
  onTrySampleBook: () => void;
}

const PAIN_POINTS = [
  {
    title: 'Someone’s ahead of you.',
    detail: 'One excited message and the twist is gone before you reach it.',
  },
  {
    title: 'Everyone’s on a different page.',
    detail: 'So the group chat goes quiet until the slowest reader finishes.',
  },
  {
    title: 'Everyone owns a different edition.',
    detail: 'Page 118 in one copy is page 124 in another. “Look at this line” goes nowhere.',
  },
] as const;

const START_STEPS = [
  {
    number: '01.',
    title: 'Open a book',
    detail:
      'Drop in any DRM-free EPUB, or start right now with Chapter I of our sample book. No setup.',
  },
  {
    number: '02.',
    title: 'Send one invite link',
    detail:
      'Friends join with their own copy and no account. Marge lines your notes up across editions.',
  },
  {
    number: '03.',
    title: 'Read at your own pace',
    detail:
      'Leave highlights, notes, and voice reactions tonight. Friends see them when they reach that page—never before.',
  },
] as const;

/** Problem framing followed by the three-step start, placed right after the hero. */
export function LandingStory({
  loadingSample,
  onOpenLibrary,
  onTrySampleBook,
}: LandingStoryProps) {
  return (
    <>
      <section
        id="problem"
        aria-labelledby="problem-heading"
        className="border-b border-[#E5DFD5] bg-[#F5F1EB] py-20 sm:py-24 lg:py-28"
      >
        <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
          <div className="max-w-2xl space-y-4">
            <p className="text-xs font-medium tracking-wide text-[#6B645F]">
              The book club problem
            </p>
            <h2
              id="problem-heading"
              className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.1]"
              style={{ fontSize: 'clamp(1.95rem, 3.2vw, 2.85rem)', textWrap: 'balance' }}
            >
              Reading together shouldn’t mean reading in lockstep.
            </h2>
          </div>

          <div className="mt-12 grid grid-cols-1 gap-8 border-t border-[#DFD7CA] pt-10 md:grid-cols-3 md:gap-12">
            {PAIN_POINTS.map((point) => (
              <div key={point.title} className="space-y-2.5">
                <h3 className="marge-font-source-serif text-xl font-semibold text-[#1C1917]">
                  {point.title}
                </h3>
                <p className="text-[15px] leading-[1.65] text-[#5C554F]">{point.detail}</p>
              </div>
            ))}
          </div>

          <p className="marge-font-source-serif mt-12 text-xl font-semibold text-[#B45309] sm:text-2xl">
            Marge fixes all three.
          </p>
        </div>
      </section>

      <section
        id="how"
        aria-labelledby="how-heading"
        className="scroll-mt-14 border-b border-[#E5DFD5] bg-[#FAF8F5] py-20 sm:py-24 lg:py-28"
      >
        <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
          <div className="max-w-2xl space-y-4">
            <p className="text-xs font-medium tracking-wide text-[#6B645F]">How it works</p>
            <h2
              id="how-heading"
              className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.1]"
              style={{ fontSize: 'clamp(1.95rem, 3.2vw, 2.85rem)', textWrap: 'balance' }}
            >
              Start a reading circle in under a minute.
            </h2>
          </div>

          <ol className="mt-12 grid grid-cols-1 gap-10 border-t border-[#DFD7CA] pt-10 md:grid-cols-3 md:gap-12">
            {START_STEPS.map((step) => (
              <li key={step.number} className="space-y-3">
                <span className="marge-tabular text-xs font-medium text-[#B45309]">
                  {step.number}
                </span>
                <h3 className="marge-font-source-serif text-xl font-semibold text-[#1C1917]">
                  {step.title}
                </h3>
                <p className="text-[15px] leading-[1.68] text-[#5C554F]">{step.detail}</p>
              </li>
            ))}
          </ol>

          <div className="mt-12 flex flex-wrap items-center gap-3.5">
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
    </>
  );
}
