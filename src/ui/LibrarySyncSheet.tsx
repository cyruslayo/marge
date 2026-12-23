import { useState } from 'react';
import type { LibraryQuestion } from '../workers/librarySync';
import { BottomSheet } from './BottomSheet';

interface LibrarySyncSheetProps {
  question: LibraryQuestion;
  onAnswer: (choice: 'add' | 'keep' | 'later') => Promise<void>;
  onClose: () => void;
}

function books(count: number): string {
  return count === 1 ? '1 book' : `${count} books`;
}

/** Asks once, after signing in, whether the library should live with the account. */
export function LibrarySyncSheet({ question, onAnswer, onClose }: LibrarySyncSheetProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const others = question.books.filter((b) => b.other_account).length;
  const total = question.books.length + question.unsettled.length;

  async function reply(choice: 'add' | 'keep' | 'later') {
    setBusy(true);
    setError(null);
    try {
      await onAnswer(choice);
    } catch {
      setError('That did not go through. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  const primary =
    'min-h-[44px] w-full rounded-xl bg-amber-800 px-4 text-sm font-semibold text-white hover:bg-amber-900 active:scale-[0.98] disabled:opacity-60 cursor-pointer';
  const secondary =
    'min-h-[44px] w-full rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-60 cursor-pointer';

  return (
    <BottomSheet
      open
      onClose={onClose}
      title={question.existing ? 'Your library is here' : 'Keep your books with you?'}
    >
      <div className="space-y-4 pb-3 text-sm leading-relaxed text-stone-700">
        {question.existing ? (
          <>
            <p>
              The books kept with your account will appear on this shelf. This device also has{' '}
              {books(total)} of its own. Add{' '}
              {total === 1 ? 'it' : 'them'} to your account too?
            </p>
            {others > 0 && (
              <p>
                {others === total
                  ? 'Another account on this device already keeps '
                  : `Another account on this device already keeps ${others} of these. Adding stores a copy with `}
                {others === total
                  ? `${others === 1 ? 'it' : 'them'}. Adding stores a copy with yours as well.`
                  : 'yours as well.'}
              </p>
            )}
          </>
        ) : (
          <>
            <p>
              Sign in on any device and your books are there, open at your page. Marge stores an
              encrypted copy of your books, covers and reading place. Marge holds the key, so
              signing in is all you need.
            </p>
            <p className="text-stone-600">
              Notes, bookmarks and shelves stay on this device for now.
            </p>
            {others > 0 && (
              <p className="text-stone-600">
                {books(others)} here {others === 1 ? 'belongs' : 'belong'} to another account and
                will not be added.
              </p>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
            {error}
          </p>
        )}
        <div className="space-y-2">
          <button
            type="button"
            disabled={busy}
            className={primary}
            onClick={() => void reply('add')}
          >
            {question.existing
              ? `Add ${total === 1 ? 'it' : 'them'} to my account`
              : 'Turn on'}
          </button>
          <button
            type="button"
            disabled={busy}
            className={secondary}
            onClick={() => void reply(question.existing ? 'keep' : 'later')}
          >
            {question.existing
              ? `Keep ${total === 1 ? 'it' : 'them'} on this device only`
              : 'Not now'}
          </button>
        </div>
      </div>
    </BottomSheet>
  );
}
