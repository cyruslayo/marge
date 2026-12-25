// @vitest-environment happy-dom
/** Friends' notes on a chapter's first page show while the reader is on it, unless they skipped there. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';

const h = vi.hoisted(() => ({
  updateProgress: vi.fn(async (input: { high_water_block: number }) => input),
  updateReadingStats: vi.fn(async () => ({ ok: true })),
}));

// Three chapters of four blocks each.
const BLOCKS = Array.from({ length: 12 }, (_, i) => ({
  block_index: i,
  text: `Paragraph ${i}`,
  normalized_text: '',
  chapter_index: Math.floor(i / 4),
}));

vi.mock('../workers/workerClient', () => {
  const table: Record<string, unknown> = {
    ...h,
    getPosition: async () => null,
    getVisibleAnnotations: async () => [],
    readCanonicalDocument: async () => ({ cts_hash: 'b', total_blocks: 12, blocks: BLOCKS }),
  };
  const client = new Proxy(table, {
    get: (target, prop: string) => target[prop] ?? (async () => ({ ok: true })),
  });
  return { storageClient: client, mediaClient: client };
});

import { ReaderCanvas } from './ReaderCanvas';
import { DEFAULT_READER_PREFS } from './readerPrefs';
import { usePaginatedNavigation } from './usePaginatedNavigation';
import { useReaderDocument } from './useReaderDocument';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WIDTH = 300;
const STRIDE = WIDTH + 32;
const DOC = {
  cts_hash: 'b',
  opfs_cts_path: '/b',
  high_water_block: 0,
  high_water_offset: 0,
  progress_pct: null,
} as StoredDocumentWithProgress;
const noop = () => {};
let root: Root;
let container: HTMLElement;
let nav: ReturnType<typeof usePaginatedNavigation>;
let reader: ReturnType<typeof useReaderDocument>;

function Reader() {
  reader = useReaderDocument({ docMeta: DOC, canvasEl: null, readingMode: 'paginated' });
  nav = usePaginatedNavigation({
    readingMode: 'paginated',
    activeChapterIndex: reader.activeChapterIndex,
    canvasEl: null,
    prevChapter: reader.prevChapter,
    nextChapter: reader.nextChapter,
    setActiveChapterIndex: reader.setActiveChapterIndex,
    markChapterRead: reader.markChapterRead,
    onTurnHideChrome: noop,
    onBeforeJump: noop,
    positionRef: reader.positionRef,
  });
  const props = {
    loading: reader.loading,
    loadError: null,
    hasDoc: Boolean(reader.doc),
    activeChapterIndex: reader.activeChapterIndex,
    chapterBlocks: reader.chapterBlocks,
    prefs: DEFAULT_READER_PREFS,
    assetUrls: reader.assetUrls,
    annotationsById: reader.annotationsById,
    annotationsByBlock: reader.annotationsByBlock,
    activeThread: null,
    legacyBannerDismissed: true,
    hintDismissed: true,
    currentPage: nav.currentPage,
    animateTurn: false,
    keyboardEnabled: false,
    pendingPageTargetRef: nav.pendingPageTargetRef,
    wasRecentSwipe: () => false,
    onCanvasRef: noop,
    onPageMetricsChange: nav.handlePageMetricsChange,
    onAdvanceProgress: reader.advanceProgressToBlock,
    positionRef: reader.positionRef,
    onPositionChange: reader.reportPosition,
    prevChapter: reader.prevChapter,
    nextChapter: reader.nextChapter,
  } as unknown as React.ComponentProps<typeof ReaderCanvas>;
  return <ReaderCanvas {...props} />;
}

const settle = () => act(async () => new Promise<void>((r) => setTimeout(r, 350)));
const reached = () => reader.highWaterBlock;

beforeEach(async () => {
  h.updateProgress.mockClear();
  h.updateReadingStats.mockClear();
  // Two blocks to a page, so two pages to a chapter.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(WIDTH);
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(2 * STRIDE - 32);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const index = Number(this.dataset?.blockIndex ?? 0);
    const left = Math.floor((index % 4) / 2) * STRIDE;
    return { left, right: left + WIDTH, top: 0, bottom: 10, width: WIDTH, height: 10, x: left, y: 0 } as DOMRect;
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => root.render(<Reader />));
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

it('reaches the first page as soon as the book opens, without calling it progress', () => {
  expect(reached()).toBe(1);
  expect(h.updateReadingStats).toHaveBeenCalledExactlyOnceWith({ cts_hash: 'b', progress_pct: 0 });
});

it('turning into a chapter reaches its first page and no further', async () => {
  await act(async () => nav.handleTurnPage(1));
  await settle();
  expect(reached()).toBe(3);
  await act(async () => nav.handleTurnPage(1));
  await settle();
  expect(reader.activeChapterIndex).toBe(1);
  expect(reached()).toBe(5);
});

it('jumping ahead to a chapter reaches nothing until the reader reads on', async () => {
  await act(async () => nav.handleTurnPage(1));
  await settle();
  await act(async () => nav.jumpToLocation(2, undefined, undefined, true));
  await settle();
  expect(reader.activeChapterIndex).toBe(2);
  expect(nav.currentPage).toBe(0);
  expect(reached()).toBe(3);

  await act(async () => nav.returnToPreviousSpot());
  await settle();
  expect([reader.activeChapterIndex, nav.currentPage]).toEqual([0, 1]);
  expect(reached()).toBe(3);
});
