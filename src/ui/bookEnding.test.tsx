// @vitest-environment happy-dom
/** The page after a book's last one: how it opens, how it is left, and the words on it. */
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import { BookEnding, type BookEndingProps } from './BookEnding';
import { ReaderCanvas } from './ReaderCanvas';
import { DEFAULT_READER_PREFS, type ReaderReadingMode } from './readerPrefs';
import { usePaginatedNavigation } from './usePaginatedNavigation';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('./motion', () => ({ prefersReducedMotion: () => false, scrollBehavior: () => 'auto' }));

const noop = () => {};
const EMPTY = new Map();
const NO_ASSETS = {};
const CHAPTERS = [
  { chapter_index: 0, title: 'One', start_block: 0 },
  { chapter_index: 1, title: 'Two', start_block: 1 },
];
const BLOCKS = [0, 1].map((i) => [
  { block_index: i, chapter_index: i, kind: 'paragraph' as const, text: `Text ${i}`, normalized_text: '' },
]);
const markChapterRead = vi.fn(async () => {});

let host: HTMLElement;
let root: Root;
let nav: ReturnType<typeof usePaginatedNavigation>;

function endingProps(over: Partial<BookEndingProps> = {}): BookEndingProps {
  return {
    view: 'last',
    prefs: DEFAULT_READER_PREFS,
    bookTitle: 'The Glass Archipelago',
    finished: 'Finished today',
    mine: null,
    friends: [],
    elsewhere: { lines: [], waiting: 0 },
    shared: true,
    draft: null,
    onDraft: noop,
    onLeave: async () => 'saved',
    marks: [],
    chapters: CHAPTERS,
    isOwn: (n) => n.author_id === 'me',
    isSealed: () => false,
    onOpenMark: noop,
    onView: noop,
    onShare: noop,
    onShelf: noop,
    ...over,
  };
}

function Reader({ mode }: { mode: ReaderReadingMode }) {
  const [chapter, setChapter] = useState(1);
  const last = chapter === 1;
  nav = usePaginatedNavigation({
    readingMode: mode,
    activeChapterIndex: chapter,
    canvasEl: null,
    prevChapter: last ? CHAPTERS[0] : null,
    nextChapter: last ? null : CHAPTERS[1],
    setActiveChapterIndex: setChapter,
    markChapterRead,
    onTurnHideChrome: noop,
    onBeforeJump: noop,
    hasEnding: last,
  });
  return (
    <ReaderCanvas
      {...({
        loading: false,
        loadError: null,
        hasDoc: true,
        activeChapterIndex: chapter,
        chapterBlocks: BLOCKS[chapter],
        prefs: { ...DEFAULT_READER_PREFS, readingMode: mode },
        assetUrls: NO_ASSETS,
        annotationsById: EMPTY,
        annotationsByBlock: EMPTY,
        activeThread: null,
        legacyBannerDismissed: true,
        currentPage: nav.currentPage,
        keyboardEnabled: true,
        pendingPageTargetRef: nav.pendingPageTargetRef,
        positionRef: { current: null },
        prevChapter: last ? CHAPTERS[0] : null,
        nextChapter: last ? null : CHAPTERS[1],
        wasRecentSwipe: () => false,
        onCanvasRef: noop,
        onCenterTap: noop,
        onTurnPage: (delta: -1 | 1) => nav.handleTurnPage(delta, false),
        onPageMetricsChange: nav.handlePageMetricsChange,
        onAdvanceProgress: noop,
        onPositionChange: noop,
        onGoToChapter: noop,
        ending: last && <BookEnding {...endingProps({ view: nav.ending, onView: nav.setEnding })} />,
        endingView: nav.ending,
        onOpenEnding: nav.openEnding,
      } as unknown as React.ComponentProps<typeof ReaderCanvas>)}
    />
  );
}

const wait = (ms: number) => act(async () => new Promise<void>((r) => setTimeout(r, ms)));
const press = async (key: string) => {
  act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
  await wait(700);
};
const button = (name: string) =>
  Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === name)!;
const click = (name: string) => act(async () => button(name).click());
const sheet = () => host.querySelector<HTMLElement>('[data-ending]');

