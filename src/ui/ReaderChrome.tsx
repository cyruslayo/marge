import { estimateReadingMinutes, formatTimeLeft } from '../core/readingStats';
import type { ReaderReadingMode } from './readerPrefs';

interface ReaderChromeProps {
  visible: boolean;
  selectionActive: boolean;
  readingMode: ReaderReadingMode;
  bookTitle: string;
  chapterTitle?: string;
  /** Set when the title only repeats the page's own words. */
  hideRunningTitle?: boolean;
  currentPage: number;
  totalPages: number;
  progressPct: number;
  chapterNumber: number;
  /** Scroll offset within the chapter, 0..1: the scroll-mode scrubber's coordinate. */
  chapterFraction: number;
  debriefMode: boolean;
  hasChapters: boolean;
  hasReturnLocation?: boolean;
  onBack: () => void;
  onOpenToc: () => void;
  onOpenTypography: () => void;
  onToggleSpoilerShield: () => void;
  onScrubPage: (value: number) => void;
  onReturnToPreviousSpot?: () => void;
  onDismissReturnLocation?: () => void;
  onOpenGroup?: () => void;
  onOpenPulse?: () => void;
  onOpenSearch?: () => void;
  commentaryEnabled?: boolean;
  onToggleCommentary?: () => void;
  syncStatus?: 'offline' | 'connecting' | 'connected';
  hasActiveGroup?: boolean;
  /** The block in view is bookmarked. */
  isBookmarked?: boolean;
  onToggleBookmark?: () => void;
  /** Read-aloud state, surfaced as a Listen button in the top bar. */
  listening?: boolean;
  readAloudSupported?: boolean;
  onToggleListen?: () => void;
  /** Words from here to the end of the chapter and of the book, for the quiet estimate. */
  remainingChapterWords?: number;
  remainingBookWords?: number;
}

