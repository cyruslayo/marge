import type { CloudBook } from '../workers/librarySyncStorage';
import { BookCover } from './BookCover';
import { formatProgressLabel } from './libraryProgress';

interface CloudBookCardProps {
  book: CloudBook;
  /** 0 to 1 while downloading. */
  progress?: number;
  failed?: string;
  view?: 'grid' | 'list';
  onDownload: (book: CloudBook) => void;
}

/**
 * A book kept with the account that is not on this device yet. The whole card downloads it,
 * and an ordinary book card takes its place, ready to open when the reader chooses.
 */
export function CloudBookCard({
  book,
  progress,
  failed,
  view = 'grid',
  onDownload,
}: CloudBookCardProps) {
  const downloading = progress !== undefined;
  const waiting = book.package_id === null;
  const status = downloading
    ? 'Downloading…'
    : (failed ??
      (waiting ? 'Still uploading from your other device' : 'Tap to download'));
  const coverUrl = book.cover
    ? `data:${book.cover.mime_type};base64,${book.cover.data_b64}`
    : undefined;

  return (
    <button
      type="button"
      onClick={() => onDownload(book)}
      disabled={downloading || waiting}
      className={`flex w-full items-start gap-3 rounded-2xl border border-dashed border-stone-300 bg-white/70 text-left transition-colors enabled:cursor-pointer enabled:hover:border-stone-400 enabled:hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700 ${
        view === 'list' ? 'p-3' : 'p-5'
      }`}
    >
      <BookCover
        ctsHash={book.cts_hash}
        title={book.title}
        author={book.author}
        coverUrl={coverUrl}
        className={view === 'list' ? 'w-12' : 'w-16'}
      />
      <span className="min-w-0 flex-1 space-y-1.5">
        <span className="marge-serif block text-lg font-semibold leading-snug text-stone-900">
          {book.title}
        </span>
        {book.author && (
          <span className="block truncate text-[13px] text-stone-600">{book.author}</span>
        )}
        <span className="block text-[13px] text-stone-600">{formatProgressLabel(book)}</span>
        <span
          role="status"
          className={`block text-[13px] font-medium ${failed && !downloading ? 'text-rose-800' : 'text-amber-900'}`}
        >
          {status}
        </span>
        {downloading && (
          <span
            role="progressbar"
            aria-label={`Downloading ${book.title}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress * 100)}
            className="block h-1.5 w-full overflow-hidden rounded-full bg-stone-200"
          >
            <span
              style={{ width: `${progress * 100}%` }}
              className="block h-full rounded-full bg-amber-700"
            />
          </span>
        )}
      </span>
    </button>
  );
}
