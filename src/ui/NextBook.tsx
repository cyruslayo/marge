/** Setting a book down, and keeping its people for the next one. */
import { useEffect, useId, useState } from 'react';
import { readInvite } from '../core/inviteLink';
import { type AppNotification, getSavedGroupForDoc, savedGroupIds } from '../workers/syncClient';
import { type CircleFriend, friendsBetweenBooks } from './circleMemory';

const LIST = new Intl.ListFormat('en', { type: 'conjunction' });

/** “Tunde and Chika” */
export function names(people: ReadonlyArray<{ name: string }>): string {
  return LIST.format(people.map(({ name }) => name));
}

/** Offers the reader's friends for a new circle. Nobody is told until they are chosen. */
export function AskFriends({
  friends,
  chosen,
  max,
  encrypted,
  onChange,
}: {
  friends: CircleFriend[];
  chosen: ReadonlySet<string>;
  /** Seats besides the host's. */
  max: number;
  encrypted: boolean;
  onChange: (chosen: ReadonlySet<string>) => void;
}) {
  const hintId = useId();
  const full = chosen.size >= max;
  const toggle = (id: string) => {
    const next = new Set(chosen);
    if (!next.delete(id)) next.add(id);
    onChange(next);
  };
  return (
    <fieldset
      aria-describedby={hintId}
      disabled={encrypted}
      className="min-w-0 rounded-2xl border border-stone-200 bg-white/80 p-4 text-stone-900"
    >
      <legend className="sr-only">Read this one with friends from your other circles</legend>
      <p aria-hidden="true" className="marge-serif text-lg font-semibold leading-snug">
        {friends.length <= 2 ? `Read this one with ${names(friends)}?` : 'Who’s reading this one with you?'}
      </p>
      <ul className="mt-1 max-h-60 divide-y divide-stone-100 overflow-y-auto overscroll-contain">
        {friends.map((friend) => (
          <li key={friend.id}>
            <label className="flex min-h-[48px] items-center gap-3 py-2 has-disabled:opacity-60 cursor-pointer">
              <input
                type="checkbox"
                checked={!encrypted && chosen.has(friend.id)}
                disabled={full && !chosen.has(friend.id)}
                onChange={() => toggle(friend.id)}
                className="h-5 w-5 shrink-0 accent-amber-700"
              />
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: friend.color }}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{friend.name}</span>
                {friend.book && (
                  <span className="block truncate text-xs text-stone-600">
                    You share <cite className="italic">{friend.book}</cite>
                  </span>
                )}
              </span>
            </label>
          </li>
        ))}
      </ul>
      <p id={hintId} className="mt-2 text-xs leading-relaxed text-stone-600">
        {encrypted
          ? 'An encrypted circle’s key travels only in its link, so send your friends the link yourself.'
          : full
            ? `That fills the ${max === 1 ? 'seat' : `${max} seats`} you can offer.`
            : 'They’ll see that you saved them a seat, and in which book. They only join if they say yes.'}
      </p>
    </fieldset>
  );
}

/** The host's way to finish with a book without closing it on slower readers. */
export function SetDownSection({
  setDown,
  isHost,
  busy,
  onSetDown,
}: {
  setDown: boolean;
  isHost: boolean;
  busy: boolean;
  onSetDown: (down: boolean) => void;
}) {
  const headingId = useId();
  const [confirming, setConfirming] = useState(false);
  const button =
    'min-h-[44px] w-full rounded-xl border border-stone-300 bg-white px-3 text-sm font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50 cursor-pointer';
  return (
    <section
      aria-labelledby={headingId}
      className="space-y-3 rounded-2xl border border-stone-200 bg-white/80 p-4 text-stone-900"
    >
      <h3 id={headingId} className="marge-serif text-base font-semibold">
        {setDown ? 'This book is set down' : 'Ready for another book?'}
      </h3>
      <p role={setDown ? 'status' : undefined} className="text-sm leading-relaxed text-stone-700">
        {setDown
          ? `Everyone here can still read and write in it. It isn’t taking new readers.${
              isHost ? ' Share your next book, and you can ask the same people along.' : ''
            }`
          : 'Set this one down when you’re done hosting it. Everyone here keeps their notes and can go on reading and writing. Nobody new can join.'}
      </p>
      {!isHost ? null : setDown ? (
        <button type="button" disabled={busy} onClick={() => onSetDown(false)} className={button}>
          Pick it back up
        </button>
      ) : confirming ? (
        <div className="flex gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setConfirming(false);
              onSetDown(true);
            }}
            className="min-h-[44px] flex-1 rounded-xl bg-stone-900 px-3 text-sm font-medium text-white disabled:opacity-50 cursor-pointer"
          >
            Yes, set it down
          </button>
          <button
            type="button"
            onClick={() => setConfirming(false)}
            className="min-h-[44px] rounded-xl px-4 text-sm font-medium text-stone-700 cursor-pointer"
          >
            Not yet
          </button>
        </div>
      ) : (
        <button type="button" disabled={busy} onClick={() => setConfirming(true)} className={button}>
          Set this book down
        </button>
      )}
    </section>
  );
}