beforeEach(() => {
  markChapterRead.mockClear();
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe('in Pages view', () => {
  beforeEach(async () => {
    await act(async () => root.render(<Reader mode="paginated" />));
    await wait(50);
  });

  it('is turned to like any page, once, and turned back from', async () => {
    expect(sheet()!.inert).toBe(true);
    await press('ArrowRight');
    expect(nav.ending).toBe('last');
    expect(sheet()!.inert).toBe(false);
    expect(host.querySelector<HTMLElement>('.marge-page-sheet')!.inert).toBe(true);
    expect(document.activeElement?.textContent).toBe('The Glass Archipelago');
    expect(markChapterRead).toHaveBeenCalledTimes(1);
    // It is not one of the chapter's pages.
    expect(nav).toMatchObject({ currentPage: 0, totalPages: 1 });

    await press('ArrowRight');
    await press(' ');
    expect(nav.ending).toBe('last');
    await press('ArrowLeft');
    expect(nav.ending).toBe('closed');
    expect(nav.currentPage).toBe(0);
    expect(sheet()!.inert).toBe(true);
  });

  it('leaves the marks for the last page before leaving for the book', async () => {
    act(() => nav.openEnding());
    act(() => nav.setEnding('marks'));
    await press('ArrowLeft');
    expect(nav.ending).toBe('last');
  });

  it('closes for a jump, and the way back returns to it', async () => {
    act(() => nav.openEnding());
    act(() => nav.setEnding('marks'));
    // To the very page it was opened from, and then to another chapter.
    for (const chapter of [1, 0]) {
      await act(async () => nav.jumpToLocation(chapter, undefined, undefined, true));
      expect(nav.ending).toBe('closed');
      expect(nav.hasReturnLocation).toBe(true);
      await act(async () => nav.returnToPreviousSpot());
      expect(nav.ending).toBe('marks');
      expect(sheet()!.inert).toBe(false);
    }
  });
});

describe('in Scroll view', () => {
  it('opens over the chapter from its foot, and leaves the chapter as it was', async () => {
    await act(async () => root.render(<Reader mode="scroll" />));
    expect(sheet()).toBeNull();
    const text = host.querySelector('article');
    await click('The last page →');
    expect(sheet()!.dataset.ending).toBe('last');
    expect(host.querySelector('main')!.inert).toBe(true);
    expect(markChapterRead).toHaveBeenCalledTimes(1);
    await click('← Back to the book');
    expect(sheet()).toBeNull();
    expect(host.querySelector('article')).toBe(text);
    expect(host.querySelector('main')!.inert).toBe(false);
  });
});

describe('last words', () => {
  const words = (id: string, author: string, body: string) =>
    ({ id, author_id: author, body_text: body, type: 'comment', created_at: 1 }) as unknown as VisibleAnnotation;
  const mine = words('last-words-1', 'me', 'The bell.');
  const onLeave = vi.fn<(text: string) => Promise<'saved' | 'failed' | 'later'>>(async () => 'saved');

  function Page({ over = {}, start = null }: { over?: Partial<BookEndingProps>; start?: string | null }) {
    const [draft, setDraft] = useState<string | null>(start);
    return <BookEnding {...endingProps({ draft, onDraft: setDraft, onLeave, ...over })} />;
  }
  const show = (over?: Partial<BookEndingProps>, start?: string | null) =>
    act(async () => root.render(<Page over={over} start={start} />));
  const field = () => host.querySelector('textarea');

  beforeEach(() => onLeave.mockReset().mockResolvedValue('saved'));

  it('asks for nothing until there is something to leave', async () => {
    await show();
    expect(button('Leave it here').disabled).toBe(true);
    expect(button('Look back at your marks')).toBeUndefined();
  });

  it('leaves what was written, and keeps it on the page when that fails', async () => {
    onLeave.mockResolvedValue('failed');
    await show({}, '  The bell. ');
    await click('Leave it here');
    expect(onLeave).toHaveBeenCalledWith('The bell.');
    expect(field()!.value).toBe('  The bell. ');
    expect(host.querySelector('[role="status"]')!.textContent).toContain('Your words are still here');
  });

  it('shows them, and can change them, keep them or take them away', async () => {
    await show({ mine });
    expect(host.textContent).toContain('The bell.');
    await click('Change your words');
    expect(field()!.value).toBe('The bell.');
    await click('Keep the old ones');
    expect(field()).toBeNull();
    await show({ mine });
    await click('Change your words');
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      set.call(field(), '');
      field()!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Take them away');
    expect(onLeave).toHaveBeenLastCalledWith('');
  });

  it("sets friends' words beside them, and says who is still on the way", async () => {
    const elsewhere = { lines: ['Marcus is still in Chapter II.'], waiting: 1 };
    await show({ mine, friends: [words('last-words-2', 'friend-clara', 'It was there all along.')], elsewhere });
    const aside = host.querySelector('[aria-label="Friends’ last words"]')!;
    expect(aside.textContent).toContain('It was there all along.');
    expect(aside.textContent).toContain('Marcus is still in Chapter II.Your words will be waiting for them.');
  });
});
