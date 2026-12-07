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
