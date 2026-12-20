import { LandingCtaButtons, type LandingActionProps } from './landingCtas';

/**
 * Section 5: privacy and closing, followed by the footer.
 * "Meet me in the margin." is a display line, not a heading; the page has one h1.
 */
export function PrivacyClosingSection(props: LandingActionProps) {
  return (
    <>
      <section
        id="privacy"
        aria-labelledby="privacy-heading"
        data-testid="privacy-closing"
        className="scroll-mt-20 bg-[#FAF8F5]"
      >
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
              Your books stay on your device. Your notes reach your circle through Marge's server,
              and stay in the circle unless someone shares one as a card. Want them encrypted end
              to end? Tick the box when you start the circle.
            </p>
          </div>

          <div className="mx-auto mt-16 max-w-[760px] border-t border-[#E5DFD5] pt-16 text-center sm:mt-20 sm:pt-20">
            <h2
              className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.1]"
              style={{ fontSize: 'clamp(1.95rem, 3.4vw, 3rem)', textWrap: 'balance' }}
            >
              Pick the book. Text one friend.
            </h2>
            <p className="mx-auto mt-4 max-w-[48ch] text-[15px] sm:text-base leading-[1.68] text-[#4E4843]">
              Tell them where you're up to. Leave something on the line that got you. Then send the
              link, and say it plainly:
            </p>
            <p className="marge-landing-display mt-7">Meet me in the margin.</p>
            <div className="mt-9">
              <LandingCtaButtons {...props} prefix="closing" align="center" />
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
