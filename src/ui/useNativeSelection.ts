import { useEffect, useRef } from 'react';
import type { CanonicalDocument } from '../core/types';
import { computeOffsetInBlock } from './domOffsets';
import { extractCtsAnchor } from './readerHelpers';
import type { SelectionResult } from './useOneSwipe';

/** Nearest rendered block element for a selection boundary, if it sits in book text. */
function blockElementFor(node: Node | null): HTMLElement | null {
  let current: Node | null = node;
  while (current) {
    if (current instanceof HTMLElement && current.dataset.blockIndex !== undefined) {
      return current;
    }
    current = current.parentNode;
  }
  return null;
}

/**
 * Turn a native DOM selection inside the reading canvas into the same anchor the swipe
 * gesture produces. Only a selection wholly inside one block is supported; crossing block
 * boundaries returns null because an annotation anchor names a single block.
 */
export function selectionResultFromRange(
  container: HTMLElement,
  doc: CanonicalDocument,
  range: Range
): SelectionResult | null {
  if (range.collapsed) return null;
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
    return null;
  }
  const startBlock = blockElementFor(range.startContainer);
  const endBlock = blockElementFor(range.endContainer);
  if (!startBlock || startBlock !== endBlock || !container.contains(startBlock)) return null;
  const blockIndex = Number(startBlock.dataset.blockIndex);
  if (!Number.isFinite(blockIndex)) return null;

  const startOffset = computeOffsetInBlock(startBlock, range.startContainer, range.startOffset);
  const endOffset = computeOffsetInBlock(startBlock, range.endContainer, range.endOffset);
  const start = Math.min(startOffset, endOffset);
  const end = Math.max(startOffset, endOffset);
  if (start >= end) return null;

  const anchor = extractCtsAnchor(doc, blockIndex, start, end);
  if (!anchor) return null;

  const box =
    typeof range.getBoundingClientRect === 'function'
      ? range.getBoundingClientRect()
      : ({ width: 0, height: 0, top: 0, bottom: 0, left: 0, right: 0 } as DOMRect);
  const blockBox = startBlock.getBoundingClientRect();
  const rect = box.width > 0 || box.height > 0 ? box : blockBox;
  return {
    anchor,
    rect: {
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
      width: rect.width,
      height: rect.height,
    },
  };
}

export interface UseNativeSelectionOptions {
  container: HTMLElement | null;
  doc: CanonicalDocument | null;
  enabled: boolean;
  onSelect: (result: SelectionResult) => void;
}

/**
 * Bridges touch long-press / native handle selections to the passage action menu. The
 * reading canvas is selectable on purpose (see .marge-reader-canvas in index.css), so
 * selectionchange fires while the OS selects a word and as the handles are dragged.
 */
export function useNativeSelection({
  container,
  doc,
  enabled,
  onSelect,
}: UseNativeSelectionOptions): void {
  const docRef = useRef(doc);
  docRef.current = doc;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    if (!container) return;
    let lastKey = '';

    const handleSelectionChange = () => {
      if (!enabledRef.current || !docRef.current) return;
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        lastKey = '';
        return;
      }
      const range = selection.getRangeAt(0);
      const result = selectionResultFromRange(container, docRef.current, range);
      if (!result) {
        lastKey = '';
        return;
      }
      const key = `${result.anchor.block_index}:${result.anchor.start_offset}:${result.anchor.end_offset}`;
      if (key === lastKey) return;
      lastKey = key;
      onSelectRef.current(result);
    };

    document.addEventListener('selectionchange', handleSelectionChange);
    return () => document.removeEventListener('selectionchange', handleSelectionChange);
  }, [container]);
}
