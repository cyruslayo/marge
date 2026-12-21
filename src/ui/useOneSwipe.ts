import { useCallback, useEffect, useRef } from 'react';
import type { CanonicalDocument, SyncedAnnotationAnchor } from '../core/types';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import { computeOffsetInBlock, contentTextNodes } from './domOffsets';
import { extractCtsAnchor } from './readerHelpers';

export type SwipeState = 'IDLE' | 'PENDING' | 'SCROLLING' | 'SELECTING';

export interface SelectionRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface SelectionResult {
  anchor: SyncedAnnotationAnchor;
  rect: SelectionRect;
  /** How the selection was initiated so native collapses only dismiss native docks. */
  source?: 'swipe' | 'native' | 'keyboard' | 'highlight';
  /** A native selection drawn with a mouse, so the menu floats beside it as for a swipe. */
  viaMouse?: boolean;
  /** Chosen with the keyboard, so the action menu should take focus. */
  viaKeyboard?: boolean;
  /** The reader's own plain highlights under a tap; the menu then offers to remove them. */
  highlights?: VisibleAnnotation[];
}

interface CaretPositionLike {
  offsetNode: Node;
  offset: number;
}

interface DocumentWithCaretApis {
  caretPositionFromPoint?: (x: number, y: number) => CaretPositionLike | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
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

const EDGE_GUARD_PX = 24;
const SLOP_PX = 10;
const DIAGONAL_FALLBACK_PX = 18;
const ANGLE_RATIO = 1.15;

// Only a fallback active-swipe selection lives in the native Selection. Touch long-press
// selections also use window.getSelection(), so clearing the swipe must not clear those.
let usingFallbackSelection = false;

export function clearNativeSelection(): void {
  try {
    window.getSelection()?.removeAllRanges();
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest('.marge-reader-canvas')) {
      active.blur();
    }
  } catch {
    // Selection may be unavailable in a detached or test document.
  }
}

export function clearActiveSwipeHighlight(): void {
  const cssObj = (globalThis as unknown as { CSS?: CssWithHighlights }).CSS;
  const deleted = cssObj?.highlights?.delete('active-swipe');
  if (deleted && typeof document !== 'undefined') {
    const canvas = document.querySelector<HTMLElement>('.marge-reader-canvas');
    if (canvas) {
      canvas.classList.add('marge-repaint-flush');
      void canvas.offsetHeight;
      canvas.classList.remove('marge-repaint-flush');
    }
  }
  if (usingFallbackSelection) {
    usingFallbackSelection = false;
    clearNativeSelection();
  }
}

/** Mark a whole passage, for selections made without a swipe. */
export function highlightPassage(element: Element): void {
  const range = element.ownerDocument.createRange();
  range.selectNodeContents(element);
  setActiveSwipeHighlight(range);
}

function setActiveSwipeHighlight(range: Range): void {
  const cssObj = (globalThis as unknown as { CSS?: CssWithHighlights }).CSS;
  const HighlightCtor = (
    globalThis as unknown as { Highlight?: HighlightConstructorLike }
  ).Highlight;
  if (cssObj?.highlights && HighlightCtor) {
    cssObj.highlights.set('active-swipe', new HighlightCtor(range));
    usingFallbackSelection = false;
    return;
  }
  const sel = window.getSelection();
  if (sel) {
    sel.removeAllRanges();
    sel.addRange(range);
    usingFallbackSelection = true;
  }
}

