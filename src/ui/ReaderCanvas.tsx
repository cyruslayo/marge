import type React from 'react';
import { Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flattenInlineText } from '../core/contentParser';
import { partitionBlockIntervals } from '../core/intervalPartitioner';
import type { CanonicalBlock, InlineNode, TextSpan } from '../core/types';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import { type BlockNode, groupBlocks } from './blockGroups';
import { prefersReducedMotion } from './motion';
import { MarginNotes } from './MarginNotes';
import { NextChapterPull } from './NextChapterPull';
import { READ_ALOUD_BAR_RESERVE } from './ReadAloudBar';
import { sliceInlines } from './domOffsets';
import { InlineThread, RosterContext } from './InlineThread';
import {
  classifyFrontMatterChapter,
  classifyTapZone,
  computePageCount,
  CURRENT_USER_ID,
  getAuthorMeta,
  authorInk,
} from './readerHelpers';
import { LINE_HEIGHT_VALUES, READER_FONTS, type ReaderPrefs } from './readerPrefs';
import { blockPageSpan, pickRestorePosition, type ReadingPosition } from './readingPosition';
import { usePageFold } from './usePageFold';
import { usePageWheel } from './usePageWheel';
import type { EndingView } from './usePaginatedNavigation';

export interface ChapterNavTarget {
  chapter_index: number;
  title: string;
  start_block: number;
}

export interface ActiveThreadState {
  blockIndex: number;
  annotationIds: string[];
}

export interface LightboxPayload {
  src: string;
  alt: string;
  caption?: string;
}

export type PendingPageTarget =
  | 'first'
  | 'last'
  | { blockIndex?: number; anchorId?: string }
  /** A page seen before. `of` was the chapter's page count then; if it has changed, `blockIndex` is used. */
  | { page: number; of?: number; blockIndex?: number }
  | null;

const PAGE_GAP_PX = 32;
/** Wait for a page to settle before laying out the chapter beyond it. */
const NEIGHBOUR_DELAY_MS = 120;
/** More than any one page holds, so the page after a chapter's end needs only its opening. */
const OPENING_CHARS = 9000;
/** Matches scroll-mt-20 on blocks: the space the top bar covers. */
const SCROLL_TOP_OFFSET_PX = 80;

function maxScrollY(): number {
  return Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
}

interface ReaderCanvasProps {
  loading: boolean;
  loadError: string | null;
  hasDoc: boolean;
  chapterTitle?: string;
  language?: string;
  activeChapterIndex: number;
  chapterBlocks: CanonicalBlock[];
  prefs: ReaderPrefs;
  assetUrls: Record<string, string>;
  annotationsById: Map<string, VisibleAnnotation>;
  annotationsByBlock: Map<number, VisibleAnnotation[]>;
  activeThread: ActiveThreadState | null;
  hasSelection: boolean;
  isLegacyDoc: boolean;
  legacyBannerDismissed: boolean;
  currentPage: number;
  animateTurn: boolean;
  keyboardEnabled: boolean;
  pendingPageTargetRef: React.MutableRefObject<PendingPageTarget>;
  wasRecentSwipe: () => boolean;
  onCanvasRef: (el: HTMLElement | null) => void;
  onCenterTap: () => void;
  onTurnPage: (delta: -1 | 1) => void;
  /** A page has been lifted, and may still be put back. */
  onTurnStart?: () => void;
  onPageMetricsChange: (totalPages: number, resolvedPage?: number) => void;
  /**
   * The reader has reached `blockIndex`. When `openingFrom` is given they are on a chapter's
   * first page, which only counts if everything before that block has been read.
   */
  onAdvanceProgress: (blockIndex: number, openingFrom?: number) => void;
  /** `from` is the element tapped, for placing a popover beside it. */
  onToggleThread: (next: ActiveThreadState | null, from?: HTMLElement) => void;
  onJumpToLocation: (
    chapterIndex: number,
    blockIndex?: number,
    anchorId?: string,
    recordReturn?: boolean
  ) => void;
  onOpenLightbox: (img: LightboxPayload) => void;
  onOpenNote: (noteKey: string) => void;
  onDismissLegacyBanner: () => void;
  positionRef: React.MutableRefObject<ReadingPosition | null>;
  onPositionChange: (position: ReadingPosition) => void;
  prevChapter: ChapterNavTarget | null;
  nextChapter: ChapterNavTarget | null;
  /** Text of the chapters either side, shown while a turn crosses into them. */
  prevChapterBlocks?: CanonicalBlock[];
  nextChapterBlocks?: CanonicalBlock[];
  onGoToChapter: (chapter: ChapterNavTarget, finishedCurrent: boolean) => void;
  /** Keyboard annotation of a whole passage. */
  onSelectBlock: (blockIndex: number, element: HTMLElement) => void;
  pulsedBlockIndex?: number | null;
  /** The paragraph read aloud right now, given a quiet editorial tint. */
  activeReadBlockIndex?: number | null;
  /** Read-aloud's bar or the first-time tip is open: keep the bottom of the page free of text. */
  reserveBottomBar?: boolean;
  /** How wide notes can be beside the text. 0 keeps them behind their underlines. */
  marginWidth?: number;
  /** The page after the book's last one. Given only while the last chapter is open. */
  ending?: React.ReactNode;
  endingView?: EndingView;
  onOpenEnding?: () => void;
}

/** The chapter being rendered: the open one, or a neighbour shown while its page turns. */
interface ChapterContext {
  blocks: CanonicalBlock[];
  frontMatterKind: ReturnType<typeof classifyFrontMatterChapter>;
}

function chapterContext(title: string | undefined, blocks: CanonicalBlock[]): ChapterContext {
  return { blocks, frontMatterKind: classifyFrontMatterChapter(title, blocks) };
}

/** Enough of a chapter's start to fill its first page. */
function openingBlocks(blocks: CanonicalBlock[]): CanonicalBlock[] {
  let chars = 0;
  const end = blocks.findIndex((block) => {
    chars += block.text.length;
    return chars > OPENING_CHARS;
  });
  return end < 0 ? blocks : blocks.slice(0, end + 1);
}

function isTocLinkOnlyBlock(block: CanonicalBlock): boolean {
  if (!block.inlines || block.inlines.length === 0) return false;
  let hasLink = false;
  for (const node of block.inlines) {
    if (node.type === 'link') {
      hasLink = true;
    } else if (node.type === 'text' && node.text.trim() === '') {
      continue;
    } else {
      return false;
    }
  }
  return hasLink;
}

const NO_BLOCKS: CanonicalBlock[] = [];
const noop = () => {};