export function ReaderChrome({
  visible,
  selectionActive,
  readingMode,
  bookTitle,
  chapterTitle,
  hideRunningTitle = false,
  currentPage,
  totalPages,
  progressPct,
  chapterNumber,
  chapterFraction,
  debriefMode,
  hasChapters,
  hasReturnLocation = false,
  onBack,
  onOpenToc,
  onOpenTypography,
  onToggleSpoilerShield,
  onScrubPage,
  onReturnToPreviousSpot,
  onDismissReturnLocation,
  onOpenGroup,
  onOpenPulse,
  onOpenSearch,
  commentaryEnabled = false,
  onToggleCommentary,
  syncStatus = 'offline',
  hasActiveGroup = false,
  isBookmarked = false,
  onToggleBookmark,
  listening = false,
  readAloudSupported = true,
  onToggleListen,
  remainingChapterWords = 0,
  remainingBookWords = 0,
}: ReaderChromeProps) {
  const showHud = visible && !selectionActive;
  const safeTotalPages = Math.max(1, totalPages);
  const clampedPage = Math.max(0, Math.min(safeTotalPages - 1, currentPage));
  const runningHeaderTitle = (!hideRunningTitle && chapterTitle) || bookTitle;
  const chapterPct = Math.round(Math.max(0, Math.min(1, chapterFraction)) * 100);
  // Scrolling prose passes under the quiet lines, so they need paper behind them.
  const isScroll = readingMode === 'scroll';
  const chapterMinutes = estimateReadingMinutes(remainingChapterWords);
  const bookMinutes = estimateReadingMinutes(remainingBookWords);
  const estimateLabel =
    chapterMinutes > 0
      ? `${formatTimeLeft(chapterMinutes)} left in ch.`
      : bookMinutes > 0
        ? `${formatTimeLeft(bookMinutes)} left`
        : null;

  return (
    <>
      {/* Quiet Always-Visible Top Running Header (when HUD is hidden) */}
      <div
        aria-hidden="true"
        className={`fixed inset-x-0 top-0 z-20 safe-top pointer-events-none transition-opacity duration-200 ${
          isScroll ? 'marge-quiet-band-top' : ''
        } ${showHud ? 'opacity-0' : 'opacity-100'}`}
      >
        <p
          style={{ color: 'var(--reader-muted)' }}
          className="mx-auto max-w-2xl truncate px-6 pt-2 pb-1 text-center text-[11px] font-medium tracking-wide"
        >
          {hideRunningTitle ? '\u00a0' : runningHeaderTitle}
        </p>
      </div>

      {/* Quiet Always-Visible Bottom Running Footer (when HUD is hidden) */}
      <div
        aria-hidden="true"
        className={`fixed inset-x-0 bottom-0 z-20 safe-bottom pointer-events-none transition-opacity duration-200 ${
          isScroll ? 'marge-quiet-band-bottom' : ''
        } ${showHud ? 'opacity-0' : 'opacity-100'}`}
      >
        <div
          style={{ color: 'var(--reader-muted)' }}
          className="mx-auto flex max-w-2xl items-center justify-between gap-3 px-5 pt-1 pb-2 text-[11px] font-medium"
        >
          <span className="truncate">
            {readingMode === 'paginated'
              ? `Page ${clampedPage + 1} of ${safeTotalPages} · Ch. ${chapterNumber}`
              : runningHeaderTitle}
          </span>
          <span className="marge-tabular shrink-0 font-mono">
            {estimateLabel ? `${estimateLabel} · ` : ''}
            {progressPct}%
          </span>
        </div>
      </div>

      {/* Translucent Top Bar */}
      <header
        style={{
          backgroundColor: 'var(--reader-chrome-bg)',
          borderColor: 'var(--reader-border)',
        }}
        className={`fixed inset-x-0 top-0 z-30 safe-top border-b backdrop-blur-md transition-all duration-200 ease-out ${
          showHud
            ? 'translate-y-0 opacity-100'
            : '-translate-y-full opacity-0 pointer-events-none'
        }`}
      >
        <div className="mx-auto flex h-13 max-w-3xl items-center justify-between gap-2 px-2 sm:px-4">
          <button
            type="button"
            onClick={onBack}
            aria-label="Back to shelf"
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1.5 rounded-xl px-2 text-sm font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-95 cursor-pointer"
          >
            <svg viewBox="0 0 20 20" className="h-5 w-5 stroke-current" fill="none" strokeWidth="1.8">
              <path d="M12.5 4.5L7 10l5.5 5.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="hidden sm:inline">Shelf</span>
          </button>

          <div className="min-w-0 flex-1 text-center">
            <p className="truncate text-sm font-semibold">{bookTitle}</p>
            {chapterTitle && (
              <p style={{ color: 'var(--reader-muted)' }} className="truncate text-[11px]">
                {chapterTitle}
              </p>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {onToggleListen && (
              <button
                type="button"
                onClick={onToggleListen}
                disabled={!readAloudSupported}
                aria-pressed={listening}
                aria-label={
                  listening
                    ? 'Stop reading aloud'
                    : readAloudSupported
                      ? 'Listen to this book'
                      : 'Read aloud is not supported in this browser'
                }
                title={
                  readAloudSupported
                    ? listening
                      ? 'Stop reading aloud'
                      : 'Listen to this book'
                    : 'Read aloud is not supported in this browser'
                }
                style={
                  listening
                    ? {
                        backgroundColor: 'var(--reader-highlight)',
                        color: 'var(--reader-accent)',
                      }
                    : undefined
                }
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl px-2 transition-transform duration-100 ease-out hover:opacity-80 active:scale-95 disabled:opacity-40 cursor-pointer"
              >
                <svg viewBox="0 0 20 20" className="h-4.5 w-4.5 stroke-current" fill="none" strokeWidth="1.7">
                  <path
                    d="M3.5 8.2h2.8l3.9-3.4v10.4l-3.9-3.4H3.5a.8.8 0 0 1-.8-.8V9a.8.8 0 0 1 .8-.8z"
                    strokeLinejoin="round"
                  />
                  <path d="M13 7.4a3.6 3.6 0 0 1 0 5.2" strokeLinecap="round" />
                  <path d="M15.2 5.4a6.4 6.4 0 0 1 0 9.2" strokeLinecap="round" />
                </svg>
              </button>
            )}
            {onToggleCommentary && (
              <button
                type="button"
                onClick={onToggleCommentary}
                aria-pressed={commentaryEnabled}
                aria-label="Director's Commentary mode"
                title={
                  commentaryEnabled
                    ? "Close Director's Commentary"
                    : "Director's Commentary & Live Stage"
                }
                style={
                  commentaryEnabled
                    ? {
                        backgroundColor: 'var(--reader-highlight)',
                        color: 'var(--reader-accent)',
                      }
                    : undefined
                }
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl px-2 text-xs font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-95 cursor-pointer"
              >
                <svg viewBox="0 0 20 20" className="h-4.5 w-4.5 stroke-current" fill="none" strokeWidth="1.7">
                  <path d="M4 11V9a6 6 0 0 1 12 0v2" strokeLinecap="round" />
                  <rect x="3" y="11" width="3" height="5" rx="1.2" />
                  <rect x="14" y="11" width="3" height="5" rx="1.2" />
                </svg>
              </button>
            )}
            {onToggleBookmark && (
              <button
                type="button"
                onClick={onToggleBookmark}
                aria-label={isBookmarked ? 'Remove bookmark' : 'Bookmark this page'}
                aria-pressed={isBookmarked}
                title={isBookmarked ? 'Remove bookmark' : 'Bookmark this page'}
                style={
                  isBookmarked
                    ? {
                        backgroundColor: 'var(--reader-highlight)',
                        color: 'var(--reader-accent)',
                      }
                    : undefined
                }
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl px-2 transition-transform duration-100 ease-out hover:opacity-80 active:scale-95 cursor-pointer"
              >
                <svg
                  viewBox="0 0 20 20"
                  className="h-4.5 w-4.5 stroke-current"
                  fill={isBookmarked ? 'currentColor' : 'none'}
                  strokeWidth="1.7"
                >
                  <path
                    d="M5.5 3.5h9a1 1 0 0 1 1 1V17l-5.5-3.4L4.5 17V4.5a1 1 0 0 1 1-1z"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            )}
            {onOpenSearch && (
              <button
                type="button"
                onClick={onOpenSearch}
                aria-label="Search in book"
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl px-2 text-xs font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-95 cursor-pointer"
              >
                <svg viewBox="0 0 20 20" className="h-4.5 w-4.5 stroke-current" fill="none" strokeWidth="1.8">
                  <circle cx="9" cy="9" r="5.5" />
                  <path d="M13.2 13.2L17 17" strokeLinecap="round" />
                </svg>
              </button>
            )}
            {onOpenGroup ? (
              <button
                type="button"
                onClick={onOpenGroup}
                aria-label="Group & share settings"
                className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1.5 rounded-xl px-2 text-xs font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-95 cursor-pointer"
              >
                <span
                  className={`h-2 w-2 rounded-full ${
                    syncStatus === 'connected'
                      ? 'bg-emerald-500'
                      : syncStatus === 'connecting'
                        ? 'bg-amber-500'
                        : hasActiveGroup
                          ? 'bg-stone-400'
                          : 'bg-stone-300'
                  }`}
                />
                <span className="hidden sm:inline">{hasActiveGroup ? 'Circle' : 'Share'}</span>
              </button>
            ) : (
              <div className="min-w-[44px] sm:min-w-[68px] shrink-0" aria-hidden="true" />
            )}
          </div>
        </div>
      </header>

      {/* Translucent Bottom Thumb-Zone Bar */}
      <nav
        aria-label="Reader controls"
        style={{
          backgroundColor: 'var(--reader-chrome-bg)',
          borderColor: 'var(--reader-border)',
        }}
        className={`fixed inset-x-0 bottom-0 z-30 safe-bottom border-t backdrop-blur-md transition-all duration-200 ease-out ${
          showHud
            ? 'translate-y-0 opacity-100'
            : 'translate-y-full opacity-0 pointer-events-none'
        }`}
      >
        {/* Horizontal Page / Chapter Scrubber */}
        <div className="mx-auto max-w-2xl px-4 pt-2 pb-0.5">
          <div
            style={{ color: 'var(--reader-muted)' }}
            className="mb-0.5 flex items-center justify-between text-[11px] font-medium"
          >
            <span className="truncate">
              {readingMode === 'paginated'
                ? `Page ${clampedPage + 1} of ${safeTotalPages} · Ch. ${chapterNumber}`
                : runningHeaderTitle}
            </span>
            <span className="marge-tabular shrink-0 pl-2 font-mono">{progressPct}% of book</span>
          </div>
          {readingMode === 'paginated' ? (
            <input
              type="range"
              aria-label="Chapter page scrubber"
              aria-valuetext={`Page ${clampedPage + 1} of ${safeTotalPages}, ${runningHeaderTitle}`}
              min={0}
              max={Math.max(0, safeTotalPages - 1)}
              value={clampedPage}
              disabled={safeTotalPages <= 1}
              onChange={(e) => onScrubPage(Number(e.target.value))}
              className="marge-scrubber w-full"
            />
          ) : (
            <input
              type="range"
              aria-label="Chapter position scrubber"
              aria-valuetext={`${chapterPct}% through ${runningHeaderTitle}`}
              min={0}
              max={100}
              value={chapterPct}
              onChange={(e) => onScrubPage(Number(e.target.value))}
              className="marge-scrubber w-full"
            />
          )}
        </div>

        {/* 4-Item Thumb-Zone Action Row */}
        <div className="mx-auto grid max-w-2xl grid-cols-4 gap-1 px-2 pb-1">
          <button
            type="button"
            disabled={!hasChapters}
            onClick={onOpenToc}
            className="flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-xl px-1 text-[11px] font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-[0.97] disabled:opacity-40 cursor-pointer"
          >
            <svg viewBox="0 0 20 20" className="h-4.5 w-4.5 stroke-current" fill="none" strokeWidth="1.7">
              <path d="M4 5h12M4 10h12M4 15h8" strokeLinecap="round" />
            </svg>
            <span>Chapters</span>
          </button>

          <button
            type="button"
            onClick={onOpenTypography}
            className="flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-xl px-1 text-[11px] font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-[0.97] cursor-pointer"
          >
            <span className="marge-serif text-sm font-semibold leading-none">Aa</span>
            <span>Display</span>
          </button>

          <button
            type="button"
            onClick={onToggleSpoilerShield}
            aria-pressed={debriefMode}
            style={
              debriefMode
                ? {
                    backgroundColor: 'var(--reader-highlight)',
                    color: 'var(--reader-accent)',
                  }
                : undefined
            }
            className="flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-xl px-1 text-[11px] font-medium transition-all duration-100 ease-out hover:opacity-80 active:scale-[0.97] cursor-pointer"
          >
            <svg viewBox="0 0 20 20" className="h-4.5 w-4.5 stroke-current" fill="none" strokeWidth="1.7">
              <path
                d="M10 2.5l6 2.5v4.5c0 4-2.6 6.8-6 8-3.4-1.2-6-4-6-8V5l6-2.5z"
                strokeLinejoin="round"
              />
            </svg>
            <span>{debriefMode ? 'Shield Off' : 'Shield On'}</span>
          </button>

          <button
            type="button"
            onClick={onOpenPulse}
            aria-label="Chapter Pulse"
            className="flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-xl px-1 text-[11px] font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-[0.97] cursor-pointer"
          >
            <svg viewBox="0 0 20 20" className="h-4.5 w-4.5 stroke-current" fill="none" strokeWidth="1.7">
              <path
                d="M7 9a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM13.5 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM3.5 16c0-2.2 1.6-3.8 3.5-3.8s3.5 1.6 3.5 3.8M11 16c.2-1.7 1.3-3 2.8-3 1.5 0 2.7 1.2 2.7 3"
                strokeLinecap="round"
              />
            </svg>
            <span>Pulse</span>
          </button>
        </div>
      </nav>

      {hasReturnLocation && onReturnToPreviousSpot && onDismissReturnLocation && (
        <div
          data-interactive="true"
          style={{ bottom: 'calc(6.75rem + env(safe-area-inset-bottom, 0px))' }}
          className="fixed inset-x-0 z-30 flex justify-center px-4 pointer-events-none"
        >
          <div
            style={{ backgroundColor: 'var(--reader-surface)', borderColor: 'var(--reader-border)' }}
            className="pointer-events-auto flex items-center gap-1 rounded-full border pl-3.5 pr-1.5 py-1 shadow-lg animate-fade-in"
          >
            <button
              type="button"
              onClick={onReturnToPreviousSpot}
              style={{ color: 'var(--reader-accent)' }}
              className="min-h-[36px] text-xs font-semibold cursor-pointer"
            >
              ← Back to previous spot
            </button>
            <button
              type="button"
              onClick={onDismissReturnLocation}
              aria-label="Dismiss back button"
              style={{ color: 'var(--reader-muted)' }}
              className="flex h-8 w-8 items-center justify-center rounded-full text-xs hover:opacity-80 cursor-pointer"
            >
              ✕
            </button>
          </div>
        </div>
      )}
    </>
  );
}
