import type { TocEntry } from '../core/types';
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
  onClose: () => void;
  onSelectEntry: (
    chapterIndex: number,
    blockIndex?: number,
    anchorId?: string
  ) => void;
}

export function TocSheet({
  open,
  bookTitle,
  toc,
  chapters,
  activeChapterIndex,
  highWaterBlock,
  progressPct,
  onClose,
  onSelectEntry,
}: TocSheetProps) {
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
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Chapters"
      subtitle={bookTitle}
    >
      <div className="space-y-3 pb-2">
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
      </div>
    </BottomSheet>
  );
}
