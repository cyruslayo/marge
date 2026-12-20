import type { Bookmark, StoredDocumentWithProgress } from '../workers/rpcTypes';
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
import type { CircleSummary } from './useLibraryCircles';

/** Props shared by the grid card and the list row. */
export interface BookEntryProps {
  doc: StoredDocumentWithProgress;
  selecting: boolean;
  selected: boolean;
  onToggleSelected: (ctsHash: string) => void;
  onOpen: (doc: StoredDocumentWithProgress) => void;
  onShare: (doc: StoredDocumentWithProgress) => void;
  onRemove: (doc: StoredDocumentWithProgress) => void;
  /** Circle activity for this book, when it is shared with a circle. */
  circle?: CircleSummary;
  /** Visible notes on this book; the chip shows when there is at least one. */
  noteCount?: number;
  onNotes?: (doc: StoredDocumentWithProgress) => void;
  /** Opens the shelf checklist for this book. */
  onAddToShelf?: (doc: StoredDocumentWithProgress) => void;
  /** Opens the metadata & cover editor for this book. */
  onEditDetails?: (doc: StoredDocumentWithProgress) => void;
  /** This book's bookmarks, newest first. */
  bookmarks?: Bookmark[];
  /** Opens the book on a bookmarked page. */
  onOpenBookmark?: (doc: StoredDocumentWithProgress, bookmark: Bookmark) => void;
}

/** "42% read · last read yesterday", the line under a book's title. */
export function progressAndRecency(doc: StoredDocumentWithProgress, now = Date.now()): string {
  const label = formatProgressLabel(doc);
  const activity = latestActivityAt(doc);
  return activity > 0 ? `${label} · last read ${formatRelativeTime(activity, now)}` : label;
}

/**
 * A book as a grid card. In selection mode the whole card is one checkbox label, so there
 * are no nested controls and a click toggles instead of opening the book.
 */
export function BookCard({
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

  if (selecting) {
    return (
      <label
        className={`group flex cursor-pointer items-start gap-3 rounded-2xl border p-5 text-left shadow-xs transition-colors ${
          selected
            ? 'border-amber-700 bg-amber-50/70'
            : 'border-stone-200 bg-white hover:border-stone-300'
        }`}
      >
        <input
          type="checkbox"
          checked={selected}
          onChange={() => onToggleSelected(doc.cts_hash)}
          className="mt-1 h-5 w-5 shrink-0 cursor-pointer accent-amber-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
        />
        <BookCover
          ctsHash={doc.cts_hash}
          title={doc.title}
          author={doc.author}
          coverAssetId={doc.cover_asset_id}
          className="w-16"
        />
        <div className="min-w-0 flex-1 space-y-1.5">
          <h3 className="marge-serif text-lg font-semibold leading-snug text-stone-900">
            {doc.title}
          </h3>
          {doc.author && <p className="truncate text-[13px] text-stone-600">{doc.author}</p>}
          <p className="text-[13px] text-stone-600">{formatProgressLabel(doc)}</p>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-stone-100">
            <div style={{ width: `${pct}%` }} className="h-full rounded-full bg-amber-700" />
          </div>
        </div>
      </label>
    );
  }

  return (
    <div className="group flex flex-col justify-between rounded-2xl border border-stone-200 bg-white p-5 text-left shadow-xs transition-all duration-100 ease-out hover:border-stone-300 hover:shadow-md">
      <div className="flex min-w-0 items-start gap-3">
        <BookCover
          ctsHash={doc.cts_hash}
          title={doc.title}
          author={doc.author}
          coverAssetId={doc.cover_asset_id}
          className="w-16"
        />
        <button
          type="button"
          onClick={() => onOpen(doc)}
          className="min-w-0 flex-1 space-y-1.5 text-left cursor-pointer"
        >
          <h3 className="marge-serif text-lg font-semibold leading-snug text-stone-900 group-hover:text-amber-900">
            {doc.title}
          </h3>
          {doc.author && <p className="truncate text-[13px] text-stone-600">{doc.author}</p>}
        </button>
      </div>

      <div className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-stone-100">
        <div style={{ width: `${pct}%` }} className="h-full rounded-full bg-amber-700 transition-all" />
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
        <p className="min-w-0 text-[13px] text-stone-600">{progressAndRecency(doc)}</p>
        <div className="flex shrink-0 items-center gap-1.5">
          {noteCount > 0 &&
            (onNotes ? (
              <button
                type="button"
                onClick={() => onNotes(doc)}
                aria-label={`Open ${noteCount} ${noteCount === 1 ? 'note' : 'notes'}`}
                className="min-h-[34px] rounded-full bg-amber-100 px-2.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-200/70 active:scale-95 cursor-pointer"
              >
                {noteCount} {noteCount === 1 ? 'note' : 'notes'}
              </button>
            ) : (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900" aria-label={`${noteCount} notes`}>
                {noteCount} {noteCount === 1 ? 'note' : 'notes'}
              </span>
            ))}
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
        <div className="mt-3">
          <BookmarkRibbons bookmarks={bookmarks} onOpen={(b) => onOpenBookmark(doc, b)} />
        </div>
      )}
    </div>
  );
}
