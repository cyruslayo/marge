// @vitest-environment happy-dom
import { act, createElement, type ComponentProps, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileEpubToCTS } from '../core/epubCompiler';
import type { CanonicalBlock, CanonicalDocument } from '../core/types';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import { ReaderCanvas } from './ReaderCanvas';
import { DEFAULT_READER_PREFS } from './readerPrefs';
import { buildSampleBookEpub } from './sampleBook';
import { ThreadPanel, useSidePanelFits } from './ThreadPanel';
import { highlightPassage, type SelectionResult, useOneSwipe } from './useOneSwipe';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const noop = () => {};
const cleanups: Array<() => void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await act(async () => cleanup());
  }
});

async function mount(element: ReturnType<typeof createElement>) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await act(async () => root.render(element));
  cleanups.push(() => {
    root.unmount();
    host.remove();
  });
  return { host, root };
}

/** Replace a layout property happy-dom cannot compute, restoring it after the test. */
function stub(target: object, name: string, descriptor: PropertyDescriptor) {
  const original = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, ...descriptor });
  cleanups.push(() => {
    if (original) Object.defineProperty(target, name, original);
    else Reflect.deleteProperty(target, name);
  });
}

function textBlock(index: number, text: string): CanonicalBlock {
  return {
    block_index: index,
    chapter_index: 0,
    kind: 'paragraph',
    text,
    normalized_text: text.toLowerCase(),
  };
}

function canvasProps(
  overrides: Partial<ComponentProps<typeof ReaderCanvas>> = {}
): ComponentProps<typeof ReaderCanvas> {
  return {
    loading: false,
    loadError: null,
    hasDoc: true,
    activeChapterIndex: 0,
    chapterBlocks: [textBlock(0, 'Text'), textBlock(1, 'More text')],
    prefs: { ...DEFAULT_READER_PREFS, readingMode: 'paginated' },
    assetUrls: {},
    annotationsById: new Map(),
    annotationsByBlock: new Map(),
    activeThread: null,
    hasSelection: false,
    isLegacyDoc: false,
    legacyBannerDismissed: true,
    hintDismissed: true,
    currentPage: 1,
    animateTurn: false,
    keyboardEnabled: true,
    pendingPageTargetRef: { current: null },
    positionRef: { current: null },
    prevChapter: null,
    nextChapter: null,
    wasRecentSwipe: () => false,
    onCanvasRef: noop,
    onCenterTap: noop,
    onTurnPage: noop,
    onPageMetricsChange: noop,
    onAdvanceProgress: noop,
    onPositionChange: noop,
    onGoToChapter: noop,
    onSelectBlock: noop,
    onToggleThread: noop,
    onJumpToLocation: noop,
    onOpenLightbox: noop,
    onOpenNote: noop,
    onDismissLegacyBanner: noop,
    onDismissHint: noop,
    ...overrides,
  };
}