function getCaretPoint(x: number, y: number): { node: Node; offset: number } | null {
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

function findBlockElement(node: Node | null): HTMLElement | null {
  let curr: Node | null = node;
  while (curr) {
    if (curr instanceof HTMLElement && curr.dataset.blockIndex !== undefined) {
      return curr;
    }
    curr = curr.parentNode;
  }
  return null;
}

function getFirstTextNode(root: Node): Text | null {
  return contentTextNodes(root)[0] ?? null;
}

function getLastTextNode(root: Node): Text | null {
  return contentTextNodes(root).at(-1) ?? null;
}

function resolveTextPointInBlock(
  blockEl: HTMLElement,
  rawNode: Node,
  rawOffset: number
): { node: Text; offset: number } | null {
  if (rawNode.nodeType === Node.TEXT_NODE && blockEl.contains(rawNode)) {
    const textNode = rawNode as Text;
    const clamped = Math.max(0, Math.min(textNode.length, rawOffset));
    return { node: textNode, offset: clamped };
  }
  if (blockEl.contains(rawNode)) {
    const first = getFirstTextNode(rawNode) ?? getFirstTextNode(blockEl);
    if (!first) return null;
    return { node: first, offset: 0 };
  }
  return null;
}

/**
 * The text position for the far end of a drag. In paginated mode a block can continue
 * across columns, so work within the column piece where the drag began: its bounding box
 * covers other pages too, and a margin point can hit text on a page that is not showing.
 */
function resolveDragEnd(
  blockEl: HTMLElement,
  startX: number,
  endX: number,
  endY: number
): { node: Text; offset: number } | null {
  const rects = Array.from(blockEl.getClientRects());
  if (!rects.length) rects.push(blockEl.getBoundingClientRect());
  const distance = (r: DOMRect) => Math.max(r.left - startX, startX - r.right, 0);
  const rect = rects.reduce((best, r) => (distance(r) < distance(best) ? r : best));
  const pointInBlock = (x: number, y: number) => {
    const caret = getCaretPoint(x, y);
    if (!caret || findBlockElement(caret.node) !== blockEl) return null;
    return resolveTextPointInBlock(blockEl, caret.node, caret.offset);
  };

  // Margins left and right of the text count as the nearest end of that line.
  // A box with no width has not been laid out, so there is nothing to clamp to.
  const x = rect.right > rect.left
    ? Math.max(rect.left + 1, Math.min(rect.right - 1, endX))
    : endX;
  const hit = pointInBlock(x, endY);
  if (hit) return hit;

  if (endY < rect.top) {
    if (rect !== rects[0]) return pointInBlock(rect.left + 1, rect.top + 1);
    const first = getFirstTextNode(blockEl);
    return first && { node: first, offset: 0 };
  }
  if (endY > rect.bottom) {
    if (rect !== rects[rects.length - 1]) return pointInBlock(rect.right - 1, rect.bottom - 1);
    const last = getLastTextNode(blockEl);
    return last && { node: last, offset: last.length };
  }
  return null;
}

function buildNormalizedRange(
  blockEl: HTMLElement,
  startPoint: { node: Text; offset: number },
  startX: number,
  endX: number,
  endY: number
): Range | null {
  const endPoint = resolveDragEnd(blockEl, startX, endX, endY);
  if (!endPoint) return null;

  const cmp = startPoint.node.compareDocumentPosition(endPoint.node);
  let orderedStart = startPoint;
  let orderedEnd = endPoint;

  if (startPoint.node === endPoint.node) {
    if (endPoint.offset < startPoint.offset) {
      orderedStart = endPoint;
      orderedEnd = startPoint;
    }
  } else if (cmp & Node.DOCUMENT_POSITION_PRECEDING) {
    orderedStart = endPoint;
    orderedEnd = startPoint;
  }

  const range = document.createRange();
  range.setStart(orderedStart.node, orderedStart.offset);
  range.setEnd(orderedEnd.node, orderedEnd.offset);
  return range;
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest('button, input, textarea, select, a, svg, [data-interactive="true"]')
  );
}

