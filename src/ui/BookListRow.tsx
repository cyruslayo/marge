import type { BookEntryProps } from './BookCard';
import { BookCover } from './BookCover';
import { BookMenu } from './BookMenu';
import { BookmarkRibbons } from './BookmarkRibbons';
import { CircleIndicator } from './CircleIndicator';
import {
  formatProgressLabel,
  formatRelativeTime,
  latestActivityAt,
  progressOf,
} from './libraryProgress';

/** A compact one-line-per-book row for the list view. */
export function BookListRow({
  doc,
  selecting,
  selected,
  onToggleSelected,
  onOpen,
  onShare,
  onRemove,
  circle,
  noteCount = 0,
  onNotes,
  onAddToShelf,
  onEditDetails,
  bookmarks = [],
  onOpenBookmark,
}: BookEntryProps) {
  const pct = progressOf(doc);
  const activity = latestActivityAt(doc);

  const details = (
    <>
      <BookCover
        ctsHash={doc.cts_hash}
        title={doc.title}
        author={doc.author}
        coverAssetId={doc.cover_asset_id}
        className="w-12 shrink-0"
      />
      <div className="min-w-0 flex-1 space-y-1">
        <h3 className="marge-serif truncate text-base font-semibold leading-snug text-stone-900">
          {doc.title}
        </h3>
        {doc.author && <p className="truncate text-[13px] text-stone-600">{doc.author}</p>}
        <div className="flex items-center gap-2">
          <div className="h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-stone-100 sm:w-32">
            <div style={{ width: `${pct}%` }} className="h-full rounded-full bg-amber-700" />
          </div>
          <span className="truncate text-[13px] text-stone-600">{formatProgressLabel(doc)}</span>
        </div>
        {activity > 0 && (
          <p className="text-[11px] text-stone-400">
            last read {formatRelativeTime(activity, Date.now())}
          </p>
        )}
      </div>
    </>
  );

  if (selecting) {
    return (
      <label
        className={`flex cursor-pointer items-center gap-3 rounded-2xl border p-3 shadow-xs transition-colors ${
          selected
            ? 'border-amber-700 bg-amber-50/70'
            : 'border-stone-200 bg-white hover:border-stone-300'
        }`}
      >
        <input
          type="checkbox"
          checked={selected}
          onChange={() => onToggleSelected(doc.cts_hash)}
          className="h-5 w-5 shrink-0 cursor-pointer accent-amber-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
        />
        {details}
      </label>
    );
  }

  return (
    <div className="rounded-2xl border border-stone-200 bg-white p-3 shadow-xs transition-all duration-100 ease-out hover:border-stone-300 hover:shadow-md">
    <div className="flex items-center gap-3">
      <button
        type="button"
        onClick={() => onOpen(doc)}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-xl text-left cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
      >
        {details}
      </button>
      <div className="flex shrink-0 items-center gap-1.5">
        {noteCount > 0 && (
          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900" aria-label={`${noteCount} notes`}>
            {noteCount} {noteCount === 1 ? 'note' : 'notes'}
          </span>
        )}
        <CircleIndicator circle={circle} />
        <button
          type="button"
          onClick={() => onShare(doc)}
          className="min-h-[34px] shrink-0 rounded-full border border-stone-200 bg-stone-50 px-2.5 text-[11px] font-medium text-stone-700 hover:bg-stone-100 active:scale-95 cursor-pointer"
        >
          Circle
        </button>
        <BookMenu
          title={doc.title}
          onRemove={() => onRemove(doc)}
          onNotes={onNotes ? () => onNotes(doc) : undefined}
          onEditDetails={onEditDetails ? () => onEditDetails(doc) : undefined}
          onAddToShelf={onAddToShelf ? () => onAddToShelf(doc) : undefined}
        />
      </div>
    </div>
      {onOpenBookmark && bookmarks.length > 0 && (
        <div className="mt-2.5">
          <BookmarkRibbons bookmarks={bookmarks} onOpen={(b) => onOpenBookmark(doc, b)} />
        </div>
      )}
    </div>
  );
}
