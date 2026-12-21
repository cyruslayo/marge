/**
 * DOM side of multi-block passages, shared by the swipe gesture and native selection:
 * where a point falls in the rendered book, and which ranges cover an anchored passage.
 */

import { buildPassageAnchors, type PassagePoint } from '../core/passage';
import type { CanonicalDocument, SyncedAnnotationAnchor } from '../core/types';
import { computeOffsetInBlock, contentTextNodes, rangeForOffsets } from './domOffsets';

export interface Passage {
  anchor: SyncedAnnotationAnchor;
  continuation?: SyncedAnnotationAnchor[];
  /** The selection was longer than one note can hold, so its end was left out. */
  truncated?: boolean;
}

export interface DomPoint {
  node: Node;
  offset: number;
}

interface CaretPositionLike {
  offsetNode: Node;
  offset: number;
}

interface DocumentWithCaretApis {
  caretPositionFromPoint?: (x: number, y: number) => CaretPositionLike | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
}

export function getCaretPoint(x: number, y: number): DomPoint | null {
  const doc = document as unknown as DocumentWithCaretApis;
  if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(x, y);
    if (pos && pos.offsetNode) {
      return { node: pos.offsetNode, offset: pos.offset };
    }
  }
  if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(x, y);
    if (range) {
      return { node: range.startContainer, offset: range.startOffset };
    }
  }
  return null;
}

/** Nearest rendered block element for a DOM position, if it sits in a block. */
export function findBlockElement(node: Node | null): HTMLElement | null {
  let current: Node | null = node;
  while (current) {
    if (current instanceof HTMLElement && current.dataset.blockIndex !== undefined) {
      return current;
    }
    current = current.parentNode;
  }
  return null;
}

export function pointInPassage(blockEl: HTMLElement, at: DomPoint): PassagePoint {
  return {
    blockIndex: Number(blockEl.dataset.blockIndex),
    offset: computeOffsetInBlock(blockEl, at.node, at.offset),
  };
}

/** Anchors between two points given in either order, noting whether the limit cut them short. */
export function buildPassage(
  doc: CanonicalDocument,
  a: PassagePoint,
  b: PassagePoint
): Passage | null {
  const passage = buildPassageAnchors(doc, a, b);
  if (!passage) return null;
  const last = passage.continuation?.at(-1) ?? passage.anchor;
  const end =
    a.blockIndex > b.blockIndex || (a.blockIndex === b.blockIndex && a.offset > b.offset) ? a : b;
  const rest = buildPassageAnchors(
    doc,
    { blockIndex: last.block_index, offset: last.end_offset },
    end
  );
  return rest ? { ...passage, truncated: true } : passage;
}

/** The passage a DOM range inside the reading canvas covers, or null when it holds no book text. */
export function passageFromRange(
  container: HTMLElement,
  doc: CanonicalDocument,
  range: Range
): Passage | null {
  if (range.collapsed) return null;
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
    return null;
  }
  const startBlock = findBlockElement(range.startContainer);
  const endBlock = findBlockElement(range.endContainer);
  let first = startBlock;
  let last = endBlock;
  // A boundary between blocks takes the whole of the nearest block the range does cover.
  if (!first || !last) {
    const covered = Array.from(
      container.querySelectorAll<HTMLElement>('[data-block-index]')
    ).filter((el) => range.intersectsNode(el));
    first ??= covered[0] ?? null;
    last ??= covered.at(-1) ?? null;
  }
  if (!first || !last) return null;

  const from = startBlock
    ? pointInPassage(first, { node: range.startContainer, offset: range.startOffset })
    : { blockIndex: Number(first.dataset.blockIndex), offset: 0 };
  const to = endBlock
    ? pointInPassage(last, { node: range.endContainer, offset: range.endOffset })
    : { blockIndex: Number(last.dataset.blockIndex), offset: Number.MAX_SAFE_INTEGER };
  return buildPassage(doc, from, to);
}

/** One range per anchored piece, so what is painted is exactly what would be saved. */
export function passageRanges(container: HTMLElement, passage: Passage): Range[] {
  const blocks = new Map(
    Array.from(container.querySelectorAll<HTMLElement>('[data-block-index]'), (el) => [
      Number(el.dataset.blockIndex),
      el,
    ])
  );
  return [passage.anchor, ...(passage.continuation ?? [])].flatMap((piece) => {
    const el = blocks.get(piece.block_index);
    const range = el && rangeForOffsets(el, piece.start_offset, piece.end_offset);
    return range ? [range] : [];
  });
}

/** The box around several ranges. */
export function rangesRect(ranges: Range[], fallback: Element) {
  const boxes = ranges
    .map((r) => (typeof r.getBoundingClientRect === 'function' ? r.getBoundingClientRect() : null))
    .filter((b): b is DOMRect => Boolean(b && (b.width > 0 || b.height > 0)));
  if (boxes.length === 0) boxes.push(fallback.getBoundingClientRect());
  const top = Math.min(...boxes.map((b) => b.top));
  const bottom = Math.max(...boxes.map((b) => b.bottom));
  const left = Math.min(...boxes.map((b) => b.left));
  const right = Math.max(...boxes.map((b) => b.right));
  return { top, bottom, left, right, width: right - left, height: bottom - top };
}

