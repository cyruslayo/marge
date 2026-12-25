import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChapterNavTarget, PendingPageTarget } from './ReaderCanvas';
import { scrollBehavior } from './motion';
import type { ReaderReadingMode } from './readerPrefs';
import type { ReadingPosition } from './readingPosition';

export const PAGE_GAP_PX = 32;
/** Jumps closer together than this are one look around, with one place to come back to. */
export const SAME_LOOK_MS = 60_000;

/** The page after the book's last one, or the list of the reader's marks opened from it. */
export type EndingView = 'closed' | 'last' | 'marks';

/** Where the reader was before they jumped. */
interface ReturnLocation {
  mode: ReaderReadingMode;
  chapterIndex: number;
  blockIndex?: number;
  scrollY: number;
  page: number;
  totalPages: number;
  ending: EndingView;
  /** The reader has turned a page since, so the way back can step out of the text. */
  turnedSince: boolean;
}

interface UsePaginatedNavigationOptions {
  readingMode: ReaderReadingMode;
  activeChapterIndex: number;
  canvasEl: HTMLElement | null;
  prevChapter: ChapterNavTarget | null;
  nextChapter: ChapterNavTarget | null;
  setActiveChapterIndex: (idx: number) => void;
  markChapterRead: () => Promise<void>;
  onTurnHideChrome: () => void;
  onBeforeJump: () => void;
  /** The open chapter is the book's last, and there is a page after it. */
  hasEnding?: boolean;
  positionRef?: React.MutableRefObject<ReadingPosition | null>;
}

