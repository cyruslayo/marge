const CARD_IMAGES = [
  {
    src: '/previews/cards/margin-quote-only.png',
    alt: 'Sample 9:16 paper share card with a quote from The Glass Archipelago and the sign-off Read together on Marge.',
  },
  {
    src: '/previews/cards/margin-quote-with-note.png',
    alt: 'Sample 9:16 paper share card with a quote from The Glass Archipelago, a sample margin note from Tomi, and the sign-off Read together on Marge.',
  },
] as const;

/** Section 3: share cards — real renders from the unchanged card engine. */
export function ShareCardsSection() {
  return (
    <section
      id="cards"
      aria-labelledby="share-cards-heading"
      data-testid="share-cards"
      className="scroll-mt-20 border-b border-[#E5DFD5] bg-[#FAF8F5] py-20 sm:py-28 lg:py-32"
    >
      <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
        <div className="mx-auto max-w-2xl text-center space-y-4">
          <p className="text-xs font-medium tracking-wide text-[#6B645F]">Share cards</p>
          <h2
            id="share-cards-heading"
            className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.1]"
            style={{ fontSize: 'clamp(1.95rem, 3.4vw, 3rem)', textWrap: 'balance' }}
          >
            For the line you'd send to the group chat.
          </h2>
          <p className="mx-auto max-w-[58ch] text-[15px] sm:text-base leading-[1.68] text-[#4E4843]">
            Turn a highlight, or a note of your own, into a clean card: the quote, your note if
            you wrote one, and the book. Post it to your status. When someone asks what you're
            reading, send them your circle link.
          </p>
        </div>

        <div className="mx-auto mt-12 grid max-w-[760px] grid-cols-1 justify-items-center gap-8 sm:mt-16 sm:grid-cols-2 sm:gap-10">
          {CARD_IMAGES.map((card) => (
            <figure key={card.src} className="w-full max-w-[300px] sm:max-w-none">
              <img
                src={card.src}
                alt={card.alt}
                width={1080}
                height={1920}
                loading="lazy"
                decoding="async"
                className="h-auto w-full rounded-xl border border-[#DFD7CA] shadow-[0_24px_48px_-32px_rgba(28,25,23,0.35)]"
              />
            </figure>
          ))}
        </div>

        <p className="mt-8 text-center text-xs text-[#6B645F]">
          Sample cards made by Marge from The Glass Archipelago.
        </p>
      </div>
    </section>
  );
}
