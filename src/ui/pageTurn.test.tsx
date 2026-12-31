// @vitest-environment happy-dom
/** The reader's place moves when a page has turned, never while it is only being lifted. */
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalBlock } from '../core/types';
import { ReaderCanvas } from './ReaderCanvas';
import { DEFAULT_READER_PREFS } from './readerPrefs';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WIDTH = 390;
const noop = () => {};
const block = (index: number, chapter: number, text: string): CanonicalBlock => ({
  block_index: index,
  chapter_index: chapter,
  kind: 'paragraph',
  text,
  normalized_text: text,
});
const BLOCKS = [block(0, 0, 'one'), block(1, 0, 'two')];
const NEXT_BLOCKS = [block(2, 1, 'the next chapter')];
const EMPTY = new Map();
const NO_ASSETS = {};

let host: HTMLDivElement;
let root: Root;
const onTurnPage = vi.fn();

function render(overrides: Partial<ComponentProps<typeof ReaderCanvas>> = {}) {
  act(() =>
    root.render(
      <ReaderCanvas
        loading={false}
        loadError={null}
        hasDoc
        activeChapterIndex={0}
        chapterBlocks={BLOCKS}
        prefs={DEFAULT_READER_PREFS}
        assetUrls={NO_ASSETS}
        annotationsById={EMPTY}
        annotationsByBlock={EMPTY}
        activeThread={null}
        hasSelection={false}
        isLegacyDoc={false}
        legacyBannerDismissed
        currentPage={0}
        animateTurn={false}
        keyboardEnabled
        pendingPageTargetRef={{ current: null }}
        positionRef={{ current: null }}
        prevChapter={null}
        nextChapter={null}
        wasRecentSwipe={() => false}
        onCanvasRef={noop}
        onCenterTap={noop}
        onTurnPage={onTurnPage}
        onPageMetricsChange={noop}
        onAdvanceProgress={noop}
        onPositionChange={noop}
        onGoToChapter={noop}
        onSelectBlock={noop}
        onToggleThread={noop}
        onJumpToLocation={noop}
        onOpenLightbox={noop}
        onOpenNote={noop}
        onDismissLegacyBanner={noop}
        {...overrides}
      />
    )
  );
}

function pointer(type: string, x: number, at: number, pointerType = 'touch') {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const values = { clientX: x, clientY: 600, pointerId: 1, isPrimary: true, pointerType, button: 0, timeStamp: at };
  for (const [key, value] of Object.entries(values)) Object.defineProperty(e, key, { value });
  act(() => void host.querySelector('article')!.dispatchEvent(e));
}

/** A slow drag from the right, held at `to`. */
function drag(to: number, pointerType?: string) {
  pointer('pointerdown', 350, 0, pointerType);
  pointer('pointermove', 330, 100, pointerType);
  pointer('pointermove', to, 300, pointerType);
  pointer('pointermove', to, 600, pointerType);
}

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 700))));
const sheet = () => host.querySelector<HTMLElement>('.marge-page-sheet')!;

