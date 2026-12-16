import { ChevronDown } from 'lucide-react';

const FAQ_ITEMS = [
  {
    q: 'Do I need an account?',
    a: 'No. You can read, highlight, and try Chapter I right away. Friends join a circle from an invite link without creating an account.',
  },
  {
    q: 'What do my friends need to join?',
    a: 'Just the invite link and their own copy of the book—any edition. Marge matches each note to the exact sentence, even when page numbers differ.',
  },
  {
    q: 'Are my books uploaded anywhere?',
    a: 'No. Your EPUBs live in your browser’s private storage on your device. Only circle notes sync, and only with the people you invite.',
  },
  {
    q: 'How does Spoiler Shield work?',
    a: 'Every note is tied to a spot in the book. Marge compares it with where you are reading and hides anything further ahead until you get there.',
  },
  {
    q: 'Does it work offline?',
    a: 'Yes. Books and voice reactions are stored on your device, so you can keep reading on a flight.',
  },
  {
    q: 'Which books can I use?',
    a: 'Any DRM-free EPUB. You can also start with the built-in sample, The Glass Archipelago.',
  },
  {
    q: 'Can I take my notes with me?',
    a: 'Yes. Export your whole notebook to Markdown any time.',
  },
] as const;

export function LandingFaq() {
  return (
    <section
      id="faq"
      aria-labelledby="faq-heading"
      className="scroll-mt-14 border-b border-[#E5DFD5] bg-[#F5F1EB] py-20 sm:py-24 lg:py-28"
    >
      <div className="mx-auto max-w-[820px] px-4 sm:px-6">
        <p className="text-xs font-medium tracking-wide text-[#6B645F]">Questions</p>
        <h2
          id="faq-heading"
          className="marge-font-source-serif mt-4 font-semibold tracking-tight text-[#1C1917] leading-[1.1]"
          style={{ fontSize: 'clamp(1.95rem, 3.2vw, 2.85rem)', textWrap: 'balance' }}
        >
          Before you start.
        </h2>

        <div className="mt-10 divide-y divide-[#DFD7CA] border-y border-[#DFD7CA]">
          {FAQ_ITEMS.map((item) => (
            <details key={item.q} className="group py-1">
              <summary className="flex min-h-[56px] cursor-pointer list-none items-center justify-between gap-4 text-left text-base font-medium text-[#1C1917] [&::-webkit-details-marker]:hidden">
                <span>{item.q}</span>
                <ChevronDown
                  className="h-4 w-4 shrink-0 text-[#6B645F] transition-transform duration-150 group-open:rotate-180"
                  aria-hidden="true"
                />
              </summary>
              <p className="pb-5 pr-8 text-[15px] leading-[1.68] text-[#5C554F]">{item.a}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
