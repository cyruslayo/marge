// @vitest-environment happy-dom
/** Selecting, painting and reading back a passage that spans several blocks. */
import { act, createElement, type ComponentProps, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_PASSAGE_CHARS } from '../core/passage';
import type { CanonicalBlock, CanonicalDocument } from '../core/types';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import { ActionDock } from './ActionDock';
import { circleChapterNotes, mostAnnotatedBlock } from './circleNotes';
import { buildPassage } from './domPassage';
import { notesToMarkdown } from './notesModel';
import { ReaderCanvas } from './ReaderCanvas';
import { DEFAULT_READER_PREFS } from './readerPrefs';
import { useCommentaryMode } from './useCommentaryMode';
import { selectionResultFromRange, useNativeSelection } from './useNativeSelection';
import { type SelectionResult, useOneSwipe } from './useOneSwipe';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await act(async () => cleanup());
  window.getSelection()?.removeAllRanges();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount(element: ReturnType<typeof createElement>) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await act(async () => root.render(element));
  cleanups.push(() => {
    root.unmount();
    host.remove();
  });
  return host;
}

function stub(target: object, name: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, value });
  cleanups.push(() => {
    if (original) Object.defineProperty(target, name, original);
    else Reflect.deleteProperty(target, name);
  });
}

/** Records what the CSS Custom Highlight API was asked to paint. */
function stubHighlights() {
  const painted = new Map<string, Range[]>();
  vi.stubGlobal(
    'Highlight',
    class {
      ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
  );
  vi.stubGlobal('CSS', {
    highlights: {
      set: (name: string, h: { ranges: Range[] }) => painted.set(name, h.ranges),
      delete: (name: string) => painted.delete(name),
    },
  });
  return () => (painted.get('active-swipe') ?? []).map((r) => r.toString());
}

const TEXTS = ['abcdefghijklmnopqrst', 'Picture', 'ABCDEFGHIJKLMNOPQRST', '0123456789!@#$%^&*()'];
/** Top of each block: 10px per character, ten characters per 20px line, from x = 100. */
const TOPS = [100, 140, 200, 260];

const blocks: CanonicalBlock[] = TEXTS.map((text, i) => ({
  block_index: i,
  chapter_index: 0,
  kind: i === 1 ? 'image' : 'paragraph',
  text,
  normalized_text: text.toLowerCase(),
}));
const doc = {
  cts_hash: 'passage-test',
  title: 'Test',
  author: 'Tester',
  total_blocks: blocks.length,
  blocks,
} as unknown as CanonicalDocument;

/** An article of three paragraphs with a picture between the first two, laid out on a grid. */
async function gridArticle(onSelect: (r: SelectionResult) => void, native = false) {
  let article!: HTMLElement;
  function Harness() {
    const [container, setContainer] = useState<HTMLElement | null>(null);
    useOneSwipe({ container: native ? null : container, doc, enabled: true, onSelect });
    useNativeSelection({ container: native ? container : null, doc, enabled: true, onSelect });
    return createElement(
      'article',
      { ref: setContainer },
      TEXTS.map((text, i) =>
        createElement(i === 1 ? 'figure' : 'p', { key: i, 'data-block-index': i }, text)
      )
    );
  }
  const host = await mount(createElement(Harness));
  article = host.querySelector('article')!;
  const els = Array.from(article.children) as HTMLElement[];
  const rects = TOPS.map(
    (top) => ({ left: 100, right: 200, top, bottom: top + 40, width: 100, height: 40 }) as DOMRect
  );
  els.forEach((el, i) => {
    stub(el, 'getClientRects', () => [rects[i]]);
    stub(el, 'getBoundingClientRect', () => rects[i]);
  });
  stub(document, 'caretPositionFromPoint', undefined);
  stub(document, 'caretRangeFromPoint', (x: number, y: number) => {
    const i = TOPS.findIndex((top) => y >= top && y < top + 40);
    return i < 0 || x < 100 || x >= 200
      ? { startContainer: document.body, startOffset: 0 }
      : {
          startContainer: els[i].firstChild,
          startOffset: Math.floor((y - TOPS[i]) / 20) * 10 + Math.floor((x - 100) / 10),
        };
  });
  return { article, els };
}

async function drag(
  target: HTMLElement,
  points: Array<[number, number]>,
  pointerType = 'mouse'
) {
  const fire = (type: string, [x, y]: [number, number]) =>
    act(async () => {
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          isPrimary: true,
          pointerId: 7,
          pointerType,
          clientX: x,
          clientY: y,
        })
      );
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
  await fire('pointerdown', points[0]);
  for (const point of points.slice(1)) await fire('pointermove', point);
  await fire('pointerup', points.at(-1)!);
}

