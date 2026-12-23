// @vitest-environment happy-dom
/** Opening a book must not move the saved place, even while pictures change the page count. */
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ReaderCanvas } from './ReaderCanvas';
import { DEFAULT_READER_PREFS } from './readerPrefs';
import type { ReadingPosition } from './readingPosition';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MAP = new Map();
const WIDTH = 300;
const STRIDE = WIDTH + 32;
/** Pages the chapter fills, and the pages its long third paragraph covers. */
let layout = { total: 7, first: 3, last: 4 };

afterEach(() => vi.restoreAllMocks());

const rect = (left: number, right: number) =>
  ({ left, right, top: 0, bottom: 10, width: right - left, height: 10, x: left, y: 0 }) as DOMRect;

it('keeps the saved page through a passing layout, and saves the next real page turn', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(WIDTH);
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(
    () => layout.total * STRIDE - 32
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    const index = this.dataset?.blockIndex;
    if (index === '2') return rect(layout.first * STRIDE, layout.last * STRIDE + WIDTH);
    if (index === '3') return rect(5 * STRIDE, 5 * STRIDE + WIDTH);
    return rect(0, WIDTH);
  });

  const saved: ReadingPosition = { chapterIndex: 0, blockIndex: 2, chapterRatio: 4 / 8 };
  const positionRef = { current: saved as ReadingPosition | null };
  const reports: ReadingPosition[] = [];
  const pendingPageTargetRef = { current: null };
  let page = -1;
  let turn: (n: number) => void = () => {};
  const blocks = [0, 1, 2, 3].map((i) => ({
    block_index: i,
    text: `Paragraph ${i}`,
    normalized_text: '',
    chapter_index: 0,
  }));
  const noop = () => {};
  const onPosition = (next: ReadingPosition) => {
    reports.push(next);
    positionRef.current = next;
  };

  function Harness({ assets }: { assets: Record<string, string> }) {
    const [current, setCurrent] = useState(0);
    const [metrics] = useState(() => (_total: number, resolved?: number) => {
      if (resolved !== undefined) setCurrent(resolved);
    });
    page = current;
    turn = setCurrent;
    const props = {
      loading: false,
      loadError: null,
      hasDoc: true,
      chapterTitle: 'One',
      language: 'en',
      activeChapterIndex: 0,
      chapterBlocks: blocks,
      prefs: DEFAULT_READER_PREFS,
      assetUrls: assets,
      annotationsById: MAP,
      annotationsByBlock: MAP,
      activeThread: null,
      hasSelection: false,
      isLegacyDoc: false,
      legacyBannerDismissed: true,
      hintDismissed: true,
      currentPage: current,
      animateTurn: false,
      keyboardEnabled: false,
      pendingPageTargetRef,
      wasRecentSwipe: () => false,
      onCanvasRef: noop,
      onCenterTap: noop,
      onTurnPage: noop,
      onPageMetricsChange: metrics,
      onAdvanceProgress: noop,
      onToggleThread: noop,
      onJumpToLocation: noop,
      onOpenLightbox: noop,
      onOpenNote: noop,
      onDismissLegacyBanner: noop,
      onDismissHint: noop,
      positionRef,
      onPositionChange: onPosition,
      prevChapter: null,
      nextChapter: null,
      onGoToChapter: noop,
      onSelectBlock: noop,
    } as unknown as React.ComponentProps<typeof ReaderCanvas>;
    return <ReaderCanvas {...props} />;
  }

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const settle = () => act(async () => new Promise<void>((r) => setTimeout(r, 60)));

  // The picture has not loaded: seven pages for now.
  await act(async () => root.render(<Harness assets={{}} />));
  await settle();
  expect(reports).toEqual([]);
  // It loads: eight pages, and the reader is back exactly where they were.
  layout = { total: 8, first: 3, last: 4 };
  await act(async () => root.render(<Harness assets={{ pic: 'blob:x' }} />));
  await settle();
  expect(page).toBe(4);
  expect(reports).toEqual([]);

  await act(async () => turn(5));
  await settle();
  await act(async () => turn(4));
  await settle();
  expect(reports.map((r) => r.chapterRatio)).toEqual([5 / 8, 4 / 8]);

  act(() => root.unmount());
  container.remove();
});
