// @vitest-environment happy-dom
/** The page count only counts for the chapter it was measured in, so it cannot fake a finish. */
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SAME_LOOK_MS, usePaginatedNavigation } from './usePaginatedNavigation';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Nav = ReturnType<typeof usePaginatedNavigation>;

let container: HTMLDivElement;
let root: Root;
let nav: Nav;

function Probe({ chapter }: { chapter: number }) {
  nav = usePaginatedNavigation({
    readingMode: 'paginated',
    activeChapterIndex: chapter,
    canvasEl: null,
    prevChapter: null,
    nextChapter: null,
    setActiveChapterIndex: () => {},
    markChapterRead: async () => {},
    onTurnHideChrome: () => {},
    onBeforeJump: () => {},
  });
  return null;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('pagesMeasured', () => {
  it('is false until the open chapter reports its page count', () => {
    act(() => root.render(<Probe chapter={2} />));
    // The placeholder count of one page must not read as "on the last page".
    expect(nav.totalPages).toBe(1);
    expect(nav.pagesMeasured).toBe(false);

    act(() => nav.handlePageMetricsChange(3, 1));
    expect(nav.pagesMeasured).toBe(true);
    expect(nav.currentPage).toBe(1);
  });

  it('goes back to false when the chapter changes, until the new chapter is measured', () => {
    act(() => root.render(<Probe chapter={1} />));
    act(() => nav.handlePageMetricsChange(5, 4));
    expect(nav.pagesMeasured).toBe(true);

    // The last chapter opens with the previous chapter's count still in state.
    act(() => root.render(<Probe chapter={2} />));
    expect(nav.pagesMeasured).toBe(false);

    act(() => nav.handlePageMetricsChange(3, 0));
    expect(nav.pagesMeasured).toBe(true);
  });
});

describe('the way back after a jump', () => {
  const positionRef = { current: { chapterIndex: 0, blockIndex: 7, chapterRatio: 0.4 } };
  let chapter = 0;
  function Reader({ mode = 'paginated' }: { mode?: 'paginated' | 'scroll' }) {
    const [activeChapter, setActiveChapter] = useState(0);
    chapter = activeChapter;
    nav = usePaginatedNavigation({
      readingMode: mode,
      activeChapterIndex: activeChapter,
      canvasEl: null,
      prevChapter: null,
      nextChapter: null,
      setActiveChapterIndex: setActiveChapter,
      markChapterRead: async () => {},
      onTurnHideChrome: () => {},
      onBeforeJump: () => {},
      positionRef,
    });
    return null;
  }
  const measure = (pages: number, page: number) =>
    act(() => nav.handlePageMetricsChange(pages, page));
  const jump = (to: number) => act(() => nav.jumpToLocation(to, undefined, undefined, true));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    act(() => root.render(<Reader />));
    measure(5, 2);
  });
  afterEach(() => vi.useRealTimers());

  it('returns to the page left, even after looking in several places', () => {
    jump(2);
    measure(4, 0);
    expect(nav.hasReturnLocation).toBe(true);
    jump(3);
    measure(4, 0);
    act(() => nav.returnToPreviousSpot());
    expect(chapter).toBe(0);
    expect(nav.pendingPageTargetRef.current).toEqual({ page: 2, of: 5, blockIndex: 7 });
    expect(nav.hasReturnLocation).toBe(false);
  });

  it('starts from the new place once the reader has settled there', () => {
    jump(2);
    measure(4, 1);
    vi.setSystemTime(Date.now() + SAME_LOOK_MS + 1);
    jump(3);
    measure(4, 0);
    act(() => nav.returnToPreviousSpot());
    expect(chapter).toBe(2);
  });

  it('remembers where a slider drag began, and forgets it if the drag ends there', () => {
    for (const page of [3, 4]) act(() => nav.handleScrubPage(page));
    expect(nav.hasReturnLocation).toBe(true);
    act(() => nav.returnToPreviousSpot());
    expect(nav.currentPage).toBe(2);

    for (const page of [3, 2]) act(() => nav.handleScrubPage(page));
    expect(nav.hasReturnLocation).toBe(false);
  });

  it('steps out of the text after a page turn, and is not offered for ordinary moves', () => {
    act(() => nav.handleTurnPage(1));
    act(() => nav.jumpToLocation(1));
    expect(nav.hasReturnLocation).toBe(false);
    jump(2);
    measure(4, 0);
    expect(nav.turnedSinceJump).toBe(false);
    act(() => nav.handleTurnPage(1));
    expect(nav.hasReturnLocation).toBe(true);
    expect(nav.turnedSinceJump).toBe(true);
  });

  it('goes by the passage, not the page number, once the view has changed', () => {
    jump(2);
    act(() => root.render(<Reader mode="scroll" />));
    act(() => nav.returnToPreviousSpot());
    expect(chapter).toBe(0);
    expect(nav.hasReturnLocation).toBe(false);

    act(() => root.render(<Reader />));
    measure(5, 2);
    jump(2);
    measure(4, 0);
    act(() => nav.returnToPreviousSpot());
    // The canvas falls back to block 7 if the chapter no longer has 5 pages.
    expect(nav.pendingPageTargetRef.current).toMatchObject({ of: 5, blockIndex: 7 });
  });
});
