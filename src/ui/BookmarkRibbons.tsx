import { useState } from 'react';
import type { Bookmark } from '../workers/rpcTypes';

interface BookmarkRibbonsProps {
  /** This book's bookmarks, newest first. */
  bookmarks: Bookmark[];
  /** Opens the book on the bookmarked page. */
  onOpen: (bookmark: Bookmark) => void;
}

function RibbonIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 fill-current">
      <path d="M4 1.5h8a.5.5 0 0 1 .5.5v12.2a.4.4 0 0 1-.64.32L8 11.6l-3.86 2.92a.4.4 0 0 1-.64-.32V2a.5.5 0 0 1 .5-.5Z" />
    </svg>
  );
}

function BookmarkButton({ bookmark, onOpen }: { bookmark: Bookmark; onOpen: (b: Bookmark) => void }) {
  const where = bookmark.chapter_title?.trim() || `Chapter ${bookmark.chapter_index + 1}`;
  const raw = bookmark.snippet.trim();
  // A ribbon on the chapter heading would only repeat the chapter name.
  const snippet = raw.toLowerCase() === where.toLowerCase() ? '' : raw;
  return (
    <button
      type="button"
      onClick={() => onOpen(bookmark)}
      aria-label={`Open your bookmark in ${where}`}
      className="flex w-full min-h-[40px] items-start gap-2 rounded-xl px-2.5 py-2 text-left text-amber-900 transition-colors hover:bg-amber-100/70 active:scale-[0.99] cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
    >
      <RibbonIcon />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-semibold">{where}</span>
        {snippet && (
          <span className="marge-serif block truncate text-[13px] italic leading-snug text-stone-600">
            “{snippet}”
          </span>
        )}
      </span>
    </button>
  );
}

/**
 * The reader's bookmarks, shown right on the book in the library so a mark is never lost.
 * The newest one shows; the rest open with one tap.
 */
export function BookmarkRibbons({ bookmarks, onOpen }: BookmarkRibbonsProps) {
  const [expanded, setExpanded] = useState(false);
  if (bookmarks.length === 0) return null;
  const shown = expanded ? bookmarks : bookmarks.slice(0, 1);
  const rest = bookmarks.length - 1;

  return (
    <div className="rounded-2xl border border-amber-200/70 bg-amber-50/60 p-1">
      <p className="px-2.5 pt-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-amber-800">
        {bookmarks.length === 1 ? 'Your bookmark' : `Your bookmarks (${bookmarks.length})`}
      </p>
      <ul className="mt-0.5">
        {shown.map((bookmark) => (
          <li key={bookmark.id}>
            <BookmarkButton bookmark={bookmark} onOpen={onOpen} />
          </li>
        ))}
      </ul>
      {rest > 0 && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="min-h-[32px] px-2.5 text-[11px] font-medium text-amber-800 underline decoration-amber-300 underline-offset-4 hover:text-amber-950 cursor-pointer"
        >
          {expanded ? 'Show less' : `Show ${rest} more`}
        </button>
      )}
    </div>
  );
}