export function usePaginatedNavigation({
  readingMode,
  activeChapterIndex,
  canvasEl,
  prevChapter,
  nextChapter,
  setActiveChapterIndex,
  markChapterRead,
  onTurnHideChrome,
  onBeforeJump,
  hasEnding = false,
  positionRef,
}: UsePaginatedNavigationOptions) {
  const [currentPage, setCurrentPage] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [ending, setEnding] = useState<EndingView>('closed');
  const [animateTurn, setAnimateTurn] = useState(false);
  // Counts page measurements (a resize, a font change, a new chapter laid out), so a page
  // change that comes from reflow can be told apart from a turn.
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [returnLocation, setReturnLocation] = useState<ReturnLocation | null>(null);
  const lastJumpAtRef = useRef(-Infinity);

  const pendingPageTargetRef = useRef<PendingPageTarget>(null);
  // The page count belongs to the chapter it was measured in. Until the open chapter is
  // measured, `totalPages` is a placeholder (or the last chapter's count) and must not be
  // read as "on the last page".
  const [measuredChapterIndex, setMeasuredChapterIndex] = useState<number | null>(null);
  const activeChapterRef = useRef(activeChapterIndex);
  activeChapterRef.current = activeChapterIndex;
  const pendingScrollRef = useRef<{
    blockIndex?: number;
    anchorId?: string;
    scrollY?: number;
  } | null>(null);

  useEffect(() => {
    if (readingMode !== 'scroll') return;
    const target = pendingScrollRef.current;
    if (!target || !canvasEl) return;
    pendingScrollRef.current = null;
    const frame = requestAnimationFrame(() => {
      if (typeof target.scrollY === 'number') {
        window.scrollTo({ top: target.scrollY, behavior: 'auto' });
        return;
      }
      const selector = target.anchorId
        ? `[data-anchor-ids~="${CSS.escape(target.anchorId)}"]`
        : typeof target.blockIndex === 'number'
          ? `[data-block-index="${target.blockIndex}"]`
          : null;
      const el = selector ? canvasEl.querySelector<HTMLElement>(selector) : null;
      if (el) el.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
      else window.scrollTo({ top: 0, behavior: 'auto' });
    });
    return () => cancelAnimationFrame(frame);
  }, [activeChapterIndex, canvasEl, readingMode]);

  const pagesMeasured = measuredChapterIndex === activeChapterIndex;

  /** Remember this spot, unless the reader is still looking around from an earlier one. */
  const rememberSpot = useCallback(() => {
    const now = Date.now();
    const stillLooking = now - lastJumpAtRef.current < SAME_LOOK_MS;
    lastJumpAtRef.current = now;
    const position = positionRef?.current;
    const here: ReturnLocation = {
      mode: readingMode,
      chapterIndex: activeChapterIndex,
      blockIndex: position?.chapterIndex === activeChapterIndex ? position.blockIndex : undefined,
      scrollY: window.scrollY,
      page: currentPage,
      totalPages,
      ending,
      turnedSince: false,
    };
    setReturnLocation((prev) => (prev && stillLooking ? { ...prev, turnedSince: false } : here));
  }, [activeChapterIndex, currentPage, ending, positionRef, readingMode, totalPages]);

  // Back on the page they left, by whatever route: nothing to go back to.
  useEffect(() => {
    if (
      returnLocation?.mode === 'paginated' &&
      readingMode === 'paginated' &&
      pagesMeasured &&
      returnLocation.chapterIndex === activeChapterIndex &&
      returnLocation.totalPages === totalPages &&
      returnLocation.page === currentPage &&
      returnLocation.ending === ending
    ) {
      setReturnLocation(null);
    }
  }, [returnLocation, readingMode, pagesMeasured, activeChapterIndex, totalPages, currentPage, ending]);

  /** Turn past the last page. The book has been read to its end. */
  const openEnding = useCallback(() => {
    void markChapterRead().catch(() => {});
    setEnding('last');
  }, [markChapterRead]);

  const handlePageMetricsChange = useCallback(
    (measuredTotal: number, resolvedPage?: number) => {
      setTotalPages(measuredTotal);
      setMeasuredChapterIndex(activeChapterRef.current);
      setLayoutVersion((v) => v + 1);
      if (typeof resolvedPage === 'number') {
        setCurrentPage(Math.max(0, Math.min(measuredTotal - 1, resolvedPage)));
      } else {
        setCurrentPage((prev) => Math.max(0, Math.min(measuredTotal - 1, prev)));
      }
    },
    []
  );

  const handleTurnPage = useCallback(
    /** `slide` is off when the page has already been seen to turn. */
    (delta: -1 | 1, slide = true) => {
      onTurnHideChrome();
      setReturnLocation((prev) => (prev && !prev.turnedSince ? { ...prev, turnedSince: true } : prev));
      if (ending !== 'closed') {
        if (delta === -1) setEnding(ending === 'marks' ? 'last' : 'closed');
        return;
      }
      if (delta === 1) {
        if (currentPage + 1 < totalPages) {
          setAnimateTurn(slide);
          setCurrentPage((p) => Math.min(totalPages - 1, p + 1));
        } else if (nextChapter) {
          void markChapterRead();
          setAnimateTurn(false);
          pendingPageTargetRef.current = 'first';
          setActiveChapterIndex(nextChapter.chapter_index);
        } else if (hasEnding && pagesMeasured) {
          openEnding();
        }
        return;
      }
      if (currentPage > 0) {
        setAnimateTurn(slide);
        setCurrentPage((p) => Math.max(0, p - 1));
      } else if (prevChapter) {
        setAnimateTurn(false);
        pendingPageTargetRef.current = 'last';
        setActiveChapterIndex(prevChapter.chapter_index);
      }
    },
    [
      currentPage,
      totalPages,
      nextChapter,
      prevChapter,
      markChapterRead,
      setActiveChapterIndex,
      onTurnHideChrome,
      ending,
      hasEnding,
      pagesMeasured,
      openEnding,
    ]
  );

  const handleScrubPage = useCallback(
    (val: number) => {
      rememberSpot();
      setEnding('closed');
      if (readingMode === 'paginated') {
        setAnimateTurn(false);
        setCurrentPage(Math.max(0, Math.min(totalPages - 1, val)));
        return;
      }
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      window.scrollTo({ top: Math.round((val / 100) * maxScroll), behavior: 'auto' });
    },
    [readingMode, rememberSpot, totalPages]
  );

  const jumpToLocation = useCallback(
    (chapterIndex: number, blockIndex?: number, anchorId?: string, recordReturn = false) => {
      if (recordReturn) rememberSpot();
      setEnding('closed');
      onBeforeJump();

      const selector = anchorId
        ? `[data-anchor-ids~="${CSS.escape(anchorId)}"]`
        : typeof blockIndex === 'number'
          ? `[data-block-index="${blockIndex}"]`
          : null;

      if (readingMode === 'paginated') {
        setAnimateTurn(false);
        if (chapterIndex === activeChapterIndex) {
          const el = selector && canvasEl ? canvasEl.querySelector<HTMLElement>(selector) : null;
          const vpWidth = canvasEl?.parentElement?.clientWidth ?? 0;
          if (el && canvasEl && vpWidth > 0) {
            const relLeft = Math.max(0, el.getBoundingClientRect().left - canvasEl.getBoundingClientRect().left);
            const targetPage = Math.floor((relLeft + 1) / (vpWidth + PAGE_GAP_PX));
            setCurrentPage(Math.max(0, Math.min(totalPages - 1, targetPage)));
          } else {
            setCurrentPage(0);
          }
          return;
        }
        pendingPageTargetRef.current = typeof blockIndex === 'number' || anchorId ? { blockIndex, anchorId } : 'first';
        setActiveChapterIndex(chapterIndex);
        return;
      }

      if (chapterIndex === activeChapterIndex) {
        const el = selector && canvasEl ? canvasEl.querySelector<HTMLElement>(selector) : null;
        if (el) el.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
        else window.scrollTo({ top: 0, behavior: scrollBehavior() });
        return;
      }
      pendingScrollRef.current = { blockIndex, anchorId };
      setActiveChapterIndex(chapterIndex);
    },
    [activeChapterIndex, canvasEl, onBeforeJump, readingMode, rememberSpot, setActiveChapterIndex, totalPages]
  );

  /**
   * Show the page that holds a client x-coordinate in the current chapter, with the usual
   * turn animation. Unlike `jumpToLocation` it leaves sheets and the selection alone, so
   * read-aloud can turn pages under the reader without interrupting them.
   */
  const showPageAt = useCallback(
    (clientLeft: number): number | null => {
      if (readingMode !== 'paginated' || !canvasEl) return null;
      const vpWidth = canvasEl.parentElement?.clientWidth ?? 0;
      if (vpWidth <= 0) return null;
      const relLeft = Math.max(0, clientLeft - canvasEl.getBoundingClientRect().left);
      const target = Math.max(
        0,
        Math.min(totalPages - 1, Math.floor((relLeft + 1) / (vpWidth + PAGE_GAP_PX)))
      );
      if (target !== currentPage) {
        setAnimateTurn(Math.abs(target - currentPage) === 1);
        setCurrentPage(target);
      }
      return target;
    },
    [canvasEl, currentPage, readingMode, totalPages]
  );

  const returnToPreviousSpot = useCallback(() => {
    if (!returnLocation) return;
    const target = returnLocation;
    setReturnLocation(null);
    lastJumpAtRef.current = -Infinity;
    setEnding(target.ending);
    const sameChapter = target.chapterIndex === activeChapterIndex;
    // Pages and scroll offsets do not carry over between views or text sizes; the passage does.
    if (
      target.blockIndex !== undefined &&
      (target.mode !== readingMode ||
        (readingMode === 'paginated' && sameChapter && target.totalPages !== totalPages))
    ) {
      jumpToLocation(target.chapterIndex, target.blockIndex);
      setEnding(target.ending);
      return;
    }
    if (readingMode === 'paginated') {
      setAnimateTurn(false);
      if (sameChapter) {
        setCurrentPage(Math.max(0, Math.min(totalPages - 1, target.page)));
      } else {
        pendingPageTargetRef.current = {
          page: target.page,
          of: target.totalPages,
          blockIndex: target.blockIndex,
        };
        setActiveChapterIndex(target.chapterIndex);
      }
      return;
    }
    if (sameChapter) {
      window.scrollTo({ top: target.scrollY, behavior: scrollBehavior() });
    } else {
      pendingScrollRef.current = { scrollY: target.scrollY };
      setActiveChapterIndex(target.chapterIndex);
    }
  }, [
    activeChapterIndex,
    jumpToLocation,
    readingMode,
    returnLocation,
    setActiveChapterIndex,
    totalPages,
  ]);

  const dismissReturnLocation = useCallback(() => {
    setReturnLocation(null);
    lastJumpAtRef.current = -Infinity;
  }, []);

  return {
    currentPage,
    totalPages,
    /** True once the open chapter's pages have been counted. */
    pagesMeasured,
    animateTurn,
    ending,
    openEnding,
    setEnding,
    layoutVersion,
    hasReturnLocation: Boolean(returnLocation),
    turnedSinceJump: returnLocation?.turnedSince ?? false,
    pendingPageTargetRef,
    handlePageMetricsChange,
    handleTurnPage,
    handleScrubPage,
    jumpToLocation,
    showPageAt,
    returnToPreviousSpot,
    dismissReturnLocation,
  };
}
