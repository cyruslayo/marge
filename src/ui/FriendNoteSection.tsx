import { FriendNoteDemo } from './landing/demos/FriendNoteDemo';

/** Section 2: a friend's note arriving — presence, not a spoiler lock. */
export function FriendNoteSection() {
  return (
    <section
      id="margin"
      aria-labelledby="friend-note-heading"
      data-testid="friend-note"
      className="scroll-mt-20 border-b border-[#E5DFD5] bg-[#F5F1EB] py-20 sm:py-28 lg:py-32"
    >
      <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 gap-12 lg:grid-cols-12 lg:items-start lg:gap-14">
          <div className="space-y-10 lg:col-span-5">
            <div className="max-w-2xl space-y-4">
              <p className="text-xs font-medium tracking-wide text-[#6B645F]">A friend's note</p>
              <h2
                id="friend-note-heading"
                className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.1]"
                style={{ fontSize: 'clamp(1.95rem, 3.4vw, 3rem)', textWrap: 'balance' }}
              >
                "Don't tell me. I'm only on chapter four."
              </h2>
              <p className="max-w-[56ch] text-[15px] sm:text-base leading-[1.68] text-[#4E4843]">
                Every book friend has said it. On Marge, nobody has to hold it in. Your friend writes
                it in the margin, right at the line, and it stays hidden until you get there. Read
                ahead, fall behind, binge the lot on Sunday. You'll still meet at the good parts.
              </p>
            </div>

            <div className="max-w-[46ch] space-y-3">
              <p className="text-sm font-semibold text-[#1C1917]">Some notes you can hear.</p>
              <p className="text-[15px] leading-[1.68] text-[#4E4843]">
                Record a few seconds on the line that got you, the laugh, the gasp, the "no way,"
                and it waits there like any other note.
              </p>
            </div>
          </div>

          <div className="lg:col-span-7">
            <FriendNoteDemo />
          </div>
        </div>
      </div>
    </section>
  );
}
