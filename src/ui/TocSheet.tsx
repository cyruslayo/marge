import { useState } from 'react';
import type { TocEntry } from '../core/types';
import type { Bookmark } from '../workers/rpcTypes';
import { BottomSheet } from './BottomSheet';
import type { ChapterNavTarget } from './ReaderCanvas';
import { sanitizeChapterTitle } from './readerHelpers';

interface TocSheetProps {
  open: boolean;
  bookTitle: string;
  toc?: TocEntry[];
  chapters: ChapterNavTarget[];
  activeChapterIndex: number;
  highWaterBlock: number;
  progressPct: number;
  /** Ribbons placed in this book, in book order. */
  bookmarks?: Bookmark[];
  onClose: () => void;
  onSelectEntry: (
    chapterIndex: number,
    blockIndex?: number,
    anchorId?: string
  ) => void;
  onSelectBookmark?: (bookmark: Bookmark) => void;
  onDeleteBookmark?: (bookmark: Bookmark) => void;
}

type TocTab = 'chapters' | 'bookmarks';

export function TocSheet({
  open,
  bookTitle,
  toc,
  chapters,
  activeChapterIndex,
  highWaterBlock,
  progressPct,
  bookmarks = [],
  onClose,
  onSelectEntry,
  onSelectBookmark,
  onDeleteBookmark,
}: TocSheetProps) {
  const [tab, setTab] = useState<TocTab>('chapters');
  const entries =
    toc && toc.length > 0
      ? toc
      : chapters.map((c) => ({
          label: c.title,
          href: '',
          chapter_index: c.chapter_index,
          anchor_id: undefined as string | undefined,
          block_index: c.start_block,
          depth: 0,
        }));

  const currentEntry = entries.findIndex(
    (e) => e.depth === 0 && e.chapter_index === activeChapterIndex
  );

  return (
    <BottomSheet open={open} onClose={onClose} title="Contents" subtitle={bookTitle}>
      <div className="space-y-3 pb-2">
        <div
          role="tablist"
          aria-label="Contents"
          style={{ backgroundColor: 'var(--reader-surface)' }}
          className="grid grid-cols-2 gap-1 rounded-xl p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'chapters'}
            onClick={() => setTab('chapters')}
            style={
              tab === 'chapters'
                ? { backgroundColor: 'var(--reader-bg)', color: 'var(--reader-text)' }
                : { color: 'var(--reader-muted)' }
            }
            className="min-h-[40px] rounded-lg text-xs font-semibold shadow-sm transition-colors cursor-pointer"
          >
            Chapters
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'bookmarks'}
            onClick={() => setTab('bookmarks')}
            style={
              tab === 'bookmarks'
                ? { backgroundColor: 'var(--reader-bg)', color: 'var(--reader-text)' }
                : { color: 'var(--reader-muted)' }
            }
            className="min-h-[40px] rounded-lg text-xs font-semibold shadow-sm transition-colors cursor-pointer"
          >
            Bookmarks ({bookmarks.length})
          </button>
        </div>

        {tab === 'chapters' ? (
          <>
            <div
              style={{
                backgroundColor: 'var(--reader-surface)',
                borderColor: 'var(--reader-border)',
              }}
              className="rounded-xl border px-3.5 py-2.5"
            >
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <span style={{ color: 'var(--reader-muted)' }} className="font-medium">
                  Reading Progress
                </span>
                <span className="marge-tabular font-mono font-semibold">{progressPct}%</span>
              </div>
              <div
                style={{ backgroundColor: 'var(--reader-border)' }}
                className="h-1.5 w-full overflow-hidden rounded-full"
              >
                <div
                  style={{
                    width: `${progressPct}%`,
                    backgroundColor: 'var(--reader-accent)',
                  }}
                  className="h-full rounded-full transition-all duration-300"
                />
              </div>
            </div>

            <div className="space-y-1">
              {entries.map((entry, idx) => {
                const isCurrent = idx === currentEntry;
                const isReached =
                  !isCurrent && entry.block_index <= highWaterBlock && highWaterBlock > 0;

                return (
                  <button
                    key={`${entry.chapter_index}-${entry.block_index}-${idx}`}
                    type="button"
                    aria-current={isCurrent ? 'page' : undefined}
                    onClick={() =>
                      onSelectEntry(entry.chapter_index, entry.block_index, entry.anchor_id)
                    }
                    style={{
                      paddingLeft: `${14 + Math.min(entry.depth, 3) * 16}px`,
                      ...(isCurrent
                        ? {
                            backgroundColor: 'var(--reader-highlight)',
                            color: 'var(--reader-accent)',
                          }
                        : undefined),
                    }}
                    className={`flex min-h-[48px] w-full items-center justify-between gap-3 rounded-xl pr-3.5 py-2.5 text-left transition-transform duration-100 ease-out active:scale-[0.99] cursor-pointer ${
                      entry.depth > 0 ? 'text-xs' : 'text-sm'
                    } ${isCurrent ? 'font-semibold' : 'hover:opacity-80'}`}
                  >
                    <span className="truncate">
                      {sanitizeChapterTitle(entry.label, entry.chapter_index)}
                    </span>
                    {isCurrent ? (
                      <span
                        style={{ backgroundColor: 'var(--reader-accent)' }}
                        className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium text-white"
                      >
                        Reading
                      </span>
                    ) : isReached ? (
                      <span
                        style={{ color: 'var(--reader-muted)' }}
                        className="shrink-0 text-[10px] font-medium"
                      >
                        Read
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </>
        ) : bookmarks.length === 0 ? (
          <div
            style={{ borderColor: 'var(--reader-border)', color: 'var(--reader-muted)' }}
            className="rounded-xl border border-dashed px-4 py-8 text-center text-sm"
          >
            No bookmarks yet. Tap the ribbon in the top bar to mark your place.
          </div>
        ) : (
          <div className="space-y-1">
            {bookmarks.map((bookmark) => (
              <div
                key={bookmark.id}
                className="flex items-start gap-1 rounded-xl transition-colors hover:bg-black/[0.03]"
              >
                <button
                  type="button"
                  onClick={() => onSelectBookmark?.(bookmark)}
                  className="flex min-h-[52px] min-w-0 flex-1 flex-col items-start justify-center rounded-xl px-3.5 py-2 text-left cursor-pointer"
                >
                  <span className="w-full truncate text-xs font-semibold">
                    {bookmark.chapter_title ||
                      sanitizeChapterTitle(undefined, bookmark.chapter_index)}
                  </span>
                  <span
                    style={{ color: 'var(--reader-muted)' }}
                    className="line-clamp-2 text-[11px] leading-snug"
                  >
                    {bookmark.snippet}
                  </span>
                </button>
                {onDeleteBookmark && (
                  <button
                    type="button"
                    onClick={() => onDeleteBookmark(bookmark)}
                    aria-label="Remove bookmark"
                    style={{ color: 'var(--reader-muted)' }}
                    className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl text-sm hover:opacity-70 cursor-pointer"
                  >
                    ✕
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </BottomSheet>
  );
}
