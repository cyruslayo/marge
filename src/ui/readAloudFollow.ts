/**
 * Layout helpers that keep read-aloud in step with what is on screen: where to start (the
 * first word visible), which page shows the words being spoken, and the sentence highlight.
 */
import { blockTextLength, rangeForOffsets } from './domOffsets';
import { blockPageSpan } from './readingPosition';

export interface ReadAloudStartPoint {
  blockIndex: number;
  charOffset: number;
}

type RectLike = { left: number; top: number; right: number; bottom: number };

/** Column of the paginated track that a client x-coordinate falls in. */
export function pageForLeft(left: number, trackLeft: number, stride: number): number {
  if (stride <= 0) return 0;
  return Math.max(0, Math.floor((left - trackLeft + 1) / stride));
}

/** The first painted box of a range: where its text begins on screen. */
export function firstRangeRect(range: Range): RectLike | null {
  const rects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : [];
  const painted = rects.find((rect) => rect.width > 0 || rect.height > 0);
  if (painted) return painted;
  const box = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
  if (!box || (box.width === 0 && box.height === 0 && box.left === 0 && box.top === 0)) return null;
  return box;
}

/** Where a single character of a block sits on screen. */
export function charRect(blockEl: Element, offset: number): RectLike | null {
  const range = rangeForOffsets(blockEl, offset, offset + 1);
  return range ? firstRangeRect(range) : null;
}

/** Smallest offset in `[0, length)` whose character passes `visible`; text order is layout order. */
export function firstVisibleOffset(length: number, visible: (offset: number) => boolean): number {
  let lo = 0;
  let hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (visible(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export type ReadAloudViewport =
  | { mode: 'paginated'; currentPage: number; stride: number }
  | { mode: 'scroll'; topOffset: number };

/**
 * The first word on screen: the first readable block that reaches the visible page (or the
 * scroll view), and the first of its characters that is actually visible. A paragraph that
 * began on an earlier page starts mid-way, at the top of this page.
 */
export function findReadAloudStart(
  article: HTMLElement,
  viewport: ReadAloudViewport,
  isReadable: (blockIndex: number) => boolean
): ReadAloudStartPoint | null {
  const trackLeft = article.getBoundingClientRect().left;
  const blocks = Array.from(article.querySelectorAll<HTMLElement>('[data-block-index]'));
  for (const el of blocks) {
    const blockIndex = Number(el.dataset.blockIndex);
    if (!Number.isFinite(blockIndex) || !isReadable(blockIndex)) continue;
    const rect = el.getBoundingClientRect();
    let startsBefore: boolean;
    let isCharVisible: (offset: number) => boolean;
    if (viewport.mode === 'paginated') {
      const [first, last] = blockPageSpan(rect, trackLeft, viewport.stride);
      if (last < viewport.currentPage) continue;
      startsBefore = first < viewport.currentPage;
      isCharVisible = (offset) => {
        const box = charRect(el, offset);
        return !box || pageForLeft(box.left, trackLeft, viewport.stride) >= viewport.currentPage;
      };
    } else {
      if (rect.bottom <= viewport.topOffset) continue;
      startsBefore = rect.top < viewport.topOffset;
      isCharVisible = (offset) => {
        const box = charRect(el, offset);
        return !box || box.top >= viewport.topOffset - 2;
      };
    }
    if (!startsBefore) return { blockIndex, charOffset: 0 };
    const length = blockTextLength(el);
    const offset = firstVisibleOffset(length, isCharVisible);
    return { blockIndex, charOffset: Math.min(offset, length) };
  }
  return null;
}

interface HighlightConstructorLike {
  new (...ranges: AbstractRange[]): unknown;
}

interface CssWithHighlights {
  highlights?: {
    set(name: string, highlight: unknown): void;
    delete(name: string): boolean;
  };
}

const HIGHLIGHT_NAME = 'read-aloud';
const WORD_HIGHLIGHT_NAME = 'read-aloud-word';

/** True when the browser can paint a sentence highlight without touching the DOM. */
export function canHighlightSentences(): boolean {
  const cssObj = (globalThis as unknown as { CSS?: CssWithHighlights }).CSS;
  const ctor = (globalThis as unknown as { Highlight?: HighlightConstructorLike }).Highlight;
  return Boolean(cssObj?.highlights && typeof ctor === 'function');
}

export function setReadAloudHighlight(range: Range): void {
  const cssObj = (globalThis as unknown as { CSS?: CssWithHighlights }).CSS;
  const ctor = (globalThis as unknown as { Highlight?: HighlightConstructorLike }).Highlight;
  if (!cssObj?.highlights || typeof ctor !== 'function') return;
  cssObj.highlights.set(HIGHLIGHT_NAME, new ctor(range));
}

export function setReadAloudWordHighlight(range: Range): void {
  const cssObj = (globalThis as unknown as { CSS?: CssWithHighlights }).CSS;
  const ctor = (globalThis as unknown as { Highlight?: HighlightConstructorLike }).Highlight;
  if (!cssObj?.highlights || typeof ctor !== 'function') return;
  cssObj.highlights.set(WORD_HIGHLIGHT_NAME, new ctor(range));
}

export function clearReadAloudWordHighlight(): void {
  const cssObj = (globalThis as unknown as { CSS?: CssWithHighlights }).CSS;
  cssObj?.highlights?.delete(WORD_HIGHLIGHT_NAME);
}

export function clearReadAloudHighlight(): void {
  const cssObj = (globalThis as unknown as { CSS?: CssWithHighlights }).CSS;
  cssObj?.highlights?.delete(HIGHLIGHT_NAME);
  cssObj?.highlights?.delete(WORD_HIGHLIGHT_NAME);
}
