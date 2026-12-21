import { ShareCardDemo } from './landing/demos/ShareCardDemo';

/** Section 3: share cards — one live demo: a line selected, shared, and turned into a card. */
export function ShareCardsSection() {
  return (
    <section
      id="cards"
      aria-labelledby="share-cards-heading"
      data-testid="share-cards"
      className="scroll-mt-20 border-b border-[#E5DFD5] bg-[#FAF8F5] py-20 sm:py-28 lg:py-32"
    >
      <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 gap-12 lg:grid-cols-12 lg:items-start lg:gap-14">
          <div className="max-w-2xl space-y-4 lg:order-2 lg:col-span-5">
            <p className="text-xs font-medium tracking-wide text-[#6B645F]">Share cards</p>
            <h2
              id="share-cards-heading"
              className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.1]"
              style={{ fontSize: 'clamp(1.95rem, 3.4vw, 3rem)', textWrap: 'balance' }}
            >
              For the line you'd send to the group chat.
            </h2>
            <p className="max-w-[58ch] text-[15px] sm:text-base leading-[1.68] text-[#4E4843]">
              Turn a highlight, or a note of your own, into a clean card: the quote, your note if
              you wrote one, and the book. Post it to your status. When someone asks what you're
              reading, send them your circle link.
            </p>
          </div>

          <div className="lg:order-1 lg:col-span-7">
            <ShareCardDemo />
          </div>
        </div>
      </div>
    </section>
  );
}