const spans = (r: SelectionResult) =>
  [r.anchor, ...(r.continuation ?? [])].map((a) => [a.block_index, a.start_offset, a.end_offset]);

describe('mouse drag across blocks', () => {
  it('selects downwards, skipping the picture, and paints one range per paragraph', async () => {
    const painted = stubHighlights();
    const onSelect = vi.fn<(r: SelectionResult) => void>();
    const { els } = await gridArticle(onSelect);
    await drag(els[0], [
      [150, 110],
      [150, 270],
    ]);
    expect(spans(onSelect.mock.calls[0][0])).toEqual([
      [0, 5, 20],
      [2, 0, 20],
      [3, 0, 5],
    ]);
    expect(painted()).toEqual([TEXTS[0].slice(5), TEXTS[2], TEXTS[3].slice(0, 5)]);
  });

  it('selects upwards', async () => {
    const onSelect = vi.fn<(r: SelectionResult) => void>();
    const { els } = await gridArticle(onSelect);
    await drag(els[2], [
      [150, 210],
      [150, 110],
    ]);
    expect(spans(onSelect.mock.calls[0][0])).toEqual([
      [0, 5, 20],
      [2, 0, 5],
    ]);
  });

  it.each<[string, [number, number], number[][]]>([
    ['the gap below a paragraph', [150, 250], [[0, 5, 20], [2, 0, 20]]],
    ['the picture', [150, 160], [[0, 5, 20]]],
    ['below the last paragraph', [150, 500], [[0, 5, 20], [2, 0, 20], [3, 0, 20]]],
    ['the right margin beside a later paragraph', [600, 210], [[0, 5, 20], [2, 0, 9]]],
  ])('ends at the nearest text when released in %s', async (_name, to, expected) => {
    const onSelect = vi.fn<(r: SelectionResult) => void>();
    const { els } = await gridArticle(onSelect);
    await drag(els[0], [[150, 110], to]);
    expect(spans(onSelect.mock.calls[0][0])).toEqual(expected);
  });

  it('never starts a swipe from a vertical touch drag across paragraphs', async () => {
    const onSelect = vi.fn();
    const { els } = await gridArticle(onSelect);
    await drag(
      els[0],
      [
        [150, 110],
        [150, 270],
      ],
      'touch'
    );
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe('native selection across blocks', () => {
  const text = (el: HTMLElement) => el.firstChild as Text;

  it('covers three blocks', async () => {
    const { article, els } = await gridArticle(vi.fn(), true);
    const range = document.createRange();
    range.setStart(text(els[0]), 3);
    range.setEnd(text(els[3]), 4);
    expect(spans(selectionResultFromRange(article, doc, range)!)).toEqual([
      [0, 3, 20],
      [2, 0, 20],
      [3, 0, 4],
    ]);
  });

  it('leaves out the next paragraph on a triple click', async () => {
    const { article, els } = await gridArticle(vi.fn(), true);
    const range = document.createRange();
    range.setStart(text(els[2]), 0);
    range.setEnd(els[3], 0);
    expect(spans(selectionResultFromRange(article, doc, range)!)).toEqual([[2, 0, 20]]);
  });

  it('takes whole blocks for boundaries that fall between them', async () => {
    const { article } = await gridArticle(vi.fn(), true);
    const range = document.createRange();
    range.setStart(article, 1);
    range.setEnd(article, 3);
    expect(spans(selectionResultFromRange(article, doc, range)!)).toEqual([[2, 0, 20]]);
  });

  it('reports again when only the end of the passage moves', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const onSelect = vi.fn<(r: SelectionResult) => void>();
    const { els } = await gridArticle(onSelect, true);
    const choose = async (endOffset: number) =>
      act(async () => {
        window.getSelection()!.removeAllRanges();
        const range = document.createRange();
        range.setStart(text(els[0]), 3);
        range.setEnd(text(els[2]), endOffset);
        window.getSelection()!.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(100);
      });
    await choose(4);
    await choose(9);
    expect(onSelect.mock.calls.map(([r]) => spans(r).at(-1))).toEqual([
      [2, 0, 4],
      [2, 0, 9],
    ]);
  });

  it('cuts a margin-started mouse selection down to the page on screen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const onSelect = vi.fn<(r: SelectionResult) => void>();
    const { article, els } = await gridArticle(onSelect, true);
    article.className = 'marge-paginated-track';
    stub(article.parentElement!, 'getBoundingClientRect', () => ({
      left: 100,
      right: 200,
      width: 100,
    }));
    // The first paragraph is on the page before.
    const hidden = { left: -500, right: -400, top: 100, bottom: 140 } as DOMRect;
    stub(els[0], 'getClientRects', () => [hidden]);
    await act(async () => {
      document.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse' }));
      const range = document.createRange();
      range.setStart(text(els[0]), 0);
      range.setEnd(text(els[2]), 6);
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'mouse' }));
      vi.advanceTimersByTime(100);
    });
    expect(spans(onSelect.mock.calls[0][0])).toEqual([[2, 0, 6]]);
  });
});

