/**
 * Mapping between rendered DOM positions and `block.text` offsets.
 *
 * `<br>` counts as one character ("\n"). Table cells carry `data-cts-start` because their
 * separators are not in the DOM. Anything under `data-cts-skip` is reader UI, not book text.
 */
import type { InlineNode } from '../core/types';

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const SHOW_ELEMENT_AND_TEXT = 0x1 | 0x4;

function isSkipped(node: Node): boolean {
  const el = node.nodeType === ELEMENT_NODE ? (node as Element) : node.parentElement;
  return Boolean(el?.closest('[data-cts-skip]'));
}

function walk(root: Node): TreeWalker {
  return root.ownerDocument!.createTreeWalker(root, SHOW_ELEMENT_AND_TEXT);
}

/** The book's text nodes inside `root`, in order. */
export function contentTextNodes(root: Node): Text[] {
  if (root.nodeType === TEXT_NODE) return isSkipped(root) ? [] : [root as Text];
  const walker = walk(root);
  const out: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === TEXT_NODE && !isSkipped(node)) out.push(node as Text);
  }
  return out;
}

/** Offset into `block.text` of a DOM position (a Range boundary) inside `blockEl`. */
export function computeOffsetInBlock(
  blockEl: Element,
  targetNode: Node,
  targetOffset: number
): number {
  const isTextTarget = targetNode.nodeType === TEXT_NODE;
  // For an element boundary, stop at the child it points to, or on leaving the element.
  const boundaryChild = isTextTarget ? null : (targetNode.childNodes[targetOffset] ?? null);

  const walker = walk(blockEl);
  let total = 0;
  let enteredTarget = targetNode === blockEl;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!isTextTarget && !boundaryChild) {
      if (targetNode.contains(node)) enteredTarget = true;
      else if (enteredTarget) return total;
    }
    const skipped = isSkipped(node);
    if (!skipped && node.nodeType === ELEMENT_NODE) {
      const cellStart = (node as Element).getAttribute('data-cts-start');
      if (cellStart !== null) total = Number(cellStart);
    }
    if (node === boundaryChild) return total;
    if (skipped) continue;
    if (node.nodeType === TEXT_NODE) {
      const length = (node as Text).length;
      if (node === targetNode) return total + Math.max(0, Math.min(length, targetOffset));
      total += length;
    } else if ((node as Element).tagName === 'BR') {
      total += 1;
    }
  }
  return total;
}

/**
 * The DOM position of a `block.text` offset inside `blockEl`: the inverse of
 * `computeOffsetInBlock`. With bias 'start' an offset on a node boundary lands at the start of
 * the following text node; with 'end', at the end of the preceding one.
 */
export function domPositionAtOffset(
  blockEl: Element,
  offset: number,
  bias: 'start' | 'end' = 'start'
): { node: Node; offset: number } | null {
  const walker = walk(blockEl);
  let total = 0;
  let last: Text | null = null;
  // The end of a text node exactly at `offset`, for when no text node starts there (a <br>).
  let endingHere: { node: Node; offset: number } | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (isSkipped(node)) continue;
    if (node.nodeType === ELEMENT_NODE) {
      const cellStart = (node as Element).getAttribute('data-cts-start');
      if (cellStart !== null) total = Number(cellStart);
      if ((node as Element).tagName === 'BR') total += 1;
      continue;
    }
    if (node.nodeType !== TEXT_NODE) continue;
    const text = node as Text;
    const length = text.length;
    const inside = bias === 'start' ? offset < total + length : offset <= total + length;
    if (offset >= total && inside) return { node: text, offset: offset - total };
    // A BR or a cell jump can skip past the offset: snap to the next text.
    if (offset < total) return endingHere ?? { node: text, offset: 0 };
    endingHere = offset === total + length ? { node: text, offset: length } : null;
    total += length;
    last = text;
  }
  return last ? { node: last, offset: last.length } : null;
}

/** A Range over `[start, end)` of `block.text` inside `blockEl`, or null when it has no text. */
export function rangeForOffsets(blockEl: Element, start: number, end: number): Range | null {
  const from = domPositionAtOffset(blockEl, start, 'start');
  const to = domPositionAtOffset(blockEl, Math.max(start, end), 'end');
  if (!from || !to) return null;
  const range = blockEl.ownerDocument.createRange();
  try {
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
  } catch {
    return null;
  }
  return range;
}

/** Length of the book text inside `blockEl`, counted as `block.text` counts it. */
export function blockTextLength(blockEl: Element): number {
  return computeOffsetInBlock(blockEl, blockEl, blockEl.childNodes.length);
}

/** The part of an inline tree covering `[from, to)` of its flattened text. */
export function sliceInlines(nodes: InlineNode[], from: number, to: number): InlineNode[] {
  const out: InlineNode[] = [];
  let pos = 0;
  const visit = (node: InlineNode): InlineNode | null => {
    if (node.type === 'text' || node.type === 'code') {
      const start = pos;
      pos += node.text.length;
      const text = node.text.slice(Math.max(0, from - start), Math.max(0, to - start));
      return text ? { ...node, text } : null;
    }
    if (node.type === 'br') {
      const start = pos;
      pos += 1;
      return start >= from && start < to ? node : null;
    }
    const children = node.children.map(visit).filter((c): c is InlineNode => c !== null);
    return children.length > 0 ? { ...node, children } : null;
  };
  for (const node of nodes) {
    const sliced = visit(node);
    if (sliced) out.push(sliced);
  }
  return out;
}
