import { useEffect, useRef } from 'react';
import type { CanonicalDocument } from '../core/types';
import {
  clipRangeToPage,
  findBlockElement,
  passageFromRange,
  rangesRect,
} from './domPassage';
import type { SelectionResult } from './useOneSwipe';

function isInsideActionDock(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('[data-action-dock="true"]'));
}

/**
 * Turn a native DOM selection inside the reading canvas into the same passage the swipe
 * gesture produces.
 */
export function selectionResultFromRange(
  container: HTMLElement,
  doc: CanonicalDocument,
  range: Range
): SelectionResult | null {
  const passage = passageFromRange(container, doc, range);
  if (!passage) return null;
  return {
    ...passage,
    source: 'native',
    rect: rangesRect([range], findBlockElement(range.startContainer) ?? container),
  };
}

export interface UseNativeSelectionOptions {
  container: HTMLElement | null;
  doc: CanonicalDocument | null;
  enabled: boolean;
  onSelect: (result: SelectionResult) => void;
  onClear?: () => void;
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
  onClear,
}: UseNativeSelectionOptions): void {
  const docRef = useRef(doc);
  docRef.current = doc;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onClearRef = useRef(onClear);
  onClearRef.current = onClear;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const emittedRef = useRef(false);
  const lastKeyRef = useRef('');
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!enabled) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      emittedRef.current = false;
      lastKeyRef.current = '';
    }
  }, [enabled]);

  useEffect(() => {
    if (!container) return;

    let touchDragging = false;
    let mouseDragging = false;
    let pointerInsideDock = false;
    // A mouse drag that starts in the page margin, outside the canvas, selects natively.
    let viaMouse = false;

    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const evaluateSelection = () => {
      timerRef.current = null;
      if (!enabledRef.current || !docRef.current) return;
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        lastKeyRef.current = '';
        if (emittedRef.current && !pointerInsideDock && !isInsideActionDock(document.activeElement)) {
          emittedRef.current = false;
          onClearRef.current?.();
        }
        return;
      }
      let range: Range | null = selection.getRangeAt(0);
      if (container.classList.contains('marge-paginated-track')) {
        range = clipRangeToPage(container, range);
      }
      const result = range && selectionResultFromRange(container, docRef.current, range);
      if (!result) {
        lastKeyRef.current = '';
        if (emittedRef.current) {
          emittedRef.current = false;
          onClearRef.current?.();
        }
        return;
      }
      const end = result.continuation?.at(-1) ?? result.anchor;
      const key = `${result.anchor.block_index}:${result.anchor.start_offset}:${end.block_index}:${end.end_offset}:${result.truncated ?? false}`;
      if (emittedRef.current && key === lastKeyRef.current) return;
      lastKeyRef.current = key;
      emittedRef.current = true;
      onSelectRef.current(viaMouse ? { ...result, viaMouse } : result);
    };

    const handleSelectionChange = () => {
      if (!enabledRef.current || !docRef.current) return;
      clearTimer();
      const dragging = touchDragging || mouseDragging;
      const selection = window.getSelection();
      const collapsed = !selection || selection.rangeCount === 0 || selection.isCollapsed;
      if (collapsed && !dragging && !pointerInsideDock) {
        evaluateSelection();
        return;
      }
      // The menu waits for the mouse button; touch handles update it as they move.
      if (mouseDragging && viaMouse) return;
      timerRef.current = window.setTimeout(evaluateSelection, dragging ? 160 : 60);
    };

    const handleTouchStart = (e: Event) => {
      touchDragging = true;
      viaMouse = false;
      if (isInsideActionDock(e.target)) {
        pointerInsideDock = true;
      }
    };

    const handleTouchEnd = () => {
      touchDragging = false;
      pointerInsideDock = false;
      clearTimer();
      if (enabledRef.current && docRef.current) {
        timerRef.current = window.setTimeout(evaluateSelection, 80);
      }
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      mouseDragging = true;
      viaMouse = true;
      if (isInsideActionDock(e.target)) {
        pointerInsideDock = true;
      }
    };

    const handlePointerEnd = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      mouseDragging = false;
      pointerInsideDock = false;
      clearTimer();
      if (enabledRef.current && docRef.current) {
        timerRef.current = window.setTimeout(evaluateSelection, 80);
      }
    };

    document.addEventListener('selectionchange', handleSelectionChange);
    document.addEventListener('touchstart', handleTouchStart, { passive: true, capture: true });
    document.addEventListener('touchend', handleTouchEnd, { passive: true, capture: true });
    document.addEventListener('touchcancel', handleTouchEnd, { passive: true, capture: true });
    document.addEventListener('pointerdown', handlePointerDown, { passive: true, capture: true });
    document.addEventListener('pointerup', handlePointerEnd, { passive: true, capture: true });
    document.addEventListener('pointercancel', handlePointerEnd, { passive: true, capture: true });

    return () => {
      clearTimer();
      document.removeEventListener('selectionchange', handleSelectionChange);
      document.removeEventListener('touchstart', handleTouchStart, { capture: true });
      document.removeEventListener('touchend', handleTouchEnd, { capture: true });
      document.removeEventListener('touchcancel', handleTouchEnd, { capture: true });
      document.removeEventListener('pointerdown', handlePointerDown, { capture: true });
      document.removeEventListener('pointerup', handlePointerEnd, { capture: true });
      document.removeEventListener('pointercancel', handlePointerEnd, { capture: true });
    };
  }, [container]);
}