/*
 * Columns. In paginated mode a block can continue across columns, and its bounding box then
 * covers other pages too, so everything below works on the fragments inside one column.
 */

interface Band {
  left: number;
  right: number;
}

interface Fragment {
  el: HTMLElement;
  rect: DOMRect;
  /** The block's own start / end is in this fragment, not on another page. */
  isFirst: boolean;
  isLast: boolean;
}

function fragmentsOf(el: HTMLElement): Fragment[] {
  const rects = Array.from(el.getClientRects());
  if (!rects.length) rects.push(el.getBoundingClientRect());
  return rects.map((rect, i) => ({
    el,
    rect,
    isFirst: i === 0,
    isLast: i === rects.length - 1,
  }));
}

// A box with no width has not been laid out, so there is nothing to rule out or clamp to.
const inBand = (rect: DOMRect, band: Band) =>
  band.right <= band.left || (rect.right > band.left && rect.left < band.right);

const clampInto = (x: number, { left, right }: Band) =>
  right > left ? Math.max(left + 1, Math.min(right - 1, x)) : x;

/** Text blocks' fragments in the column, in reading order. */
function columnFragments(container: HTMLElement, band: Band): Fragment[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[data-block-index]:not(hr):not(figure)')
  )
    .flatMap(fragmentsOf)
    .filter((f) => inBand(f.rect, band));
}

/** The book-text position under a point, only if it really is inside `blockEl`. */
function caretIn(blockEl: HTMLElement, x: number, y: number): DomPoint | null {
  const caret = getCaretPoint(x, y);
  if (!caret || findBlockElement(caret.node) !== blockEl) return null;
  const el = caret.node instanceof Element ? caret.node : caret.node.parentElement;
  return el?.closest('[data-cts-skip]') ? null : caret;
}

/** Where a fragment's text starts or ends. */
function fragmentEdge({ el, rect, isFirst, isLast }: Fragment, edge: 'start' | 'end') {
  if (edge === 'start' ? !isFirst : !isLast) {
    return edge === 'start'
      ? caretIn(el, rect.left + 1, rect.top + 1)
      : caretIn(el, rect.right - 1, rect.bottom - 1);
  }
  const nodes = contentTextNodes(el);
  const node = edge === 'start' ? nodes[0] : nodes.at(-1);
  return node ? { node, offset: edge === 'start' ? 0 : node.length } : null;
}

/**
 * The far end of a drag that began at `startX` in `startBlock`. It stays in that column (in
 * paginated mode, the page on screen): margins count as the nearest end of the line, gaps as
 * the nearest block edge, and beyond the first or last block as the column's own start or end.
 */
export function resolveDragEnd(
  container: HTMLElement,
  startBlock: HTMLElement,
  startX: number,
  x: number,
  y: number
): PassagePoint | null {
  const distance = (r: DOMRect) => Math.max(r.left - startX, startX - r.right, 0);
  const band = fragmentsOf(startBlock).reduce((best, f) =>
    distance(f.rect) < distance(best.rect) ? f : best
  ).rect;
  const columnX = clampInto(x, band);
  const holds = (f: Fragment) => y >= f.rect.top && y <= f.rect.bottom && inBand(f.rect, band);
  const at = (f: Fragment) => caretIn(f.el, clampInto(columnX, f.rect), y);
  const done = (f: Fragment, caret: DomPoint | null) => caret && pointInPassage(f.el, caret);

  // A direct lookup first, so a long chapter is not measured on every frame.
  const under = findBlockElement(getCaretPoint(columnX, y)?.node ?? null);
  if (under && container.contains(under)) {
    const fragment = fragmentsOf(under).find(holds);
    const caret = fragment && at(fragment);
    if (fragment && caret) return done(fragment, caret);
  }

  const column = columnFragments(container, band);
  const over = column.find(holds);
  if (over) return done(over, at(over));
  const above = [...column].reverse().find((f) => f.rect.bottom < y);
  if (above) return done(above, fragmentEdge(above, 'end'));
  const below = column.find((f) => f.rect.top > y);
  return below ? done(below, fragmentEdge(below, 'start')) : null;
}

/**
 * A paginated selection cut down to the page on screen. A mouse drag that starts in the page
 * margin anchors itself in an earlier, hidden column. Null when the page holds no text.
 */
export function clipRangeToPage(container: HTMLElement, range: Range): Range | null {
  const page = container.parentElement?.getBoundingClientRect();
  if (!page || page.width <= 0) return range;
  const column = columnFragments(container, page);
  // An edge that cannot be looked up (a menu lies over it) gives way to the next one in.
  let first: DomPoint | null = null;
  let last: DomPoint | null = null;
  for (let i = 0; i < column.length && !first; i++) first = fragmentEdge(column[i], 'start');
  for (let i = column.length - 1; i >= 0 && !last; i--) last = fragmentEdge(column[i], 'end');
  if (!first || !last) return null;
  const shown = document.createRange();
  shown.setStart(first.node, first.offset);
  shown.setEnd(last.node, last.offset);
  const clipped = range.cloneRange();
  if (range.compareBoundaryPoints(Range.START_TO_START, shown) < 0) {
    clipped.setStart(first.node, first.offset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, shown) > 0) {
    clipped.setEnd(last.node, last.offset);
  }
  return clipped;
}