it.each<[SelectionResult['source'], number]>([
  ['native', 0],
  ['swipe', 1],
])('on scrolling, a %s menu is dismissed %i times', async (source, times) => {
  const onCancel = vi.fn();
  const selection = {
    anchor: { ...blocks[0], ...doc, block_index: 0, start_offset: 0, end_offset: 3, exact: 'abc' },
    rect: { top: 100, bottom: 120, left: 100, right: 200, width: 100, height: 20 },
    source,
  } as unknown as SelectionResult;
  await mount(createElement(ActionDock, { selection, onSaved: vi.fn(), onCancel }));
  stub(window, 'scrollY', 200);
  await act(async () => void window.dispatchEvent(new Event('scroll')));
  expect(onCancel).toHaveBeenCalledTimes(times);
});

it('says when a passage is too long for one note', () => {
  const long = 'x'.repeat(MAX_PASSAGE_CHARS);
  const longDoc = {
    ...doc,
    blocks: [0, 1].map((i) => ({ ...blocks[0], block_index: i, text: long })),
  } as CanonicalDocument;
  const whole = { blockIndex: 0, offset: 0 };
  expect(buildPassage(longDoc, { blockIndex: 1, offset: 5 }, whole)?.truncated).toBe(true);
  expect(buildPassage(longDoc, whole, { blockIndex: 0, offset: 9 })?.truncated).toBeUndefined();
});

/* One note across three blocks, with a picture skipped and an end marker after it. */
const piece = (block_index: number, start_offset: number, end_offset: number) => ({
  block_index,
  start_offset,
  end_offset,
});
const stored = (block: number, from: number, to: number) => ({
  ...piece(block, from, to),
  source_cts_hash: doc.cts_hash,
  relative_progress: 0,
  exact: TEXTS[block].slice(from, to),
  prefix: '',
  suffix: '',
});
function note(overrides: Partial<VisibleAnnotation> = {}): VisibleAnnotation {
  return {
    id: 'n1',
    doc_hash: doc.cts_hash,
    group_id: 'local-circle',
    author_id: 'reader-me',
    type: 'comment',
    body_text: 'A thought',
    anchor: stored(0, 5, 20),
    continuation: [stored(2, 0, 20), stored(3, 0, 5)],
    created_at: 0,
    local_block_index: 0,
    local_start_offset: 5,
    local_end_offset: 20,
    local_continuation: [piece(2, 0, 20), piece(3, 0, 5)],
    ...overrides,
  } as VisibleAnnotation;
}

