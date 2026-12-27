import { useEffect, useId, useState } from 'react';
import { passageText } from '../core/passage';
import { type EarlierNotes, findEarlierNotes, leaveNotesForFriends } from './earlierNotes';

interface BringMarginProps {
  ctsHash: string;
  groupId: string;
  userId: string;
  /** Guests are asked to sign in, as they are for writing in a circle. */
  onRequireAuth?: () => void;
  /** Some notes now belong to the circle, so the page should be drawn again. */
  onBrought?: () => void;
}

// The sheet opens over the reader, in any theme, and over the shelf, which has none.
const CARD = {
  backgroundColor: 'var(--reader-surface, #FFFFFF)',
  borderColor: 'var(--reader-border, #E7E5E4)',
  color: 'var(--reader-text, #1C1917)',
} as const;
const BORDER = { borderColor: 'var(--reader-border, #E7E5E4)' } as const;
const MUTED = { color: 'var(--reader-muted, #57534E)' } as const;

const count = (n: number) => `${n} ${n === 1 ? 'note' : 'notes'}`;

/** Offers the reader's earlier notes to their circle. Nothing is chosen until they choose it. */
export function BringMargin({
  ctsHash,
  groupId,
  userId,
  onRequireAuth,
  onBrought,
}: BringMarginProps) {
  const headingId = useId();
  const [earlier, setEarlier] = useState<EarlierNotes | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setEarlier(null);
    setChoosing(false);
    setChosen(new Set());
    setMessage(null);
    findEarlierNotes(ctsHash, userId)
      .then((found) => {
        if (active) setEarlier(found);
      })
      .catch(() => {
        // Nothing is offered. The notes are still on the page.
      });
    return () => {
      active = false;
    };
  }, [ctsHash, groupId, userId]);

  const notes = earlier?.notes ?? [];
  if (notes.length === 0 && !message) return null;
  const all = notes.length > 0 && chosen.size === notes.length;

  const toggle = (id: string) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  async function leave() {
    setBusy(true);
    setMessage(null);
    let failed = false;
    let left = 0;
    try {
      left = await leaveNotesForFriends(
        notes.filter(({ note }) => chosen.has(note.id)),
        groupId,
        userId
      );
    } catch {
      failed = true;
    }
    const rest = await findEarlierNotes(ctsHash, userId).catch(() => earlier);
    setEarlier(rest);
    setChosen(new Set());
    setChoosing(failed);
    setMessage(
      failed
        ? 'Some notes could not be left just now. The ones still listed are only yours.'
        : `You left ${count(left)}. Your friends will find each one when they reach it.`
    );
    setBusy(false);
    onBrought?.();
  }

  return (
    <section
      aria-labelledby={headingId}
      style={CARD}
      className="space-y-2.5 rounded-2xl border p-4"
    >
      <h3 id={headingId} className="marge-serif text-base font-semibold">
        {notes.length > 0
          ? `You’ve ${message ? 'still got' : 'made'} ${count(notes.length)} of your own in this book.`
          : 'Your notes are waiting for your friends.'}
      </h3>
      {message && (
        <p role="status" className="text-xs leading-relaxed">
          {message}
        </p>
      )}
      {notes.length > 0 && (
        <>
          <p style={MUTED} className="text-xs leading-relaxed">
            Leave some for your friends? Each stays hidden until they reach it. Only you see the rest.
          </p>
          {!choosing ? (
            <button
              type="button"
              onClick={() => (onRequireAuth ? onRequireAuth() : setChoosing(true))}
              style={BORDER}
              className="min-h-[44px] w-full rounded-xl border px-4 text-sm font-medium cursor-pointer"
            >
              Choose notes
            </button>
          ) : (
            <>
              <fieldset disabled={busy} className="min-w-0">
                <legend className="sr-only">Notes to leave for your friends</legend>
                <label
                  style={BORDER}
                  className="flex min-h-[44px] items-center gap-3 border-b text-sm font-medium cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={all}
                    ref={(el) => {
                      if (el) el.indeterminate = chosen.size > 0 && !all;
                    }}
                    onChange={() =>
                      setChosen(all ? new Set() : new Set(notes.map(({ note }) => note.id)))
                    }
                    className="h-5 w-5 shrink-0 accent-amber-700"
                  />
                  All of them
                </label>
                <ul className="max-h-72 overflow-y-auto overscroll-contain">
                  {notes.map(({ note, replies }) => (
                    <li key={note.id} style={BORDER} className="border-b last:border-b-0">
                      <label className="flex min-h-[44px] items-start gap-3 py-2.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={chosen.has(note.id)}
                          onChange={() => toggle(note.id)}
                          className="mt-0.5 h-5 w-5 shrink-0 accent-amber-700"
                        />
                        <span className="min-w-0 flex-1 space-y-1 text-sm leading-relaxed">
                          <span style={MUTED} className="line-clamp-2 marge-serif italic">
                            “{passageText(note, ' ')}”
                          </span>
                          {/* In full: nobody should share words they were not shown. */}
                          {[note, ...replies].map(
                            (n) =>
                              n.body_text?.trim() && (
                                <span key={n.id} className="block whitespace-pre-wrap break-words">
                                  {n.body_text}
                                </span>
                              )
                          )}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              </fieldset>
              <button
                type="button"
                disabled={busy || chosen.size === 0}
                onClick={() => void leave()}
                className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white disabled:opacity-50 cursor-pointer"
              >
                {busy
                  ? 'Leaving them…'
                  : chosen.size === 0
                    ? 'Choose the ones to leave'
                    : `Leave ${count(chosen.size)} for my friends`}
              </button>
              <p style={MUTED} className="text-xs leading-relaxed">
                You can delete one later, but that removes it from your page too.
                {earlier && earlier.voiceCount > 0 && ' Your voice notes stay with you.'}
              </p>
            </>
          )}
        </>
      )}
    </section>
  );
}