beforeEach(() => {
  onTurnPage.mockClear();
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(WIDTH);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(844);
  // Two pages: 390 + 32 + 390.
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(812);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe('turning a page by hand', () => {
  it('lifts the page with the finger and turns it only once let go', async () => {
    render();
    drag(120);
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect(sheet().style.clipPath).toContain('polygon');
    expect(onTurnPage).not.toHaveBeenCalled();

    pointer('pointerup', 120, 700);
    await settle();
    expect(onTurnPage).toHaveBeenCalledTimes(1);
    expect(onTurnPage).toHaveBeenCalledWith(1);
    expect(sheet().style.clipPath).toBe('');
  });

  it('puts the page back when it is barely lifted or the system takes the gesture', async () => {
    render();
    drag(310);
    pointer('pointerup', 310, 700);
    await settle();
    drag(120);
    pointer('pointercancel', 120, 700);
    await settle();
    expect(onTurnPage).not.toHaveBeenCalled();
    expect(sheet().style.clipPath).toBe('');
  });

  it('leaves mouse drags and open selections to annotating', async () => {
    render();
    drag(120, 'mouse');
    pointer('pointerup', 120, 700, 'mouse');
    render({ hasSelection: true });
    drag(120);
    pointer('pointerup', 120, 700);
    await settle();
    expect(onTurnPage).not.toHaveBeenCalled();
  });

  it('positions paginated pages via viewport scrollLeft with no transform on the article', () => {
    render({ currentPage: 1 });
    const article = host.querySelector<HTMLElement>('article')!;
    const viewport = article.parentElement!;
    expect(article.style.transform).toBe('');
    expect(article.style.left).toBe('');
    expect(viewport.scrollLeft).toBe(WIDTH + 32);
  });

  it('ignores small drift under SLOP_PX (18px) and non-dominant horizontal drags', async () => {
    render();
    // 15px horizontal drift (< 18px SLOP_PX) must not start a fold.
    pointer('pointerdown', 350, 0);
    pointer('pointermove', 335, 100);
    expect(sheet().style.clipPath).toBe('');
    pointer('pointerup', 335, 150);

    // |dx| = 24, |dy| = 20 -> 24 <= 20 * 1.5 (30) must not start a fold.
    const move = (type: string, x: number, y: number, at: number) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      const values = { clientX: x, clientY: y, pointerId: 1, isPrimary: true, pointerType: 'touch', button: 0, timeStamp: at };
      for (const [key, value] of Object.entries(values)) Object.defineProperty(e, key, { value });
      act(() => void host.querySelector('article')!.dispatchEvent(e));
    };
    move('pointerdown', 350, 600, 200);
    move('pointermove', 326, 620, 250);
    expect(sheet().style.clipPath).toBe('');
    move('pointerup', 326, 620, 300);
    await settle();
    expect(onTurnPage).not.toHaveBeenCalled();
  });

  it("holds the book's last page, and shows the next chapter under a chapter's last page", async () => {
    render({ currentPage: 1 });
    drag(20);
    pointer('pointerup', 20, 700);
    await settle();
    expect(onTurnPage).not.toHaveBeenCalled();

    render({
      currentPage: 1,
      nextChapter: { chapter_index: 1, title: 'Two', start_block: 2 },
      nextChapterBlocks: NEXT_BLOCKS,
    });
    await settle();
    expect(host.querySelector('.marge-page-sheet-spare [data-block-index="2"]')).not.toBeNull();
    drag(120);
    pointer('pointerup', 120, 700);
    await settle();
    expect(onTurnPage).toHaveBeenCalledWith(1);
  });

  it('uncovers a page laid out like the real one after the layout changes', async () => {
    render();
    await settle();
    // Read-aloud's bar shortens the page, and the indent setting moves the line breaks.
    render({ reserveBottomBar: true, prefs: { ...DEFAULT_READER_PREFS, bookIndent: false } });
    drag(120);
    const [live, copy] = Array.from(host.querySelectorAll('article'));
    const pageOf = (el: Element) => el.closest<HTMLElement>('.marge-page-sheet')!;
    expect(copy.className).toBe(live.className);
    expect(pageOf(copy).style.paddingBottom).toBe(pageOf(live).style.paddingBottom);
    pointer('pointercancel', 120, 700);
    await settle();
  });
});

describe('scrolling into short chapters', () => {
  it('opens one chapter per scroll, however short the next one is', () => {
    const onGoToChapter = vi.fn();
    const chapter = (n: number) => ({ chapter_index: n, title: `Chapter ${n}`, start_block: n });
    const show = (n: number) =>
      render({
        prefs: { ...DEFAULT_READER_PREFS, readingMode: 'scroll' },
        activeChapterIndex: n,
        chapterBlocks: [block(n, n, 'short')],
        nextChapter: chapter(n + 1),
        onGoToChapter,
      });
    onGoToChapter.mockImplementation((next: { chapter_index: number }) => show(next.chapter_index));
    show(0);
    for (let at = 1000; at < 1800; at += 16) {
      const e = new Event('wheel');
      for (const [key, value] of Object.entries({ deltaY: 100, deltaMode: 0, timeStamp: at }))
        Object.defineProperty(e, key, { value });
      act(() => void window.dispatchEvent(e));
    }
    expect(onGoToChapter).toHaveBeenCalledTimes(1);
  });
});

describe('the Space bar', () => {
  const space = (from: HTMLElement, init: KeyboardEventInit = {}) =>
    act(async () => {
      from.dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true, ...init })
      );
      await new Promise((r) => setTimeout(r, 700));
    });

  it('turns forward, and back with Shift', async () => {
    render();
    await space(document.body);
    expect(onTurnPage).toHaveBeenLastCalledWith(1);
    render({ currentPage: 1 });
    await space(document.body, { shiftKey: true });
    expect(onTurnPage).toHaveBeenLastCalledWith(-1);
    onTurnPage.mockClear();
    await space(document.body, { repeat: true });
    await space(document.body, { ctrlKey: true });
    expect(onTurnPage).not.toHaveBeenCalled();
  });

  it('presses a control reached by keyboard, but not one left focused by a click', async () => {
    render();
    const button = host.appendChild(document.createElement('button'));
    const focusVisible = vi.spyOn(button, 'matches').mockReturnValue(true);
    button.focus();
    await space(button);
    expect(onTurnPage).not.toHaveBeenCalled();
    button.blur();
    focusVisible.mockReturnValue(false);
    button.focus();
    // As in a browser, where the key press itself makes it match.
    focusVisible.mockReturnValue(true);
    await space(button);
    expect(onTurnPage).toHaveBeenCalledExactlyOnceWith(1);
    expect(document.activeElement).not.toBe(button);
  });
});
