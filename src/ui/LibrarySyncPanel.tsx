import { useState } from 'react';
import type { LibrarySyncState } from '../workers/librarySync';
import { formatRelativeTime } from './libraryProgress';
import type { LibrarySyncView } from './useLibrarySync';

/** One plain line about where things stand. */
export function syncStatusLine(state: LibrarySyncState, now = Date.now()): string {
  const { phase, account, uploading, shelf } = state;
  if (phase === 'deleted') {
    return 'The synced copy was deleted from another device. Your books here are safe.';
  }
  if (!account?.enabled) return 'Off. Your books are only on this device.';
  const waiting = shelf?.uploads_waiting ?? 0;
  switch (phase) {
    case 'signin':
      return 'Sign in again to carry on syncing.';
    case 'offline':
      return 'Waiting for a connection. Your changes are safe here and will sync later.';
    case 'full':
      return 'Your synced library is full. New books stay on this device.';
    case 'no-room':
      return 'Marge has no room for new books right now. They are safe on this device.';
    case 'unavailable':
      return 'Syncing is not available right now. Your books here are safe.';
    case 'error':
      return 'Something went wrong. Your books here are safe.';
    default:
  }
  if (uploading) {
    return `Uploading ${waiting <= 1 ? 'a book' : `${waiting} books`}: ${Math.round(uploading.progress * 100)}%`;
  }
  if (account.last_synced_at === null) return 'Syncing…';
  return now - account.last_synced_at < 60_000
    ? 'Synced just now'
    : `Synced ${formatRelativeTime(account.last_synced_at, now)}`;
}

function BookLine({
  title,
  detail,
  action,
  onAction,
}: {
  title: string;
  detail?: string;
  action?: string;
  onAction?: () => void;
}) {
  return (
    <li className="flex items-center justify-between gap-2 rounded-xl border border-stone-200 px-3 py-1.5">
      <span className="min-w-0">
        <span className="block truncate text-xs font-medium text-stone-800">{title}</span>
        {detail && <span className="block text-[11px] text-stone-600">{detail}</span>}
      </span>
      {action && (
        <button
          type="button"
          onClick={onAction}
          aria-label={`${action}: ${title}`}
          className="min-h-[44px] shrink-0 rounded-xl px-3 text-xs font-semibold text-amber-900 hover:bg-amber-50 cursor-pointer"
        >
          {action}
        </button>
      )}
    </li>
  );
}

export function LibrarySyncPanel({
  sync,
  onSignIn,
}: {
  sync: LibrarySyncView;
  onSignIn?: () => void;
}) {
  const [leaving, setLeaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { state } = sync;
  const on = state.account?.enabled === true;
  const shelf = state.shelf;

  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await work();
      setLeaving(false);
    } catch {
      setError('That did not go through. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  const button =
    'min-h-[44px] rounded-xl border border-stone-300 bg-white px-4 text-xs font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-60 cursor-pointer';

  return (
    <section
      aria-label="Library sync"
      className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4"
    >
      <div>
        <h3 className="text-sm font-medium text-stone-800">Library sync</h3>
        <p role="status" className="mt-1 text-xs leading-relaxed text-stone-600">
          {syncStatusLine(state)}
        </p>
      </div>

      {shelf && shelf.problems.length > 0 && (
        <ul className="space-y-2">
          {shelf.problems.map((b) => (
            <BookLine key={b.cts_hash} title={b.title} detail={b.problem} />
          ))}
        </ul>
      )}
      {shelf && shelf.removed.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-stone-700">
            Removed from this device, still with your account
          </h4>
          <ul className="space-y-2">
            {shelf.removed.map((b) => (
              <BookLine
                key={b.cts_hash}
                title={b.title}
                action="Put back"
                onAction={() => void run(() => sync.putBack(b.cts_hash))}
              />
            ))}
          </ul>
        </div>
      )}
      {shelf && shelf.skipped.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-stone-700">Only on this device</h4>
          <ul className="space-y-2">
            {shelf.skipped.map((b) =>
              b.reason === 'circle' ? (
                <BookLine
                  key={b.cts_hash}
                  title={b.title}
                  detail="Shared by a circle host, so it is not stored with your account."
                />
              ) : (
                <BookLine
                  key={b.cts_hash}
                  title={b.title}
                  detail={b.reason === 'account' ? 'Kept with another account.' : undefined}
                  action="Add"
                  onAction={() => void run(() => sync.addBook(b.cts_hash))}
                />
              )
            )}
          </ul>
        </div>
      )}

      {error && (
        <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
          {error}
        </p>
      )}

      {leaving ? (
        <div className="space-y-2">
          <p className="text-xs leading-relaxed text-stone-700">
            Your books and page stay on this device either way.
            {shelf && shelf.cloud.length + shelf.removed.length > 0
              ? ` ${shelf.cloud.length + shelf.removed.length} of your books are not on this device: deleting the synced copy removes them unless another device has them.`
              : ''}
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              className={button}
              onClick={() => void run(() => sync.turnOff(false))}
            >
              Turn off here
            </button>
            <button
              type="button"
              disabled={busy}
              className={`${button} text-rose-800`}
              onClick={() => void run(() => sync.turnOff(true))}
            >
              Turn off and delete the synced copy
            </button>
            <button type="button" disabled={busy} className={button} onClick={() => setLeaving(false)}>
              Keep it on
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {on ? (
            <>
              {state.phase === 'signin' && onSignIn ? (
                <button type="button" className={button} onClick={onSignIn}>
                  Sign in
                </button>
              ) : (
                <button
                  type="button"
                  disabled={state.phase === 'syncing'}
                  className={button}
                  onClick={sync.syncNow}
                >
                  Sync now
                </button>
              )}
              <button type="button" className={button} onClick={() => setLeaving(true)}>
                Turn off…
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={busy}
              className={button}
              onClick={() => void run(sync.askToTurnOn)}
            >
              Turn on…
            </button>
          )}
        </div>
      )}
    </section>
  );
}