const PUT_ASIDE = 'marge:next-book-aside:';
function putAside(id: string): void {
  try {
    window.localStorage.setItem(PUT_ASIDE + id, '1');
  } catch {
    // It is offered again next time.
  }
}
function isAside(id: string): boolean {
  try {
    return window.localStorage.getItem(PUT_ASIDE + id) !== null;
  } catch {
    return false;
  }
}

/** On the shelf: a friend from another circle has saved this reader a seat in their next book. */
export function NextBookCard({
  asked,
  onOpen,
}: {
  asked: AppNotification[];
  onOpen: (notification: AppNotification) => void;
}) {
  const [, setClosed] = useState(0);
  const mine = savedGroupIds();
  const joined = asked.flatMap(({ group_id }) => (group_id && mine.includes(group_id) ? group_id : []));
  const joinedKey = joined.join(',');
  // Answered for good: leaving that circle later must not bring the invite back.
  useEffect(() => {
    if (joinedKey) joinedKey.split(',').forEach(putAside);
  }, [joinedKey]);
  const next = asked.find(
    (item) => item.group_id && !mine.includes(item.group_id) && !isAside(item.group_id)
  );
  const personal =
    next && readInvite(new URL(next.url, window.location.origin))?.personal;
  if (!next || !personal) return null;
  return (
    <section
      aria-label={next.title}
      className="space-y-3 rounded-2xl border border-stone-200 bg-white px-4 py-4 text-stone-900 sm:flex sm:items-center sm:justify-between sm:gap-4 sm:space-y-0"
    >
      <div className="min-w-0">
        <p className="marge-serif text-lg font-semibold leading-snug break-words">
          {personal.from} saved you a seat in <cite className="italic">{personal.book}</cite>.
        </p>
        <p className="mt-0.5 text-sm text-stone-600">Your next book together, if you’d like it.</p>
      </div>
      <div className="flex shrink-0 gap-2">
        <button
          type="button"
          onClick={() => onOpen(next)}
          className="min-h-[44px] flex-1 rounded-xl bg-stone-900 px-4 text-sm font-medium text-white cursor-pointer"
        >
          See the invite
        </button>
        <button
          type="button"
          onClick={() => {
            putAside(next.group_id!);
            setClosed((n) => n + 1);
          }}
          className="min-h-[44px] rounded-xl px-4 text-sm font-medium text-stone-700 hover:bg-stone-100 cursor-pointer"
        >
          Not now
        </button>
      </div>
    </section>
  );
}

/** Asked once, on a book just begun, after the reader's last circle set its book down. */
export function NextBookOffer({
  ctsHash,
  userId,
  addedAt,
  begun,
  onChoose,
}: {
  ctsHash: string;
  userId: string;
  addedAt: number;
  /** Whether this book was already under way when it was opened. */
  begun: boolean;
  onChoose: () => void;
}) {
  const [offer, setOffer] = useState(() => {
    if (getSavedGroupForDoc(ctsHash) || isAside(ctsHash)) return null;
    const between = friendsBetweenBooks(userId);
    return between && (!begun || addedAt > between.setDownAt) ? between : null;
  });
  if (!offer) return null;
  const answer = (choose: boolean) => {
    putAside(ctsHash);
    setOffer(null);
    if (choose) onChoose();
  };
  return (
    <div
      role="status"
      className="fixed inset-x-4 bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] z-40 mx-auto flex max-w-sm items-center gap-2 rounded-2xl border border-stone-700 bg-stone-900 py-2 pl-4 pr-2 text-sm text-white shadow-lg"
    >
      <span className="min-w-0 flex-1">
        {offer.friends.length <= 2
          ? `Read this one with ${names(offer.friends)}?`
          : 'Read this one with your circle?'}
      </span>
      <button
        type="button"
        onClick={() => answer(true)}
        className="min-h-[44px] shrink-0 rounded-xl bg-white px-3 text-xs font-semibold text-stone-900 hover:bg-stone-100 cursor-pointer"
      >
        Yes
      </button>
      <button
        type="button"
        onClick={() => answer(false)}
        className="min-h-[44px] shrink-0 rounded-xl px-3 text-xs font-medium text-stone-200 hover:text-white cursor-pointer"
      >
        Not now
      </button>
    </div>
  );
}
