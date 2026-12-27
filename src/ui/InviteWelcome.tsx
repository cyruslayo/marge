import type { PersonalInvite } from '../core/inviteLink';

/** What a friend sees first: who is asking, what they said, and what it takes to join them. */
export function InviteWelcome({
  invite,
  onAccept,
}: {
  invite: PersonalInvite;
  onAccept: () => void;
}) {
  return (
    <section className="space-y-4 rounded-2xl border border-stone-200 bg-white/80 p-5 text-stone-900">
      <h3 className="marge-serif text-xl font-semibold leading-snug break-words">
        Read <cite className="italic">{invite.book}</cite> with {invite.from}.
      </h3>
      {invite.line && (
        <blockquote className="border-l-2 border-amber-700 pl-3.5">
          <p className="marge-serif text-base italic leading-relaxed break-words">
            “{invite.line}”
          </p>
        </blockquote>
      )}
      <p className="text-sm leading-relaxed text-stone-700">
        You each read your own copy, at your own pace. Notes left in the margin stay hidden until
        you reach them, so nothing is spoiled.
      </p>
      <button
        type="button"
        onClick={onAccept}
        className="min-h-[48px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white cursor-pointer"
      >
        Bring my copy
      </button>
      <p className="text-xs leading-relaxed text-stone-600">
        Next, you choose your copy. Marge checks it is the same book before you take the seat.
      </p>
    </section>
  );
}