const noop = () => {};
function canvas(anns: VisibleAnnotation[], extra: Partial<ComponentProps<typeof ReaderCanvas>>) {
  return createElement(ReaderCanvas, {
    loading: false,
    loadError: null,
    hasDoc: true,
    activeChapterIndex: 0,
    chapterBlocks: blocks.filter((b) => b.kind !== 'image'),
    prefs: { ...DEFAULT_READER_PREFS, readingMode: 'scroll' },
    assetUrls: {},
    annotationsById: new Map(anns.map((a) => [a.id, a])),
    annotationsByBlock: new Map([[0, anns]]),
    activeThread: null,
    hasSelection: false,
    isLegacyDoc: false,
    legacyBannerDismissed: true,
    hintDismissed: true,
    currentPage: 0,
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
    ...extra,
  });
}

const marks = (host: HTMLElement) =>
  Array.from(host.querySelectorAll('mark'), (m) => [
    m.closest<HTMLElement>('[data-block-index]')!.dataset.blockIndex,
    m.textContent,
  ]);

describe('a saved passage', () => {
  it('marks every block it covers, and any mark opens the same note', async () => {
    const onToggleThread = vi.fn();
    const host = await mount(canvas([note()], { onToggleThread }));
    expect(marks(host)).toEqual([
      ['0', TEXTS[0].slice(5)],
      ['2', TEXTS[2]],
      ['3', TEXTS[3].slice(0, 5)],
    ]);
    // The keyboard trigger appears once, on the first block.
    expect(host.querySelectorAll('.marge-thread-trigger')).toHaveLength(1);
    for (const mark of host.querySelectorAll('mark')) {
      await act(async () => mark.click());
    }
    expect(onToggleThread.mock.calls.map(([next]) => next)).toEqual(
      [0, 2, 3].map((blockIndex) => ({ blockIndex, annotationIds: ['n1'] }))
    );
  });

  it('shows every mark as active while its note is open under another block', async () => {
    const host = await mount(
      canvas([note()], { activeThread: { blockIndex: 3, annotationIds: ['n1'] } })
    );
    expect(host.querySelectorAll('mark[data-active]')).toHaveLength(3);
  });

  it('paints nothing for an empty end marker', async () => {
    const host = await mount(
      canvas([note({ local_continuation: [piece(2, 20, 20)] })], {})
    );
    expect(marks(host)).toEqual([['0', TEXTS[0].slice(5)]]);
  });

  it('is counted once in circle notes and commentary', async () => {
    const byBlock = new Map([[0, [note({ type: 'voice' })]]]);
    expect(circleChapterNotes(byBlock, 0, 3, 3, () => false)).toHaveLength(1);
    expect(mostAnnotatedBlock(byBlock, 0, 3, 3, () => false)).toEqual({ blockIndex: 0, count: 1 });
    let queue: VisibleAnnotation[] = [];
    function Harness() {
      queue = useCommentaryMode(byBlock).queue;
      return null;
    }
    await mount(createElement(Harness));
    expect(queue).toHaveLength(1);
  });

  it('exports each paragraph as its own quoted line, once', () => {
    const markdown = (notes: VisibleAnnotation[]) =>
      notesToMarkdown({
        title: 'Test',
        scopeLabel: 'All',
        groups: [{ title: 'One', notes }],
        roster: {},
        now: 0,
      } as unknown as Parameters<typeof notesToMarkdown>[0]);
    expect(markdown([note()])).toContain(
      `> ${TEXTS[0].slice(5)}\n>\n> ${TEXTS[2]}\n>\n> ${TEXTS[3].slice(0, 5)}\n\nA thought`
    );
    expect(markdown([note()]).match(/^### /gm)).toHaveLength(1);
    expect(markdown([note({ continuation: undefined })])).toContain(
      `> ${TEXTS[0].slice(5)}\n\nA thought`
    );
  });
});