describe('Reader DOM behaviour', () => {
  it('toggles the bars from blank page space, outside the translated article box', async () => {
    const onCenterTap = vi.fn();
    const { host } = await mount(createElement(ReaderCanvas, canvasProps({ onCenterTap })));

    const viewport = host.querySelector('article')!.parentElement!;
    viewport.dispatchEvent(
      new MouseEvent('click', { bubbles: true, clientX: window.innerWidth / 2 })
    );
    expect(onCenterTap).toHaveBeenCalledTimes(1);
  });

  it('marks a keyboard-chosen passage while focus is in the menu', () => {
    const passage = document.body.appendChild(document.createElement('p'));
    passage.textContent = 'The chosen passage.';
    highlightPassage(passage);
    expect(window.getSelection()!.toString()).toBe('The chosen passage.');
  });

  it('docks the thread only while it clears the column, else uses the bottom sheet', async () => {
    stub(window, 'innerWidth', { value: 1280, writable: true });
    // Right edge of a ~600px column (18px text) centred in a 1280px window.
    let columnRight = 940;
    const column = document.createElement('div');
    column.getBoundingClientRect = () => ({ right: columnRight }) as DOMRect;
    const annotation = {
      id: 'a1',
      type: 'comment',
      author_id: 'clara',
      body_text: 'A margin note',
      anchor: { exact: 'Text' },
      created_at: 0,
    } as unknown as VisibleAnnotation;
    function Harness() {
      const fits = useSidePanelFits(column);
      return createElement(ThreadPanel, {
        annotations: [annotation],
        sidePanel: fits,
        onClose: noop,
      });
    }
    const { host } = await mount(createElement(Harness));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(host.textContent).toContain('A margin note');

    // At 26px the ch-based column widens into the gutter.
    columnRight = 1090;
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('A margin note');
  });

  it('leaves gestures to overflowing tables and code, and still selects elsewhere', async () => {
    const doc = await compileEpubToCTS(buildSampleBookEpub());
    const paragraph = doc.blocks.find((b) => b.kind === 'paragraph')!;
    const table = doc.blocks.find((b) => b.kind === 'table')!;
    const pre = doc.blocks.find((b) => b.kind === 'pre')!;
    const onSelect = vi.fn<(result: SelectionResult) => void>();

    function Harness() {
      const [container, setContainer] = useState<HTMLElement | null>(null);
      useOneSwipe({ container, doc, enabled: true, onSelect });
      return createElement(
        'article',
        { ref: setContainer },
        createElement('p', { 'data-block-index': paragraph.block_index }, paragraph.text),
        createElement(
          'div',
          { 'data-block-index': table.block_index, 'data-horizontal-scroll': 'true' },
          createElement('span', null, table.text)
        ),
        createElement(
          'pre',
          { 'data-block-index': pre.block_index, style: { overflowX: 'auto' } },
          pre.text
        )
      );
    }
    const { host } = await mount(createElement(Harness));
    const [p, cell, code] = ['p', 'span', 'pre'].map((s) => host.querySelector<HTMLElement>(s)!);
    const tableWrap = cell.parentElement!;

    const swipe = async (el: HTMLElement) => {
      onSelect.mockClear();
      stub(document, 'caretPositionFromPoint', { value: undefined });
      stub(document, 'caretRangeFromPoint', {
        value: (x: number) => ({ startContainer: el.firstChild, startOffset: x < 150 ? 0 : 8 }),
      });
      const fire = (type: string, x: number) =>
        el.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            isPrimary: true,
            pointerId: 1,
            pointerType: 'mouse',
            clientX: x,
            clientY: 200,
          })
        );
      await act(async () => {
        fire('pointerdown', 100);
        fire('pointermove', 200);
        fire('pointerup', 200);
      });
      return onSelect.mock.calls.length;
    };
    const widths = (el: HTMLElement, scroll: number, client: number) => {
      stub(el, 'scrollWidth', { value: scroll });
      stub(el, 'clientWidth', { value: client });
    };

    expect(await swipe(p)).toBe(1);
    // Tagged but fitting: still annotatable.
    widths(tableWrap, 300, 300);
    expect(await swipe(cell)).toBe(1);
    widths(tableWrap, 600, 300);
    expect(await swipe(cell)).toBe(0);
    // Untagged, found by its overflow style.
    widths(code, 600, 300);
    expect(await swipe(code)).toBe(0);
    // The article overflows in paginated mode; that must not disable selection.
    widths(host.querySelector('article')!, 2000, 300);
    expect(await swipe(p)).toBe(1);
  });

  it('keeps a long-press native selection after pointerup when no swipe occurs', async () => {
    const text = 'A long press selects this phrase.';
    const doc = {
      cts_hash: 'long-press-test',
      title: 'Test',
      author: 'Tester',
      total_blocks: 1,
      blocks: [
        {
          block_index: 0,
          chapter_index: 0,
          kind: 'paragraph',
          text,
          normalized_text: text.toLowerCase(),
        },
      ],
    } as unknown as CanonicalDocument;
    function Harness() {
      const [container, setContainer] = useState<HTMLElement | null>(null);
      useOneSwipe({ container, doc, enabled: true, onSelect: noop });
      return createElement('article', { ref: setContainer }, createElement('p', { 'data-block-index': 0 }, text));
    }
    const { host } = await mount(createElement(Harness));
    const p = host.querySelector('p')!;
    stub(document, 'caretPositionFromPoint', { value: undefined });
    stub(document, 'caretRangeFromPoint', {
      value: () => ({ startContainer: p.firstChild, startOffset: 2 }),
    });
    const fire = (type: string) =>
      p.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          isPrimary: true,
          pointerId: 7,
          pointerType: 'touch',
          clientX: 100,
          clientY: 100,
        })
      );
    await act(async () => {
      fire('pointerdown');
    });
    // The browser creates the native selection while the finger is held still.
    const range = document.createRange();
    range.setStart(p.firstChild!, 2);
    range.setEnd(p.firstChild!, 12);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    expect(sel.toString()).toBe('long press');
    await act(async () => {
      fire('pointerup');
    });
    expect(window.getSelection()!.toString()).toBe('long press');
    window.getSelection()!.removeAllRanges();
  });

  it('ignores touch pointers so native selection handles stay untouched', async () => {
    const text = 'Touch long press should remain owned by the browser.';
    const doc = {
      cts_hash: 'touch-ignore-test',
      title: 'Test',
      author: 'Tester',
      total_blocks: 1,
      blocks: [
        {
          block_index: 0,
          chapter_index: 0,
          kind: 'paragraph',
          text,
          normalized_text: text.toLowerCase(),
        },
      ],
    } as unknown as CanonicalDocument;
    const onSelect = vi.fn<(result: SelectionResult) => void>();
    function Harness() {
      const [container, setContainer] = useState<HTMLElement | null>(null);
      useOneSwipe({ container, doc, enabled: true, onSelect });
      return createElement('article', { ref: setContainer }, createElement('p', { 'data-block-index': 0 }, text));
    }
    const { host } = await mount(createElement(Harness));
    const p = host.querySelector('p')!;
    const range = document.createRange();
    range.setStart(p.firstChild!, 6);
    range.setEnd(p.firstChild!, 16);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    const fire = (type: string, x: number) =>
      p.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          isPrimary: true,
          pointerId: 9,
          pointerType: 'touch',
          clientX: x,
          clientY: 100,
        })
      );
    await act(async () => {
      fire('pointerdown', 100);
      fire('pointermove', 220);
      fire('pointerup', 220);
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(window.getSelection()!.toString()).toBe('long press');
    window.getSelection()!.removeAllRanges();
  });

  /**
   * A paragraph laid out as a grid: 10px per character, ten characters per 20px line, from
   * (100, 100). Points off the grid put the caret outside the block, as page margins do.
   */
  async function dragParagraph(
    pointerType: 'mouse' | 'touch',
    points: Array<[number, number]>,
    columns = [{ left: 100, right: 200, top: 100, bottom: 160 }]
  ) {
    const text = 'abcdefghij'.repeat(4);
    const doc = {
      cts_hash: 'drag-test',
      title: 'Test',
      author: 'Tester',
      total_blocks: 1,
      blocks: [textBlock(0, text)],
    } as unknown as CanonicalDocument;
    const onSelect = vi.fn<(result: SelectionResult) => void>();
    function Harness() {
      const [container, setContainer] = useState<HTMLElement | null>(null);
      useOneSwipe({ container, doc, enabled: true, onSelect });
      return createElement('article', { ref: setContainer }, createElement('p', { 'data-block-index': 0 }, text));
    }
    const { host } = await mount(createElement(Harness));
    const p = host.querySelector('p')!;
    stub(p, 'getClientRects', { value: () => columns });
    stub(p, 'getBoundingClientRect', {
      value: () => ({ left: 100, right: columns.at(-1)!.right, top: 100, bottom: 160 }),
    });
    stub(document, 'caretPositionFromPoint', { value: undefined });
    stub(document, 'caretRangeFromPoint', {
      value: (x: number, y: number) =>
        x < 100 || x >= 200 || y < 100 || y >= 160
          ? { startContainer: document.body, startOffset: 0 }
          : {
              startContainer: p.firstChild,
              startOffset: Math.floor((y - 100) / 20) * 10 + Math.floor((x - 100) / 10),
            },
    });
    const fire = async (type: string, [x, y]: [number, number]) =>
      act(async () => {
        p.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            isPrimary: true,
            pointerId: 3,
            pointerType,
            clientX: x,
            clientY: y,
          })
        );
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
    await fire('pointerdown', points[0]!);
    for (const point of points.slice(1)) await fire('pointermove', point);
    await fire('pointerup', points.at(-1)!);
    return onSelect.mock.calls.map(([result]) => [
      result.anchor.start_offset,
      result.anchor.end_offset,
    ]);
  }

  it.each<[string, [number, number], [number, number], [number, number]]>([
    ['straight down', [120, 110], [120, 150], [2, 22]],
    ['steeply diagonal', [120, 110], [135, 150], [2, 23]],
    ['upward', [150, 150], [130, 110], [3, 25]],
  ])('selects across lines when the mouse drags %s', async (_name, from, to, offsets) => {
    expect(await dragParagraph('mouse', [from, to])).toEqual([offsets]);
  });

  it('keeps extending a mouse drag while the caret is outside the block', async () => {
    expect(
      await dragParagraph('mouse', [
        [120, 110],
        [180, 110],
        [230, 130],
      ])
    ).toEqual([[2, 19]]);
  });

  it('stops at the foot of the column, not on a later page of the same block', async () => {
    const columns = [
      { left: 100, right: 200, top: 100, bottom: 160 },
      { left: 300, right: 400, top: 100, bottom: 120 },
    ];
    expect(
      await dragParagraph(
        'mouse',
        [
          [120, 110],
          [180, 110],
          [150, 200],
        ],
        columns
      )
    ).toEqual([[2, 29]]);
  });

  it('never starts a swipe from a vertical touch drag', async () => {
    expect(
      await dragParagraph('touch', [
        [120, 110],
        [120, 150],
      ])
    ).toEqual([]);
  });

  it('re-measures when web fonts arrive and keeps the reader on the anchored block', async () => {
    // Page stride is 300px of column plus the 32px gap.
    let pages = 4;
    let anchorPage = 1;
    stub(HTMLElement.prototype, 'clientWidth', { get: () => 300 });
    stub(HTMLElement.prototype, 'scrollWidth', { get: () => pages * 332 - 32 });
    stub(HTMLElement.prototype, 'getBoundingClientRect', {
      value(this: HTMLElement) {
        const left = this.dataset.blockIndex === '1' ? anchorPage * 332 : 0;
        return { left, right: left + 300, top: 0, bottom: 20, width: 300, height: 20 };
      },
    });
    let fontsReady = noop;
    const fonts = {
      ready: new Promise<void>((resolve) => {
        fontsReady = resolve;
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    stub(document, 'fonts', { value: fonts });

    const onPageMetricsChange = vi.fn();
    const { root } = await mount(
      createElement(
        ReaderCanvas,
        canvasProps({
          onPageMetricsChange,
          positionRef: { current: { chapterIndex: 0, blockIndex: 1, chapterRatio: 0.25 } },
        })
      )
    );
    expect(onPageMetricsChange).toHaveBeenLastCalledWith(4, 1);

    // The swapped-in font lengthens the chapter and pushes the block a page on.
    pages = 6;
    anchorPage = 2;
    await act(async () => {
      fontsReady();
      await fonts.ready;
    });
    expect(onPageMetricsChange).toHaveBeenLastCalledWith(6, 2);

    pages = 7;
    anchorPage = 3;
    const [event, onLoadingDone] = fonts.addEventListener.mock.calls[0];
    expect(event).toBe('loadingdone');
    await act(async () => onLoadingDone());
    expect(onPageMetricsChange).toHaveBeenLastCalledWith(7, 3);

    await act(async () => root.render(null));
    expect(fonts.removeEventListener).toHaveBeenCalledWith('loadingdone', onLoadingDone);
  });

  it('opens without the font loading API', async () => {
    stub(document, 'fonts', { value: undefined });
    const { host } = await mount(createElement(ReaderCanvas, canvasProps()));
    expect(host.querySelector('article')).not.toBeNull();
  });
});