/** True when a gesture here belongs to a sideways-scrolling table or code block. */
function startsInHorizontalScroller(target: EventTarget | null, container: Element): boolean {
  let el = target instanceof Element ? target : null;
  // The container itself is excluded: paginated columns always overflow it.
  for (; el && el !== container; el = el.parentElement) {
    if (el.scrollWidth <= el.clientWidth + 1) continue;
    if (el.getAttribute('data-horizontal-scroll') === 'true') return true;
    const { overflowX } = getComputedStyle(el);
    if (overflowX === 'auto' || overflowX === 'scroll') return true;
  }
  return false;
}

export interface UseOneSwipeOptions {
  container: HTMLElement | null;
  doc: CanonicalDocument | null;
  enabled: boolean;
  onSelect: (result: SelectionResult) => void;
}

export interface UseOneSwipeReturn {
  wasRecentSwipe: () => boolean;
}

export function useOneSwipe({
  container,
  doc,
  enabled,
  onSelect,
}: UseOneSwipeOptions): UseOneSwipeReturn {
  const docRef = useRef(doc);
  docRef.current = doc;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const lastSwipeCommitAtRef = useRef(0);

  useEffect(() => {
    if (!container) return;

    let state: SwipeState = 'IDLE';
    let pointerId = -1;
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastY = 0;
    let rafId: number | null = null;
    let activeBlockEl: HTMLElement | null = null;
    let activePointerType = '';
    let startPoint: { node: Text; offset: number } | null = null;
    let currentRange: Range | null = null;

    const reset = (keepHighlight = false) => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (!keepHighlight) {
        clearActiveSwipeHighlight();
      }
      state = 'IDLE';
      pointerId = -1;
      activeBlockEl = null;
      startPoint = null;
      currentRange = null;
    };

    const scheduleHighlightPaint = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (state !== 'SELECTING' || !activeBlockEl || !startPoint) return;
        const range = buildNormalizedRange(activeBlockEl, startPoint, startX, lastX, lastY);
        if (range) {
          currentRange = range;
          if (!range.collapsed) {
            setActiveSwipeHighlight(range);
          } else {
            clearActiveSwipeHighlight();
          }
        }
      });
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (!enabledRef.current || !docRef.current) return;
      if (!e.isPrimary) return;
      // Mobile touch gestures use native OS selection + useNativeSelection exclusively.
      if (e.pointerType === 'touch') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      // Edge Guard: preserve OS back-swipe gestures
      const vw = window.innerWidth;
      if (e.clientX < EDGE_GUARD_PX || e.clientX > vw - EDGE_GUARD_PX) {
        return;
      }

      if (isInteractiveTarget(e.target)) return;
      if (startsInHorizontalScroller(e.target, container)) return;

      const blockEl = findBlockElement(e.target as Node | null);
      if (!blockEl) return;

      const caret = getCaretPoint(e.clientX, e.clientY);
      if (!caret) return;
      const caretBlock = findBlockElement(caret.node);
      if (caretBlock !== blockEl) return;

      const resolvedStart = resolveTextPointInBlock(blockEl, caret.node, caret.offset);
      if (!resolvedStart) return;

      clearActiveSwipeHighlight();
      // A new touch starts from a clean slate; a long press may still create its own
      // native selection before pointerup.
      clearNativeSelection();
      state = 'PENDING';
      activePointerType = e.pointerType;
      pointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      lastX = e.clientX;
      lastY = e.clientY;
      activeBlockEl = blockEl;
      startPoint = resolvedStart;
      currentRange = null;
    };

    const handlePointerMove = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      if (state === 'IDLE' || state === 'SCROLLING') return;

      lastX = e.clientX;
      lastY = e.clientY;

      if (state === 'PENDING') {
        const dx = Math.abs(e.clientX - startX);
        const dy = Math.abs(e.clientY - startY);
        const dist = Math.hypot(dx, dy);

        if (dist < SLOP_PX) return;

        // A mouse drag never scrolls, so it selects at any angle: down to the next line
        // included. A pen can scroll, so a mostly vertical stroke is left to the page.
        if (activePointerType !== 'mouse') {
          if (dy > dx * ANGLE_RATIO) {
            state = 'SCROLLING';
            return;
          }
          if (dx <= dy * ANGLE_RATIO && dist < DIAGONAL_FALLBACK_PX) return;
          if (dx < dy) {
            state = 'SCROLLING';
            return;
          }
        }
        state = 'SELECTING';
        clearNativeSelection();
        try {
          container.setPointerCapture(e.pointerId);
        } catch {
          // Ignore if pointer capture is unsupported
        }
      }

      if (state === 'SELECTING') {
        scheduleHighlightPaint();
      }
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (state === 'SELECTING') {
        e.preventDefault();
      }
    };

    // A mouse drag is a swipe, not a text selection. A pen long-press selection starts
    // while the gesture is still PENDING, so it is left alone until a swipe is recognised.
    const handleSelectStart = (e: Event) => {
      if (state === 'IDLE') return;
      if (activePointerType === 'mouse' || state === 'SELECTING') {
        e.preventDefault();
      }
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;

      if (state === 'SELECTING' && activeBlockEl && startPoint && docRef.current) {
        lastSwipeCommitAtRef.current = performance.now();
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        const finalRange =
          buildNormalizedRange(activeBlockEl, startPoint, startX, e.clientX, e.clientY) ??
          currentRange;

        if (finalRange && !finalRange.collapsed) {
          setActiveSwipeHighlight(finalRange);
          const blockIndex = Number(activeBlockEl.dataset.blockIndex);
          const startOffset = computeOffsetInBlock(
            activeBlockEl,
            finalRange.startContainer,
            finalRange.startOffset
          );
          const endOffset = computeOffsetInBlock(
            activeBlockEl,
            finalRange.endContainer,
            finalRange.endOffset
          );
          const anchor = extractCtsAnchor(
            docRef.current,
            blockIndex,
            startOffset,
            endOffset
          );

          if (anchor) {
            const domRect = finalRange.getBoundingClientRect();
            const fallbackRect = activeBlockEl.getBoundingClientRect();
            const rectSource =
              domRect.width > 0 || domRect.height > 0 ? domRect : fallbackRect;

            lastSwipeCommitAtRef.current = performance.now();
            navigator.vibrate?.(10);
            onSelectRef.current({
              anchor,
              source: 'swipe',
              rect: {
                top: rectSource.top,
                bottom: rectSource.bottom,
                left: rectSource.left,
                right: rectSource.right,
                width: rectSource.width,
                height: rectSource.height,
              },
            });
            reset(true);
            return;
          }
        }
      }

      reset(false);
    };

    const handlePointerCancel = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      reset(false);
    };

    const handleCaptureClick = (e: MouseEvent) => {
      if (performance.now() - lastSwipeCommitAtRef.current < 350) {
        e.stopPropagation();
        e.preventDefault();
      }
    };

    container.addEventListener('pointerdown', handlePointerDown);
    container.addEventListener('pointermove', handlePointerMove);
    container.addEventListener('pointerup', handlePointerUp);
    container.addEventListener('pointercancel', handlePointerCancel);
    container.addEventListener('touchmove', handleTouchMove, { passive: false });
    container.addEventListener('selectstart', handleSelectStart);
    container.addEventListener('click', handleCaptureClick, true);

    return () => {
      reset(false);
      container.removeEventListener('pointerdown', handlePointerDown);
      container.removeEventListener('pointermove', handlePointerMove);
      container.removeEventListener('pointerup', handlePointerUp);
      container.removeEventListener('pointercancel', handlePointerCancel);
      container.removeEventListener('touchmove', handleTouchMove);
      container.removeEventListener('selectstart', handleSelectStart);
      container.removeEventListener('click', handleCaptureClick, true);
    };
  }, [container]);

  const wasRecentSwipe = useCallback(
    () => performance.now() - lastSwipeCommitAtRef.current < 400,
    []
  );

  return { wasRecentSwipe };
}
