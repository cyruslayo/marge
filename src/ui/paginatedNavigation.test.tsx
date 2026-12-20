// @vitest-environment happy-dom
/** The page count only counts for the chapter it was measured in, so it cannot fake a finish. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { usePaginatedNavigation } from './usePaginatedNavigation';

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
