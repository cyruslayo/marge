import { useRef } from 'react';
import { HowItStartsDemo } from './landing/demos/HowItStartsDemo';
import { LandingCtaButtons, type LandingActionProps } from './landingCtas';

const STEPS = [
  {
    number: '1.',
    title: 'Pick a book.',
    body: (
      <>
        Open your shelf and tap <strong className="font-semibold text-[#1C1917]">Circle</strong> on
        the book. Sign in free to host.
      </>
    ),
  },
  {
    number: '2.',
    title: 'Send the link.',
    body: (
      <>
        WhatsApp, text, wherever your people are. Friends add their copy of the book and they're
        in, no account needed.
      </>
    ),
  },
  {
    number: '3.',
    title: 'Start reading.',
    body: <>Each at your own pace. Leave something on the line that gets you.</>,
  },
] as const;

/** Section 4: how it starts — steps, a live demo of them, pricing, joining. */
export function HowItStartsSection(props: LandingActionProps) {
  const stepsRef = useRef<HTMLOListElement | null>(null);

  return (
    <section
      id="start"
      aria-labelledby="how-it-starts-heading"
      data-testid="how-it-starts"
      className="scroll-mt-20 border-b border-[#E5DFD5] bg-[#F5F1EB] py-20 sm:py-28 lg:py-32"
    >
      <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
        <div className="max-w-2xl space-y-4">
          <p className="text-xs font-medium tracking-wide text-[#6B645F]">How it starts</p>
          <h2
            id="how-it-starts-heading"
            className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.1]"
            style={{ fontSize: 'clamp(1.95rem, 3.4vw, 3rem)', textWrap: 'balance' }}
          >
            Two people and one book is enough.
          </h2>
        </div>

        <div className="mt-12 grid grid-cols-1 gap-10 lg:mt-14 lg:grid-cols-12 lg:items-start lg:gap-12">
          <ol
            ref={stepsRef}
            className="marge-demo-hs-steps min-w-0 space-y-8 border-t border-[#DFD7CA] pt-10 lg:col-span-4"
          >
            {STEPS.map((step, index) => (
              <li key={step.number} data-step={index + 1} className="min-w-0 space-y-2.5">
                <p className="marge-font-source-serif text-lg font-semibold leading-snug text-[#1C1917]">
                  <span className="marge-demo-hs-n marge-tabular mr-1.5 text-[#B45309]">
                    {step.number}
                  </span>
                  <span className="marge-demo-hs-title">{step.title}</span>
                </p>
                <p className="text-sm leading-[1.68] text-[#4E4843]">{step.body}</p>
              </li>
            ))}
          </ol>

          <div className="min-w-0 lg:col-span-8">
            <HowItStartsDemo stepsRef={stepsRef} />
          </div>
        </div>

        <div className="mt-14 grid grid-cols-1 gap-8 border-t border-[#DFD7CA] pt-10 lg:grid-cols-12 lg:gap-12">
          <div className="lg:col-span-4">
            <h3 className="marge-font-source-serif text-xl font-semibold text-[#1C1917]">
              Good to know before you start
            </h3>
          </div>
          <ul className="space-y-4 text-sm leading-[1.68] text-[#4E4843] lg:col-span-8">
            <li className="border-b border-[#DFD7CA] pb-4">
              <strong className="font-semibold text-[#1C1917]">
                Everyone needs their own copy as a file:
              </strong>{' '}
              EPUB, PDF, DOCX, Markdown or TXT. Paper books and locked Kindle copies won't work.
              The easiest start is a free classic from Project Gutenberg or Standard Ebooks.
            </li>
            <li className="border-b border-[#DFD7CA] pb-4">
              <strong className="font-semibold text-[#1C1917]">Free is you and two friends,</strong>{' '}
              with five voice notes per circle. Book Club Pro is ₦2,000 a month for up to 50
              readers.
            </li>
            <li>
              <strong className="font-semibold text-[#1C1917]">
                Friends can read and highlight without an account.
              </strong>{' '}
              Writing notes, replying, reacting and voice notes ask them to sign in, which is
              free.
            </li>
          </ul>
        </div>

        <div className="mt-12">
          <LandingCtaButtons {...props} prefix="start" align="start" />
        </div>
      </div>
    </section>
  );
}