export function ReaderCanvas({
  loading,
  loadError,
  hasDoc,
  chapterTitle,
  language,
  activeChapterIndex,
  chapterBlocks,
  prefs,
  assetUrls,
  annotationsById,
  annotationsByBlock,
  activeThread,
  hasSelection,
  isLegacyDoc,
  legacyBannerDismissed,
  currentPage,
  animateTurn,
  keyboardEnabled,
  pendingPageTargetRef,
  wasRecentSwipe,
  onCanvasRef,
  onCenterTap,
  onTurnPage,
  onTurnStart = noop,
  onPageMetricsChange,
  onAdvanceProgress,
  onToggleThread,
  onJumpToLocation,
  onOpenLightbox,
  onOpenNote,
  onDismissLegacyBanner,
  positionRef,
  onPositionChange,
  prevChapter,
  nextChapter,
  prevChapterBlocks = NO_BLOCKS,
  nextChapterBlocks = NO_BLOCKS,
  onGoToChapter,
  onSelectBlock,
  pulsedBlockIndex = null,
  activeReadBlockIndex = null,
  reserveBottomBar = false,
  marginWidth = 0,
  ending = null,
  endingView = 'closed',
  onOpenEnding = noop,
}: ReaderCanvasProps) {
  const isPaginated = prefs.readingMode === 'paginated';
  const hasEnding = Boolean(ending) && hasDoc && !loading && !loadError;
  const endingOpen = hasEnding && endingView !== 'closed';
  const roster = useContext(RosterContext);
  // What to paint per block. A passage is filed under its first block in `annotationsByBlock`
  // (so it is counted once) but marks every block it covers.
  const marksByBlock = useMemo(() => {
    const map = new Map<number, Array<{ id: string; start: number; end: number }>>();
    for (const anns of annotationsByBlock.values()) {
      for (const ann of anns) {
        const first = {
          block_index: ann.local_block_index,
          start_offset: ann.local_start_offset,
          end_offset: ann.local_end_offset,
        };
        for (const piece of [first, ...(ann.local_continuation ?? [])]) {
          // An empty piece only says where the passage ends.
          if (piece.start_offset === piece.end_offset) continue;
          const list = map.get(piece.block_index) ?? [];
          list.push({ id: ann.id, start: piece.start_offset, end: piece.end_offset });
          map.set(piece.block_index, list);
        }
      }
    }
    return map;
  }, [annotationsByBlock]);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const [pageWidth, setPageWidth] = useState(0);
  const [layoutTick, setLayoutTick] = useState(0);
  const bumpLayout = useCallback(() => setLayoutTick((t) => t + 1), []);

  const rootRef = useRef<HTMLElement | null>(null);
  const liveSheetRef = useRef<HTMLDivElement | null>(null);
  const copyHostRef = useRef<HTMLDivElement | null>(null);
  const prevSheetRef = useRef<HTMLDivElement | null>(null);
  const nextSheetRef = useRef<HTMLDivElement | null>(null);
  const endSheetRef = useRef<HTMLDivElement | null>(null);
  const foldLayerRef = useRef<HTMLDivElement | null>(null);
  const [measuredPages, setMeasuredPages] = useState(0);
  const [measuredChapter, setMeasuredChapter] = useState<number | null>(null);
  const pagesReady =
    !loading && hasDoc && pageWidth > 0 && measuredPages > 0 && measuredChapter === activeChapterIndex;

  const { turnPage } = usePageFold({
    rootRef,
    liveSheetRef,
    articleRef,
    copyHostRef,
    prevSheetRef,
    nextSheetRef,
    endSheetRef,
    foldLayerRef,
    active: isPaginated,
    ready: pagesReady,
    canSwipe: keyboardEnabled && !hasSelection,
    chapterIndex: activeChapterIndex,
    currentPage,
    totalPages: measuredPages,
    pageWidth,
    pageGap: PAGE_GAP_PX,
    layoutTick,
    hasPrevChapter: Boolean(prevChapter),
    hasNextChapter: Boolean(nextChapter),
    hasEnding,
    endingOpen,
    endingDeep: endingView === 'marks',
    onTurnStart,
    onTurned: onTurnPage,
  });

  // Asked as focus arrives: any key press makes a control left focused by a click match too.
  const focusedByKeyboardRef = useRef(false);
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      focusedByKeyboardRef.current = e.target instanceof Element && e.target.matches(':focus-visible');
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, []);

  usePageWheel(rootRef, isPaginated, keyboardEnabled && !hasSelection, turnPage);

  // At a chapter's first or last page, lay out the chapter beyond it so the turn uncovers its
  // real page. Slightly later than the page itself, which must not wait for it.
  const atChapterEdge =
    pagesReady &&
    ((currentPage === 0 && Boolean(prevChapter)) ||
      (currentPage >= measuredPages - 1 && Boolean(nextChapter)));
  const edgeKey = `${activeChapterIndex}:${currentPage}`;
  const [settledEdge, setSettledEdge] = useState('');
  useEffect(() => {
    if (!atChapterEdge) return;
    const timer = window.setTimeout(() => setSettledEdge(edgeKey), NEIGHBOUR_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [atChapterEdge, edgeKey]);
  const showNeighbours = isPaginated && atChapterEdge && settledEdge === edgeKey;

  const setArticleRef = useCallback(
    (el: HTMLElement | null) => {
      articleRef.current = el;
      onCanvasRef(el);
    },
    [onCanvasRef]
  );

  useLayoutEffect(() => {
    if (!isPaginated) {
      setPageWidth(0);
      return;
    }
    const vp = viewportRef.current;
    if (!vp) return;

    const measureWidth = () => {
      const nextWidth = Math.floor(vp.clientWidth);
      if (nextWidth > 0) {
        setPageWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      }
      // Height changes (rotation, collapsing URL bar) alter the page count at the same width.
      bumpLayout();
    };

    measureWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measureWidth());
    ro.observe(vp);
    return () => ro.disconnect();
  }, [isPaginated, prefs.margins, prefs.fontSize, prefs.fontFamily, loading, hasDoc, bumpLayout]);

  // Web fonts swap in after first layout and change line breaks, so count pages again.
  useEffect(() => {
    if (typeof document === 'undefined' || !('fonts' in document)) return;
    const fonts: FontFaceSet | undefined = document.fonts;
    if (!fonts) return;
    let cancelled = false;
    void fonts.ready.then(() => {
      if (!cancelled) bumpLayout();
    });
    fonts.addEventListener?.('loadingdone', bumpLayout);
    return () => {
      cancelled = true;
      fonts.removeEventListener?.('loadingdone', bumpLayout);
    };
  }, [bumpLayout]);

  /** The page the saved place was last restored to. */
  const restoredPageRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (!isPaginated || pageWidth <= 0) return;
    const articleEl = articleRef.current;
    if (!articleEl) return;

    const measuredTotal = computePageCount(articleEl.scrollWidth, pageWidth, PAGE_GAP_PX);
    const pending = pendingPageTargetRef.current;
    let resolvedPage: number | undefined;
    restoredPageRef.current = null;

    if (pending !== null) {
      pendingPageTargetRef.current = null;
      if (pending === 'first') {
        resolvedPage = 0;
      } else if (pending === 'last') {
        resolvedPage = Math.max(0, measuredTotal - 1);
      } else if (
        'page' in pending &&
        (pending.of === undefined || pending.of === measuredTotal || pending.blockIndex === undefined)
      ) {
        resolvedPage = Math.max(0, Math.min(measuredTotal - 1, pending.page));
      } else {
        const anchorId = 'anchorId' in pending ? pending.anchorId : undefined;
        const selector = anchorId
          ? `[data-anchor-ids~="${CSS.escape(anchorId)}"]`
          : typeof pending.blockIndex === 'number'
            ? `[data-block-index="${pending.blockIndex}"]`
            : null;
        const targetEl = selector ? articleEl.querySelector<HTMLElement>(selector) : null;
        if (targetEl) {
          const articleRect = articleEl.getBoundingClientRect();
          const elRect = targetEl.getBoundingClientRect();
          const relLeft = Math.max(0, elRect.left - articleRect.left);
          const stride = pageWidth + PAGE_GAP_PX;
          resolvedPage = Math.max(
            0,
            Math.min(measuredTotal - 1, Math.floor((relLeft + 1) / stride))
          );
        } else {
          resolvedPage = 0;
        }
      }
    }

    const saved = positionRef.current;
    if (pending === null && saved && saved.chapterIndex === activeChapterIndex) {
      const blockEl = articleEl.querySelector(`[data-block-index="${saved.blockIndex}"]`);
      if (blockEl) {
        const [first, last] = blockPageSpan(
          blockEl.getBoundingClientRect(),
          articleEl.getBoundingClientRect().left,
          pageWidth + PAGE_GAP_PX
        );
        resolvedPage = pickRestorePosition(
          Math.floor(saved.chapterRatio * measuredTotal + 1e-6),
          first,
          Math.min(last, measuredTotal - 1)
        );
        restoredPageRef.current = resolvedPage;
      }
    }

    setMeasuredPages(measuredTotal);
    setMeasuredChapter(activeChapterIndex);
    onPageMetricsChange(measuredTotal, resolvedPage);
  }, [
    isPaginated,
    pageWidth,
    chapterBlocks,
    activeChapterIndex,
    prefs.fontFamily,
    prefs.fontSize,
    prefs.lineHeight,
    prefs.align,
    prefs.margins,
    prefs.bookIndent,
    assetUrls,
    legacyBannerDismissed,
    layoutTick,
    pendingPageTargetRef,
    onPageMetricsChange,
  ]);

  // Position the paginated column track via viewport scrollLeft so the live selectable
  // <article> never carries a GPU transform or positional shift on iOS WebKit.
  useLayoutEffect(() => {
    if (!isPaginated || pageWidth <= 0) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const targetLeft = currentPage * (pageWidth + PAGE_GAP_PX);
    if (animateTurn && !prefersReducedMotion() && typeof viewport.scrollTo === 'function') {
      viewport.scrollTo({ left: targetLeft, behavior: 'smooth' });
    } else {
      viewport.scrollLeft = targetLeft;
    }
  }, [isPaginated, currentPage, pageWidth, activeChapterIndex, layoutTick, animateTurn]);

  // Only a table or code block that overflows may take horizontal touch panning;
  // one that fits stays swipeable for annotation.
  useEffect(() => {
    const markOverflow = () => {
      articleRef.current
        ?.querySelectorAll<HTMLElement>('[data-horizontal-scroll="true"]')
        .forEach((el) => {
          el.toggleAttribute('data-overflowing', el.scrollWidth > el.clientWidth + 1);
        });
    };
    markOverflow();
    window.addEventListener('resize', markOverflow);
    return () => window.removeEventListener('resize', markOverflow);
  }, [
    isPaginated,
    loading,
    hasDoc,
    chapterBlocks,
    pageWidth,
    layoutTick,
    prefs.fontSize,
    prefs.fontFamily,
    prefs.margins,
    assetUrls,
  ]);

  useEffect(() => {
    // Until the open chapter is measured, `currentPage` still belongs to the last one.
    if (!isPaginated || !pagesReady) return;
    const articleEl = articleRef.current;
    if (!articleEl) return;

    const articleRect = articleEl.getBoundingClientRect();
    const stride = pageWidth + PAGE_GAP_PX;
    const threshold = (currentPage + 1) * stride - PAGE_GAP_PX + 2;

    let maxBlock = -1;
    articleEl.querySelectorAll<HTMLElement>('[data-block-index]').forEach((el) => {
      const relLeft = el.getBoundingClientRect().left - articleRect.left;
      if (relLeft < threshold) {
        const idx = Number(el.dataset.blockIndex);
        if (Number.isFinite(idx) && idx > maxBlock) {
          maxBlock = idx;
        }
      }
    });

    if (maxBlock >= 0) {
      // Jumping to a chapter lands on its first page, and that alone must not reveal notes.
      onAdvanceProgress(maxBlock, currentPage <= 0 ? chapterBlocks[0]?.block_index : undefined);
    }
  }, [
    isPaginated,
    pagesReady,
    currentPage,
    pageWidth,
    activeChapterIndex,
    chapterBlocks,
    onAdvanceProgress,
  ]);

  useEffect(() => {
    if (!isPaginated || pageWidth <= 0 || loading) return;
    // A frame later, so a page resolved by the layout effect above cancels a stale report.
    const frame = requestAnimationFrame(() => {
      const articleEl = articleRef.current;
      if (!articleEl || pendingPageTargetRef.current !== null) return;
      // Put here by a new measurement, not by the reader. Pages shift while pictures load, and
      // saving a passing layout would lose the place it was meant to keep.
      if (restoredPageRef.current === currentPage) return;
      restoredPageRef.current = null;
      const trackLeft = articleEl.getBoundingClientRect().left;
      const first = Array.from(
        articleEl.querySelectorAll<HTMLElement>('[data-block-index]')
      ).find(
        (el) =>
          blockPageSpan(el.getBoundingClientRect(), trackLeft, pageWidth + PAGE_GAP_PX)[1] >=
          currentPage
      );
      if (!first) return;
      onPositionChange({
        chapterIndex: activeChapterIndex,
        blockIndex: Number(first.dataset.blockIndex),
        chapterRatio:
          currentPage / computePageCount(articleEl.scrollWidth, pageWidth, PAGE_GAP_PX),
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [
    isPaginated,
    loading,
    currentPage,
    pageWidth,
    activeChapterIndex,
    chapterBlocks,
    onPositionChange,
    pendingPageTargetRef,
  ]);

  // Entering the scroll view (open, or switch from pages): return to the saved block.
  useLayoutEffect(() => {
    if (isPaginated || loading || !hasDoc) return;
    const saved = positionRef.current;
    if (!saved || saved.chapterIndex !== activeChapterIndex) return;
    const blockEl = articleRef.current?.querySelector(
      `[data-block-index="${saved.blockIndex}"]`
    );
    if (!blockEl) return;
    const rect = blockEl.getBoundingClientRect();
    const top = Math.max(0, rect.top + window.scrollY - SCROLL_TOP_OFFSET_PX);
    window.scrollTo({
      top: pickRestorePosition(saved.chapterRatio * maxScrollY(), top, top + rect.height),
      behavior: 'auto',
    });
    // Chapter changes are positioned by navigation, so they are not dependencies here.
  }, [isPaginated, loading, hasDoc]);

  useEffect(() => {
    if (isPaginated || loading || !hasDoc) return;
    let frame = 0;
    const report = () => {
      frame = 0;
      const first = Array.from(
        articleRef.current?.querySelectorAll<HTMLElement>('[data-block-index]') ?? []
      ).find((el) => el.getBoundingClientRect().bottom > SCROLL_TOP_OFFSET_PX);
      if (!first) return;
      const max = maxScrollY();
      onPositionChange({
        chapterIndex: activeChapterIndex,
        blockIndex: Number(first.dataset.blockIndex),
        chapterRatio: max > 0 ? Math.max(0, Math.min(1, window.scrollY / max)) : 1,
      });

      // Scrolling reaches blocks the same way page turns do: once a block's
      // top crosses the reading line it has been read, so ahead-of-page
      // notes there unlock.
      let reached = -1;
      articleRef.current
        ?.querySelectorAll<HTMLElement>('[data-block-index]')
        .forEach((el) => {
          if (el.getBoundingClientRect().top < SCROLL_TOP_OFFSET_PX) {
            const idx = Number(el.dataset.blockIndex);
            if (Number.isFinite(idx) && idx > reached) reached = idx;
          }
        });
      if (reached >= 0) {
        onAdvanceProgress(reached);
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(report);
    };
    schedule();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, [
    isPaginated,
    loading,
    hasDoc,
    activeChapterIndex,
    chapterBlocks,
    onPositionChange,
    onAdvanceProgress,
  ]);

  useEffect(() => {
    if (!isPaginated || !keyboardEnabled) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      // The page after the last one scrolls, so there only the back arrow turns.
      if (endingOpen && e.key !== 'ArrowLeft') return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault();
        turnPage(1);
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        turnPage(-1);
      } else if (e.key === ' ' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const control =
          target instanceof HTMLElement
            ? target.closest<HTMLElement>('button, a[href], summary, [role="button"]')
            : null;
        if (control) {
          // Space presses a control the reader has moved to. One that only kept focus after a
          // click, or that has slid away with the bars, is not what they mean.
          if (focusedByKeyboardRef.current && getComputedStyle(control).pointerEvents !== 'none') {
            return;
          }
          control.blur();
        }
        e.preventDefault();
        if (!e.repeat) turnPage(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isPaginated, keyboardEnabled, endingOpen, turnPage]);

  // The chapter's text is rendered only when the text, its notes or its style change, not on
  // every page turn, so its handlers are looked up when they are used.
  const handlersRef = useRef({
    onToggleThread,
    onOpenNote,
    onJumpToLocation,
    onOpenLightbox,
    onDismissLegacyBanner,
  });
  handlersRef.current = {
    onToggleThread,
    onOpenNote,
    onJumpToLocation,
    onOpenLightbox,
    onDismissLegacyBanner,
  };

  const fontClass = READER_FONTS.find((f) => f.id === prefs.fontFamily)?.className ?? '';

  const alignClass = prefs.align === 'justify' ? 'marge-prose-justified' : 'text-left';

  const measureClass =
    prefs.margins === 'tight'
      ? 'max-w-[70ch] px-5 sm:px-7'
      : prefs.margins === 'wide'
        ? 'max-w-[56ch] px-9 sm:px-14'
        : 'max-w-[64ch] px-7 sm:px-10';

  // ch units resolve against this element, so it must carry the reading font and size.
  const measureStyle = {
    fontSize: `${prefs.fontSize}px`,
    lineHeight: LINE_HEIGHT_VALUES[prefs.lineHeight],
  };
  const articleClass = ({ frontMatterKind }: ChapterContext) =>
    `marge-reader-canvas ${isPaginated ? 'marge-paginated-track ' : ''}${
      frontMatterKind === 'title_page'
        ? 'marge-title-page'
        : frontMatterKind === 'epigraph'
          ? 'marge-epigraph-page'
          : ''
    } ${prefs.bookIndent ? 'marge-book-indent-enabled' : ''}`;
  const openChapter = useMemo(
    () => chapterContext(chapterTitle, chapterBlocks),
    [chapterTitle, chapterBlocks]
  );
  const prevChapterTitle = prevChapter?.title;
  const nextChapterTitle = nextChapter?.title;
  const chapterBefore = useMemo(
    () =>
      showNeighbours && currentPage === 0 && prevChapterBlocks.length > 0
        ? chapterContext(prevChapterTitle, prevChapterBlocks)
        : null,
    [showNeighbours, currentPage === 0, prevChapterTitle, prevChapterBlocks]
  );
  const chapterAfter = useMemo(
    () =>
      showNeighbours && currentPage >= measuredPages - 1 && nextChapterBlocks.length > 0
        ? chapterContext(nextChapterTitle, openingBlocks(nextChapterBlocks))
        : null,
    [showNeighbours, currentPage >= measuredPages - 1, nextChapterTitle, nextChapterBlocks]
  );
  // Everything the render functions below read.
  const contentInputs = [
    isPaginated,
    prefs,
    roster,
    assetUrls,
    annotationsById,
    annotationsByBlock,
    marksByBlock,
    activeThread,
    pulsedBlockIndex,
    activeReadBlockIndex,
    isLegacyDoc,
    legacyBannerDismissed,
    marginWidth > 0,
  ];
  /* eslint-disable react-hooks/exhaustive-deps */
  const openContent = useMemo(() => bannersAndBlocks(openChapter), [openChapter, ...contentInputs]);
  const contentBefore = useMemo(
    () => chapterBefore && bannersAndBlocks(chapterBefore),
    [chapterBefore, ...contentInputs]
  );
  const contentAfter = useMemo(
    () => chapterAfter && bannersAndBlocks(chapterAfter),
    [chapterAfter, ...contentInputs]
  );
  /* eslint-enable react-hooks/exhaustive-deps */

  function handleCanvasClick(e: React.MouseEvent<HTMLElement>) {
    if (hasSelection || wasRecentSwipe()) return;
    if (
      e.target instanceof Element &&
      e.target.closest(
        'button, a, img, figure, [role="button"], [data-interactive="true"], [data-annotation-span="true"]'
      )
    ) {
      return;
    }
    if (window.getSelection()?.toString()) return;

    if (isPaginated) {
      const zone = classifyTapZone(e.clientX, window.innerWidth);
      if (zone === 'prev') {
        turnPage(-1);
        return;
      }
      if (zone === 'next') {
        turnPage(1);
        return;
      }
    }
    onCenterTap();
  }

  function toggleThread(blockIndex: number, annotationIds: string[], from: HTMLElement) {
    const isOpen =
      activeThread?.blockIndex === blockIndex &&
      activeThread.annotationIds.join(',') === annotationIds.join(',');
    handlersRef.current.onToggleThread(isOpen ? null : { blockIndex, annotationIds }, from);
  }

  /** Keyboard and screen-reader entry to a block's annotations; keeps the prose unbroken. */
  function renderThreadTrigger(block: CanonicalBlock) {
    const anns = annotationsByBlock.get(block.block_index);
    if (!anns?.length) return null;
    const count = anns.length;
    return (
      <button
        type="button"
        data-cts-skip="true"
        data-interactive="true"
        aria-expanded={anns.some((a) => activeThread?.annotationIds.includes(a.id))}
        onClick={(e) => {
          e.stopPropagation();
          toggleThread(
            block.block_index,
            anns.map((a) => a.id),
            e.currentTarget
          );
        }}
        className="marge-thread-trigger"
      >
        {`Open ${count} margin ${count === 1 ? 'note' : 'notes'}`}
      </button>
    );
  }

  /** Focusing something on another page must turn to it rather than scroll the viewport. */
  function handleTrackFocus(e: React.FocusEvent<HTMLElement>) {
    const articleEl = articleRef.current;
    const viewport = viewportRef.current;
    if (!articleEl || !viewport || pageWidth <= 0) return;
    viewport.scrollLeft = currentPage * (pageWidth + PAGE_GAP_PX);
    // Pointer focus is already on screen; only keyboard focus may need a page turn.
    if (e.target === articleEl || !e.target.matches(':focus-visible')) return;
    const relLeft =
      e.target.getBoundingClientRect().left - articleEl.getBoundingClientRect().left;
    const page = Math.max(0, Math.floor((relLeft + 1) / (pageWidth + PAGE_GAP_PX)));
    if (page !== currentPage) {
      onPageMetricsChange(
        computePageCount(articleEl.scrollWidth, pageWidth, PAGE_GAP_PX),
        page
      );
    }
  }

  /** Up/Down choose a passage; Enter opens the annotation menu for it. */
  function handleArticleKeyDown(e: React.KeyboardEvent<HTMLElement>) {
    const articleEl = articleRef.current;
    if (!articleEl) return;
    const passages = Array.from(
      articleEl.querySelectorAll<HTMLElement>('[data-block-index]:not(hr):not(figure)')
    );
    const focused = passages.indexOf(e.target as HTMLElement);
    if (focused < 0 && e.target !== articleEl) return;

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const wanted =
        focused >= 0
          ? focused + (e.key === 'ArrowDown' ? 1 : -1)
          : passages.findIndex(
              (p) => Number(p.dataset.blockIndex) === positionRef.current?.blockIndex
            );
      const next = passages[Math.max(0, Math.min(passages.length - 1, wanted))];
      if (!next) return;
      next.tabIndex = -1;
      next.focus({ preventScroll: isPaginated });
    } else if (e.key === 'Enter' && focused >= 0) {
      e.preventDefault();
      onSelectBlock(Number(passages[focused].dataset.blockIndex), passages[focused]);
    }
  }

  function renderAnnotatedTextSlice(
    text: string,
    startPos: number,
    blockIndex: number,
    spans: TextSpan[],
    keyPrefix: string
  ): React.ReactNode {
    if (!text) return null;
    if (spans.length === 0) return text;

    const endPos = startPos + text.length;
    const parts: React.ReactNode[] = [];
    let partIdx = 0;

    for (const span of spans) {
      if (span.end <= startPos) continue;
      if (span.start >= endPos) break;
      const overlapStart = Math.max(startPos, span.start);
      const overlapEnd = Math.min(endPos, span.end);
      if (overlapStart >= overlapEnd) continue;

      const slice = text.slice(overlapStart - startPos, overlapEnd - startPos);
      if (span.annotation_ids.length === 0) {
        parts.push(<span key={`${keyPrefix}-${partIdx++}`}>{slice}</span>);
      } else {
        // Anything with a body is a thread, not a plain highlight.
        const anns = span.annotation_ids
          .map((id) => annotationsById.get(id))
          .filter((a): a is VisibleAnnotation => Boolean(a));
        const threaded = anns.find((a) => a.type !== 'highlight');
        const author = getAuthorMeta(threaded?.author_id ?? CURRENT_USER_ID, roster);
        const isMulti = span.annotation_ids.length > 1;
        const isSelected = span.annotation_ids.some((id) =>
          activeThread?.annotationIds.includes(id)
        );
        const ink = anns.find(
          (a) => (a.type === 'highlight' || a.type === 'scribble') && a.highlight_color
        )?.highlight_color;

        parts.push(
          <mark
            key={`${keyPrefix}-${partIdx++}`}
            data-annotation-span="true"
            data-annotation-ids={span.annotation_ids.join(' ')}
            data-threaded={threaded ? 'true' : undefined}
            data-active={isSelected ? 'true' : undefined}
            data-highlight-color={ink ?? 'amber'}
            onClick={(e) => {
              e.stopPropagation();
              toggleThread(blockIndex, span.annotation_ids, e.currentTarget);
            }}
            style={
              threaded
                ? {
                    ...({ '--author': authorInk(author) } as React.CSSProperties),
                    textDecorationColor: author.underlineColor,
                    textDecorationStyle: isMulti ? 'double' : 'solid',
                  }
                : undefined
            }
            className="marge-mark"
          >
            {slice}
          </mark>
        );
      }
    }

    return parts.length === 1 ? parts[0] : parts;
  }

  function renderInlinesWithSpans(
    nodes: InlineNode[],
    blockIndex: number,
    spans: TextSpan[],
    cursor: { pos: number },
    keyPrefix: string
  ): React.ReactNode {
    return nodes.map((node, i) => {
      const k = `${keyPrefix}-${i}`;
      switch (node.type) {
        case 'text': {
          const start = cursor.pos;
          cursor.pos += node.text.length;
          return (
            <span key={k}>
              {renderAnnotatedTextSlice(node.text, start, blockIndex, spans, k)}
            </span>
          );
        }
        case 'code': {
          const start = cursor.pos;
          cursor.pos += node.text.length;
          return (
            <code
              key={k}
              style={{ backgroundColor: 'var(--reader-surface)' }}
              className="rounded px-1 py-0.5 font-mono text-[0.86em]"
            >
              {renderAnnotatedTextSlice(node.text, start, blockIndex, spans, k)}
            </code>
          );
        }
        case 'br': {
          cursor.pos += 1;
          return <br key={k} />;
        }
        case 'em':
        case 'strong':
        case 'sup':
        case 'sub':
        case 'u':
        case 's': {
          const Tag = node.type;
          return (
            <Tag key={k}>
              {renderInlinesWithSpans(node.children, blockIndex, spans, cursor, k)}
            </Tag>
          );
        }
        case 'small_caps':
        case 'span':
          return (
            <span
              key={k}
              lang={node.type === 'span' ? node.lang : undefined}
              className={node.type === 'small_caps' ? 'marge-small-caps' : undefined}
            >
              {renderInlinesWithSpans(node.children, blockIndex, spans, cursor, k)}
            </span>
          );
        case 'link': {
          const inner = renderInlinesWithSpans(
            node.children,
            blockIndex,
            spans,
            cursor,
            k
          );
          if (node.note_key) {
            return (
              <a
                key={k}
                href={node.href}
                role="doc-noteref"
                data-interactive="true"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  handlersRef.current.onOpenNote(node.note_key!);
                }}
                className="marge-internal-link hover:opacity-80"
              >
                {inner}
              </a>
            );
          }
          if (node.target_chapter !== undefined) {
            return (
              <a
                key={k}
                href={`#${node.target_anchor ?? ''}`}
                data-interactive="true"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  handlersRef.current.onJumpToLocation(
                    node.target_chapter!,
                    node.target_block,
                    node.target_anchor,
                    true
                  );
                }}
                className="marge-internal-link hover:opacity-80"
              >
                {inner}
              </a>
            );
          }
          if (/^(https?:|mailto:)/i.test(node.href)) {
            return (
              <a
                key={k}
                href={node.href}
                target="_blank"
                rel="noopener noreferrer"
                data-interactive="true"
                className="marge-internal-link hover:opacity-80"
              >
                {inner}
              </a>
            );
          }
          return <span key={k}>{inner}</span>;
        }
      }
    });
  }

  function blockSpans(block: CanonicalBlock): TextSpan[] {
    const marks = marksByBlock.get(block.block_index);
    return marks ? partitionBlockIntervals(block.text, marks) : [];
  }

  function renderBlockContent(block: CanonicalBlock) {
    const spans = blockSpans(block);

    if (block.inlines && block.inlines.length > 0) {
      return renderInlinesWithSpans(
        block.inlines,
        block.block_index,
        spans,
        { pos: 0 },
        `b${block.block_index}`
      );
    }

    if (spans.length === 0) {
      return block.text;
    }

    return renderAnnotatedTextSlice(
      block.text,
      0,
      block.block_index,
      spans,
      `b${block.block_index}`
    );
  }

  function renderTable(block: CanonicalBlock, pulse: string) {
    const { headers, rows } = block.table!;
    const spans = blockSpans(block);
    // Cells are joined by a tab and rows by a newline in block.text.
    let offset = 0;
    const renderRows = (section: typeof rows, prefix: string) =>
      section.map((row, r) => (
        <tr key={r}>
          {row.map((cell, c) => {
            const start = offset;
            offset += flattenInlineText(cell.inlines).length + 1;
            const Cell = cell.header ? 'th' : 'td';
            return (
              <Cell key={c} colSpan={cell.colspan} rowSpan={cell.rowspan} data-cts-start={start}>
                {renderInlinesWithSpans(
                  cell.inlines,
                  block.block_index,
                  spans,
                  { pos: start },
                  `b${block.block_index}-${prefix}${r}-${c}`
                )}
              </Cell>
            );
          })}
        </tr>
      ));
    const head = headers.length > 0 ? <thead>{renderRows(headers, 'h')}</thead> : null;
    const body = <tbody>{renderRows(rows, 'r')}</tbody>;

    return (
      <div
        data-block-index={block.block_index}
        data-chapter-index={block.chapter_index}
        data-anchor-ids={block.anchor_ids?.join(' ')}
        lang={block.lang}
        data-horizontal-scroll="true"
        className={`marge-table-wrap scroll-mt-20${pulse}`}
      >
        <table className="marge-table marge-tabular">
          {head}
          {body}
        </table>
        {renderThreadTrigger(block)}
      </div>
    );
  }

  function renderNode(node: BlockNode, chapter: ChapterContext): React.ReactNode {
    const { frontMatterKind } = chapter;
    if (node.type === 'list') {
      const Tag = node.ordered ? 'ol' : 'ul';
      return (
        <Tag key={node.key} start={node.start} className="marge-list">
          {node.items.map((item) => (
            <li key={item.key} value={node.ordered ? item.value : undefined}>
              {item.children.map((child) => renderNode(child, chapter))}
            </li>
          ))}
        </Tag>
      );
    }

    if (node.type === 'quote') {
      return (
        <blockquote
          key={node.key}
          style={{ borderColor: frontMatterKind ? 'transparent' : 'var(--reader-accent)' }}
          className={`marge-prose marge-blockquote my-6 italic ${
            frontMatterKind ? 'text-center px-4' : 'marge-quote border-l-2 py-0.5 pl-4'
          }`}
        >
          {node.children.map((child) => renderNode(child, chapter))}
        </blockquote>
      );
    }

    const { block, index } = node;
    const threadAnnotations =
      !isPaginated && marginWidth === 0 && activeThread?.blockIndex === block.block_index
        ? activeThread.annotationIds
            .map((id) => annotationsById.get(id))
            .filter((a): a is VisibleAnnotation => Boolean(a))
        : [];

    return (
      <Fragment key={block.block_index}>
        {renderSemanticBlock(
          block,
          index,
          index === 0,
          pulsedBlockIndex === block.block_index,
          chapter
        )}
        {threadAnnotations.length > 0 && (
          <InlineThread annotations={threadAnnotations} onClose={() => handlersRef.current.onToggleThread(null)} />
        )}
      </Fragment>
    );
  }

  function renderSemanticBlock(
    block: CanonicalBlock,
    idx: number,
    isNewChapter: boolean,
    isPulsed: boolean,
    { blocks, frontMatterKind }: ChapterContext
  ) {
    const kind = block.kind;
    const pulse = `${isPulsed ? ' marge-host-focus-pulse rounded-lg' : ''}${
      activeReadBlockIndex === block.block_index ? ' marge-read-aloud-active' : ''
    }`;
    const anchorAttr = block.anchor_ids?.join(' ');

    if (kind === 'image' && block.image) {
      const src = assetUrls[block.image.asset_id];
      const w = block.image.width;
      const h = block.image.height;
      return (
        <figure
          data-block-index={block.block_index}
          data-chapter-index={block.chapter_index}
          data-anchor-ids={anchorAttr}
          data-interactive="true"
          lang={block.lang}
          className={`scroll-mt-20 my-6 flex flex-col items-center${pulse}`}
        >
          <button
            type="button"
            disabled={!src}
            onClick={(e) => {
              e.stopPropagation();
              if (src) {
                handlersRef.current.onOpenLightbox({
                  src,
                  alt: block.image!.alt,
                  caption: block.image!.caption,
                });
              }
            }}
            className="w-full overflow-hidden rounded-xl transition-transform duration-150 active:scale-[0.99] cursor-zoom-in"
          >
            {src ? (
              <img
                src={src}
                alt={block.image.alt}
                width={w}
                height={h}
                loading="lazy"
                decoding="async"
                onLoad={bumpLayout}
                style={{ aspectRatio: w && h ? `${w} / ${h}` : undefined }}
                className={`mx-auto ${isPaginated ? 'max-h-[58dvh]' : 'max-h-[65dvh]'} w-auto max-w-full rounded-xl object-contain ${
                  prefs.theme === 'night'
                    ? 'brightness-90 contrast-105'
                    : 'mix-blend-multiply'
                }`}
              />
            ) : (
              <div
                style={{
                  aspectRatio: w && h ? `${w} / ${h}` : '4 / 3',
                  backgroundColor: 'var(--reader-surface)',
                  borderColor: 'var(--reader-border)',
                }}
                className="mx-auto flex max-h-[45dvh] w-full items-center justify-center rounded-xl border text-xs opacity-60"
              >
                Loading image...
              </div>
            )}
          </button>
          {block.image.caption && (
            <figcaption
              style={{ color: 'var(--reader-muted)' }}
              className="mt-2 max-w-[28em] text-center text-[0.78em] italic leading-relaxed"
            >
              {block.image.caption}
            </figcaption>
          )}
        </figure>
      );
    }

    if (kind === 'scene_break') {
      return (
        <hr
          data-block-index={block.block_index}
          data-chapter-index={block.chapter_index}
          data-anchor-ids={anchorAttr}
          className={`marge-scene-break${pulse}`}
        />
      );
    }

    const isLegacyHeading =
      !kind && (idx === 0 || isNewChapter || /^Chapter\b/i.test(block.text));

    if (kind === 'heading' || isLegacyHeading) {
      const level = block.heading_level ?? 1;
      const content = renderBlockContent(block);

      if (level === 1) {
        // Later level-1 headings in the same chapter keep the look but not the rank.
        const firstTitle = blocks.find(
          (b) => (!b.kind || b.kind === 'heading') && (b.heading_level ?? 1) === 1
        );
        const Title = block === firstTitle ? 'h1' : 'h2';
        const chapterMatch = block.text.match(
          /^((?:Chapter|Part)\s+[IVXLCDM\d]+)(\s*[:—-]\s*)(.+)$/i
        );
        const spans = chapterMatch ? blockSpans(block) : [];
        const renderRange = (from: number, to: number) =>
          renderInlinesWithSpans(
            sliceInlines(block.inlines ?? [{ type: 'text', text: block.text }], from, to),
            block.block_index,
            spans,
            { pos: from },
            `b${block.block_index}-${from}`
          );
        const labelEnd = chapterMatch?.[1].length ?? 0;
        const titleStart = labelEnd + (chapterMatch?.[2].length ?? 0);

        return (
          <header
            data-block-index={block.block_index}
            data-chapter-index={block.chapter_index}
            data-anchor-ids={anchorAttr}
            className={`scroll-mt-20 pt-6 pb-7 text-center sm:pt-10 sm:pb-9${pulse}`}
          >
            <Title className="marge-heading text-[1.75em] font-semibold leading-tight tracking-tight">
              {chapterMatch ? (
                <>
                  <span className="marge-chapter-label">{renderRange(0, labelEnd)}</span>
                  {/* Kept in the DOM so offsets match block.text exactly. */}
                  <span className="sr-only">{renderRange(labelEnd, titleStart)}</span>
                  {renderRange(titleStart, block.text.length)}
                </>
              ) : (
                content
              )}
            </Title>
            {renderThreadTrigger(block)}
            <div
              aria-hidden="true"
              style={{ backgroundColor: 'var(--reader-border)' }}
              className="mx-auto mt-6 h-px w-12"
            />
          </header>
        );
      }

      if (level === 2) {
        return (
          <h2
            data-block-index={block.block_index}
            data-chapter-index={block.chapter_index}
            data-anchor-ids={anchorAttr}
            className={`marge-heading scroll-mt-20 mt-8 mb-3 text-[1.28em] font-semibold leading-snug tracking-tight${pulse}`}
          >
            {content}
            {renderThreadTrigger(block)}
          </h2>
        );
      }

      return (
        <h3
          data-block-index={block.block_index}
          data-chapter-index={block.chapter_index}
          data-anchor-ids={anchorAttr}
          className={`marge-heading scroll-mt-20 mt-6 mb-2 text-[1.1em] font-semibold leading-snug${pulse}`}
        >
          {content}
          {renderThreadTrigger(block)}
        </h3>
      );
    }

    if (kind === 'table' && block.table) {
      return renderTable(block, pulse);
    }

    if (kind === 'blockquote' && block.quote) {
      const quoteProps = {
        'data-block-index': block.block_index,
        'data-chapter-index': block.chapter_index,
        'data-anchor-ids': anchorAttr,
        lang: block.lang,
      };
      return block.quote.attribution ? (
        <footer {...quoteProps} className={`marge-attribution scroll-mt-20${pulse}`}>
          <cite>{renderBlockContent(block)}</cite>
          {renderThreadTrigger(block)}
        </footer>
      ) : (
        <p {...quoteProps} className={`marge-quote-p scroll-mt-20 whitespace-pre-line${pulse}`}>
          {renderBlockContent(block)}
          {renderThreadTrigger(block)}
        </p>
      );
    }

    // Books imported before quote grouping: one blockquote element per block.
    if (kind === 'blockquote') {
      return (
        <blockquote
          data-block-index={block.block_index}
          data-chapter-index={block.chapter_index}
          data-anchor-ids={anchorAttr}
          style={{ borderColor: frontMatterKind ? 'transparent' : 'var(--reader-accent)' }}
          className={`marge-prose scroll-mt-20 my-6 italic whitespace-pre-line ${
            frontMatterKind ? 'text-center px-4' : 'marge-quote border-l-2 py-0.5 pl-4'
          }${pulse}`}
        >
          {renderBlockContent(block)}
          {renderThreadTrigger(block)}
        </blockquote>
      );
    }

    if (kind === 'list_item') {
      return (
        <p
          data-block-index={block.block_index}
          data-chapter-index={block.chapter_index}
          data-anchor-ids={anchorAttr}
          lang={block.lang}
          className={`marge-prose scroll-mt-20 ${alignClass} whitespace-pre-line${pulse}`}
        >
          {renderBlockContent(block)}
          {renderThreadTrigger(block)}
        </p>
      );
    }

    if (kind === 'pre') {
      return (
        <pre
          data-horizontal-scroll="true"
          data-block-index={block.block_index}
          data-chapter-index={block.chapter_index}
          data-anchor-ids={anchorAttr}
          style={{
            backgroundColor: 'var(--reader-surface)',
            borderColor: 'var(--reader-border)',
          }}
          className={`scroll-mt-20 my-5 overflow-x-auto rounded-lg border p-3.5 font-mono text-[0.8em]${pulse}`}
        >
          {renderBlockContent(block)}
          {renderThreadTrigger(block)}
        </pre>
      );
    }

    if (frontMatterKind !== null) {
      const isEpigraph = frontMatterKind === 'epigraph';
      // A short line after the quotation is its source ("MAXIM GORKY").
      const isAttribution = isEpigraph && idx > 0 && block.text.trim().length <= 60;
      return (
        <p
          data-block-index={block.block_index}
          data-chapter-index={block.chapter_index}
          data-anchor-ids={anchorAttr}
          style={isAttribution ? { color: 'var(--reader-muted)' } : undefined}
          className={`marge-prose scroll-mt-20 text-center whitespace-pre-line ${
            isEpigraph
              ? isAttribution
                ? 'marge-epigraph-attribution text-[0.8em] tracking-wide'
                : `${idx === 0 ? 'mt-16' : 'mt-4'} italic text-[1.04em] leading-relaxed`
              : idx === 0
                ? 'mt-16 text-[1.1em] font-medium tracking-wide'
                : 'mt-4 text-[0.8em]'
          }${pulse}`}
        >
          {renderBlockContent(block)}
          {renderThreadTrigger(block)}
        </p>
      );
    }

    if (isTocLinkOnlyBlock(block)) {
      return (
        <p
          data-block-index={block.block_index}
          data-chapter-index={block.chapter_index}
          data-anchor-ids={anchorAttr}
          className={`marge-prose scroll-mt-20 mt-2.5 text-left${pulse}`}
        >
          {renderBlockContent(block)}
          {renderThreadTrigger(block)}
        </p>
      );
    }

    return (
      <p
        data-block-index={block.block_index}
        data-chapter-index={block.chapter_index}
        data-anchor-ids={anchorAttr}
        className={`marge-prose marge-body-p scroll-mt-20 ${alignClass} whitespace-pre-line${pulse}`}
      >
        {renderBlockContent(block)}
        {renderThreadTrigger(block)}
      </p>
    );
  }

  const chapterControls = (placement: 'top' | 'bottom') => {
    const endsBook = placement === 'bottom' && !nextChapter && hasEnding;
    if (!prevChapter && !nextChapter && !endsBook) return null;
    const link = (chapter: ChapterNavTarget, label: string, finished: boolean) => (
      <button
        type="button"
        title={chapter.title}
        onClick={() => onGoToChapter(chapter, finished)}
        className="marge-muted min-h-[44px] px-2 hover:opacity-80 cursor-pointer"
      >
        {label}
      </button>
    );
    return (
      <nav
        aria-label={`Chapter navigation, ${placement}`}
        className="flex justify-between gap-3 font-sans text-xs font-medium"
      >
        {prevChapter ? link(prevChapter, '← Previous chapter', false) : <span />}
        {nextChapter ? (
          // Only the control below the text means the chapter was read.
          link(nextChapter, 'Next chapter →', placement === 'bottom')
        ) : endsBook ? (
          <button
            type="button"
            onClick={onOpenEnding}
            className="marge-muted min-h-[44px] px-2 hover:opacity-80 cursor-pointer"
          >
            The last page →
          </button>
        ) : (
          <span />
        )}
      </nav>
    );
  };

  function bannersAndBlocks(chapter: ChapterContext) {
    return (
    <>
      {isLegacyDoc && !legacyBannerDismissed && (
        <div
          data-interactive="true"
          style={{
            backgroundColor: 'var(--reader-surface)',
            borderColor: 'var(--reader-accent)',
            color: 'var(--reader-text)',
          }}
          className="mb-4 flex items-center justify-between gap-2 rounded-2xl border pl-3.5 pr-1.5 py-2 text-xs leading-snug"
        >
          <span>
            This book was imported with an older format. Re-import the EPUB on the
            Shelf to enable embedded images, rich formatting, and active Table of
            Contents links.
          </span>
          <button
            type="button"
            onClick={() => handlersRef.current.onDismissLegacyBanner()}
            aria-label="Dismiss format notice"
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl opacity-70 hover:opacity-100 active:scale-95 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {groupBlocks(chapter.blocks).map((node) => renderNode(node, chapter))}
    </>
  );
  }

  /** Blank paper at the edge turns back, and the middle brings up the bars, as on any page. */
  function handleEndingClick(e: React.MouseEvent<HTMLElement>) {
    if (e.target instanceof Element && e.target.closest('button, a, label, textarea, summary, details, [role="dialog"]')) return;
    if (window.getSelection()?.toString()) return;
    if (isPaginated && classifyTapZone(e.clientX, window.innerWidth) === 'prev') turnPage(-1);
    else onCenterTap();
  }

  const marginNotes = marginWidth > 0 && !endingOpen && hasDoc && !loading && !loadError && (
    <MarginNotes
      articleRef={articleRef}
      viewportRef={viewportRef}
      isPaginated={isPaginated}
      currentPage={currentPage}
      stride={pageWidth + PAGE_GAP_PX}
      layoutTick={layoutTick}
      width={marginWidth}
      prefs={prefs}
      annotationsByBlock={annotationsByBlock}
      activeThread={activeThread}
      onToggleThread={onToggleThread}
    />
  );

  if (isPaginated) {
    const sheetStyle = {
      paddingTop: 'calc(env(safe-area-inset-top, 0px) + 34px)',
      // Pages reflow above that bar while it is open, so no line sits under it.
      paddingBottom: reserveBottomBar
        ? `calc(env(safe-area-inset-bottom, 0px) + 34px + ${READ_ALOUD_BAR_RESERVE})`
        : 'calc(env(safe-area-inset-bottom, 0px) + 34px)',
    };
    // The padding keeps prose clear of the running header and footer; the page height is
    // measured from the box inside it.
    const pageClass = `mx-auto flex-1 min-h-0 w-full pt-6 pb-5 ${fontClass} ${measureClass}`;
    const trackStyle = {
      columnWidth: pageWidth > 0 ? `${pageWidth}px` : undefined,
      columnGap: `${PAGE_GAP_PX}px`,
      width: pageWidth > 0 ? `${pageWidth}px` : '100%',
    };
    /** The chapter beyond this one, laid out exactly as it will be once it opens. */
    const neighbourSheet = (
      ref: React.RefObject<HTMLDivElement | null>,
      chapter: ChapterContext,
      content: React.ReactNode
    ) => {
      return (
        <div
          key={chapter.blocks[0].chapter_index}
          ref={ref}
          aria-hidden="true"
          inert
          className="marge-page-sheet marge-page-sheet-spare"
          style={sheetStyle}
        >
          <div className={pageClass} style={measureStyle}>
            <div className="relative h-full w-full overflow-hidden">
              <article lang={language || undefined} style={trackStyle} className={articleClass(chapter)}>
                {content}
              </article>
            </div>
          </div>
        </div>
      );
    };
    return (
      <main
        ref={rootRef}
        data-margins={marginWidth > 0 ? 'true' : undefined}
        className="marge-pages relative h-dvh w-full overflow-hidden"
      >
        <div ref={liveSheetRef} inert={endingOpen} className="marge-page-sheet" style={sheetStyle}>
        {loading && (
          <p
            style={{ color: 'var(--reader-muted)' }}
            className="m-auto py-12 text-center text-sm"
          >
            Opening book from local storage...
          </p>
        )}

        {loadError && (
          <div className="mx-auto my-8 max-w-md rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
            {loadError}
          </div>
        )}

        {!loading && !loadError && hasDoc && (
          <div
            data-measure="true"
            style={measureStyle}
            // Taps are handled here: on later pages the translated article box is off screen,
            // and a tap in the margins should still turn the page.
            onClick={handleCanvasClick}
            className={pageClass}
          >
            <div
              ref={viewportRef}
              className="relative h-full w-full overflow-hidden overscroll-x-none"
            >
              <article
                ref={setArticleRef}
                onFocus={handleTrackFocus}
                onKeyDown={handleArticleKeyDown}
                tabIndex={0}
                aria-label="Book text. Up and down arrows choose a passage, Enter annotates it."
                lang={language || undefined}
                style={trackStyle}
                className={articleClass(openChapter)}
              >
                {openContent}
              </article>
            </div>
          </div>
        )}
        </div>

        <div
          ref={copyHostRef}
          aria-hidden="true"
          inert
          className="marge-page-sheet marge-page-sheet-spare"
        />
        {chapterBefore && neighbourSheet(prevSheetRef, chapterBefore, contentBefore)}
        {chapterAfter && neighbourSheet(nextSheetRef, chapterAfter, contentAfter)}
        {/* What lies under the last page of the book: plain paper. */}
        <div aria-hidden="true" className="marge-page-sheet marge-page-sheet-spare" />
        {hasEnding && (
          <div
            ref={endSheetRef}
            data-ending={endingView}
            aria-hidden={!endingOpen}
            inert={!endingOpen}
            onClick={handleEndingClick}
            className={`marge-page-sheet ${endingOpen ? '' : 'marge-page-sheet-spare'}`}
          >
            {ending}
          </div>
        )}

        {marginNotes}

        <div ref={foldLayerRef} aria-hidden="true" className="marge-fold">
          <div className="marge-fold-cast">
            <div />
          </div>
          <div className="marge-fold-reveal" />
          <div className="marge-fold-flap">
            <div />
          </div>
        </div>
      </main>
    );
  }

  return (
    <>
    <main
      inert={endingOpen}
      data-measure="true"
      data-margins={marginWidth > 0 ? 'true' : undefined}
      style={{
        ...measureStyle,
        // Keep the first and last lines clear of the quiet running header and footer.
        paddingTop: 'calc(env(safe-area-inset-top, 0px) + 5rem)',
        paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 9rem)',
      }}
      className={`relative mx-auto ${fontClass} ${measureClass}`}
    >
      {marginNotes}
      {loading && (
        <p
          style={{ color: 'var(--reader-muted)' }}
          className="py-12 text-center text-sm"
        >
          Opening book from local storage...
        </p>
      )}

      {loadError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
          {loadError}
        </div>
      )}

      {!loading && !loadError && hasDoc && chapterControls('top')}

      {!loading && !loadError && hasDoc && (
        <article
          ref={setArticleRef}
          onClick={handleCanvasClick}
          onKeyDown={handleArticleKeyDown}
          tabIndex={0}
          aria-label="Book text. Up and down arrows choose a passage, Enter annotates it."
          lang={language || undefined}
          className={articleClass(openChapter)}
        >
          {openContent}
        </article>
      )}

      {!loading && !loadError && hasDoc && (
        <div className="mt-10">
          {chapterControls('bottom')}
          {nextChapter && (
            // Unkeyed: it must remember the scroll that opened this chapter, or the rest of
            // that scroll would open the next one too.
            <NextChapterPull
              title={nextChapter.title}
              enabled={keyboardEnabled && !hasSelection}
              onAdvance={() => onGoToChapter(nextChapter, true)}
            />
          )}
          {!nextChapter && hasEnding && (
            <NextChapterPull
              title="the last page"
              enabled={keyboardEnabled && !hasSelection && !endingOpen}
              onAdvance={onOpenEnding}
            />
          )}
        </div>
      )}
    </main>
    {endingOpen && (
      <div data-ending={endingView} onClick={handleEndingClick} className="marge-ending-over">
        {ending}
      </div>
    )}
    </>
  );
}
