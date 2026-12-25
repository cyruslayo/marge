import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { prefersReducedMotion } from './motion';
import { clamp, dragProgress, foldPage, maxTilt, polygonCss, shouldTurn } from './pageFold';
import { computePageCount } from './readerHelpers';

const SLOP_PX = 10;
const LONG_PRESS_MS = 400;
const FULL_TURN_MS = 480;
/** How far the last page of the book lifts before it holds. */
const END_LIFT = 0.09;

export interface PageFoldOptions {
  /** The reader's page area; every layer below covers it exactly. */
  rootRef: RefObject<HTMLElement | null>;
  /** The real page: selection, notes and read-aloud live here, and it is never moved. */
  liveSheetRef: RefObject<HTMLElement | null>;
  articleRef: RefObject<HTMLElement | null>;
  /** Empty element that receives a copy of the open chapter, for its neighbouring pages. */
  copyHostRef: RefObject<HTMLElement | null>;
  /** The chapters either side, rendered only while the reader is at that edge. */
  prevSheetRef: RefObject<HTMLElement | null>;
  nextSheetRef: RefObject<HTMLElement | null>;
  /** The page after the book's last one, when it has one. */
  endSheetRef?: RefObject<HTMLElement | null>;
  /** Shadows and the turned-over paper, drawn above the running header. */
  foldLayerRef: RefObject<HTMLElement | null>;
  active: boolean;
  /** Pages are laid out and counted. */
  ready: boolean;
  /** Nothing else (a selection, a sheet) has a claim on the finger. */
  canSwipe: boolean;
  chapterIndex: number;
  currentPage: number;
  totalPages: number;
  pageWidth: number;
  pageGap: number;
  /** Changes whenever the text reflows. */
  layoutTick: number;
  hasPrevChapter: boolean;
  hasNextChapter: boolean;
  hasEnding?: boolean;
  endingOpen?: boolean;
  /** The open ending shows something other than its first page, so there is no sheet to fold back. */
  endingDeep?: boolean;
  onTurnStart: () => void;
  /** Actually change the page. Called once a turn completes, never during a drag. */
  onTurned: (delta: -1 | 1) => void;
}

interface Turn {
  delta: -1 | 1;
  /** The sheet that folds, and the sheet it uncovers (none at the end of the book). */
  top: HTMLElement;
  under: HTMLElement | null;
  progress: number;
  tilt: number;
  /** Set while the page finishes on its own. */
  settling: 'turn' | 'back' | null;
}

function setPage(sheet: HTMLElement, page: number, stride: number) {
  const article = sheet.querySelector<HTMLElement>('article');
  if (article) article.style.transform = `translateX(-${page * stride}px)`;
}

/**
 * Turns pages like paper. The next page is laid out underneath before the turn begins, the
 * page on top is clipped along the fold, and the reader's place changes only when the turn
 * completes, so a page that is lifted and let go of has not been read.
 */
export function usePageFold(options: PageFoldOptions) {
  const optsRef = useRef(options);
  optsRef.current = options;
  const turnRef = useRef<Turn | null>(null);
  const frameRef = useRef(0);
  const committingRef = useRef(false);
  const copyFreshRef = useRef(false);

  /** Copy the open chapter, so the pages beside this one are ready to be uncovered. */
  const refreshCopy = useCallback(() => {
    const { liveSheetRef, copyHostRef } = optsRef.current;
    const live = liveSheetRef.current;
    const host = copyHostRef.current;
    if (!live || !host) return;
    const copy = live.cloneNode(true) as HTMLElement;
    copy.style.clipPath = '';
    copy.style.zIndex = '';
    copy.querySelectorAll('img').forEach((img) => {
      img.loading = 'eager';
      img.decoding = 'sync';
    });
    host.replaceChildren(copy);
    setPage(host, optsRef.current.currentPage + 1, optsRef.current.pageWidth + optsRef.current.pageGap);
    copyFreshRef.current = true;
  }, []);

  const draw = useCallback(() => {
    const turn = turnRef.current;
    const root = optsRef.current.rootRef.current;
    const layer = optsRef.current.foldLayerRef.current;
    if (!turn || !root || !layer) return;
    const width = root.clientWidth;
    const height = root.clientHeight;
    const fold = foldPage(width, height, turn.progress, turn.tilt);
    const [cast, reveal, flap] = Array.from(layer.children) as HTMLElement[];
    const flat = polygonCss(fold.flat);
    const mirror = `matrix(${fold.mirror.map((n) => n.toFixed(5)).join(',')})`;
    const alongFold = `translate(${fold.origin.x}px, ${fold.origin.y}px) rotate(${fold.angle}rad)`;
    // Shadows are deepest when the page stands highest, and gone when it lies flat.
    const height01 = Math.sin(Math.PI * turn.progress);

    turn.top.style.clipPath = flat;
    cast.style.clipPath = flat;
    cast.style.opacity = String(Math.min(1, height01 * 1.6));
    (cast.firstElementChild as HTMLElement).style.transform = mirror;
    reveal.style.transform = alongFold;
    reveal.style.opacity = String(Math.min(1, height01 * 1.4));
    flap.style.clipPath = polygonCss(fold.folded);
    flap.style.transform = mirror;
    (flap.firstElementChild as HTMLElement).style.transform =
      `${alongFold} scaleX(${clamp(turn.progress, 0.02, 0.6)})`;
  }, []);

  const tearDown = useCallback(() => {
    cancelAnimationFrame(frameRef.current);
    frameRef.current = 0;
    const turn = turnRef.current;
    turnRef.current = null;
    if (!turn) return;
    optsRef.current.rootRef.current?.removeAttribute('data-turning');
    for (const sheet of [turn.top, turn.under]) {
      if (!sheet) continue;
      sheet.style.clipPath = '';
      sheet.style.zIndex = '';
    }
    const layer = optsRef.current.foldLayerRef.current;
    if (layer) layer.style.visibility = '';
  }, []);

  /** End the turn now. The real page is painted in its new place before the copy goes. */
  const complete = useCallback(() => {
    const turn = turnRef.current;
    if (!turn) return;
    if (turn.settling === 'turn') {
      committingRef.current = true;
      try {
        flushSync(() => optsRef.current.onTurned(turn.delta));
      } finally {
        committingRef.current = false;
      }
    }
    tearDown();
  }, [tearDown]);

  /** Put the two sheets in place. False when there is nothing ready to fold. */
  const begin = useCallback(
    (delta: -1 | 1): boolean => {
      const o = optsRef.current;
      const live = o.liveSheetRef.current;
      const layer = o.foldLayerRef.current;
      if (!o.active || !o.ready || !live || !layer || o.pageWidth <= 0) return false;
      const stride = o.pageWidth + o.pageGap;
      const target = o.currentPage + delta;
      const end = o.endSheetRef?.current ?? null;
      let other: HTMLElement | null = null;
      if (o.endingOpen) {
        // Only the page just left can be turned back over this one.
        if (delta === 1 || o.endingDeep || !end) return false;
        other = live;
      } else if (target >= 0 && target < o.totalPages) {
        if (!copyFreshRef.current) refreshCopy();
        other = o.copyHostRef.current;
        if (!other) return false;
        const from = o.articleRef.current;
        const copy = other.querySelector<HTMLElement>('article');
        const copySheet = other.firstElementChild as HTMLElement | null;
        // The observer skips these two elements, which change with every turn, so whatever
        // else on them decides where lines and pages break is carried over here.
        if (from && copy && copySheet) {
          copySheet.style.paddingTop = live.style.paddingTop;
          copySheet.style.paddingBottom = live.style.paddingBottom;
          copy.className = from.className;
          copy.style.width = from.style.width;
          copy.style.columnWidth = from.style.columnWidth;
          copy.style.transition = 'none';
        }
        setPage(other, target, stride);
      } else if (delta === 1 && o.hasNextChapter) {
        other = o.nextSheetRef.current;
        if (!other) return false;
        setPage(other, 0, stride);
      } else if (delta === -1 && o.hasPrevChapter) {
        other = o.prevSheetRef.current;
        const article = other?.querySelector<HTMLElement>('article');
        if (!other || !article) return false;
        setPage(other, computePageCount(article.scrollWidth, o.pageWidth, o.pageGap) - 1, stride);
      } else if (delta === 1 && o.hasEnding) {
        other = end;
        if (!other) return false;
      } else if (delta === -1) {
        // The front of the book: there is no page to bring back.
        return false;
      }

      const top = delta === 1 ? live : other;
      if (!top) return false;
      const under = delta === 1 ? other : o.endingOpen ? end : live;
      turnRef.current = {
        delta,
        top,
        under,
        progress: delta === 1 ? 0 : 1,
        tilt: 0,
        settling: null,
      };
      // Only the order changes: the spare sheet is already painted beneath the live one.
      if (under) under.style.zIndex = '1';
      top.style.zIndex = '2';
      layer.style.visibility = 'visible';
      // Notes in the margin belong to the page being lifted, so they leave with it.
      o.rootRef.current?.setAttribute('data-turning', 'true');
      draw();
      o.onTurnStart();
      return true;
    },
    [draw, refreshCopy]
  );

  /** Let the page finish turning, or fall back, on its own. */
  const settle = useCallback(
    (outcome: 'turn' | 'back', released: boolean) => {
      const turn = turnRef.current;
      if (!turn) return;
      cancelAnimationFrame(frameRef.current);
      turn.settling = outcome;
      const from = turn.progress;
      const to = (outcome === 'turn') === (turn.delta === 1) ? 1 : 0;
      const duration = Math.max(140, FULL_TURN_MS * Math.abs(to - from) ** 0.6);
      let started: number | null = null;
      const step = (now: number) => {
        if (turnRef.current !== turn) return;
        started ??= now;
        const t = Math.min(1, (now - started) / duration);
        // From a finger the page is already moving; from a tap it has to be picked up first.
        const eased = released
          ? 1 - (1 - t) ** 3
          : t < 0.5
            ? 2 * t * t
            : 1 - (-2 * t + 2) ** 2 / 2;
        turn.progress = from + (to - from) * eased;
        if (t >= 1) {
          complete();
          return;
        }
        draw();
        frameRef.current = requestAnimationFrame(step);
      };
      frameRef.current = requestAnimationFrame(step);
    },
    [complete, draw]
  );

  /** Turn one page from a tap or a key. */
  const turnPage = useCallback(
    (delta: -1 | 1) => {
      complete();
      const o = optsRef.current;
      const inBook = o.endingOpen
        ? delta === -1
        : delta === 1
          ? o.currentPage + 1 < o.totalPages || o.hasNextChapter || o.hasEnding
          : o.currentPage > 0 || o.hasPrevChapter;
      if (!inBook || prefersReducedMotion() || !begin(delta)) {
        o.onTurned(delta);
        return;
      }
      const root = o.rootRef.current!;
      turnRef.current!.tilt = maxTilt(root.clientWidth, root.clientHeight) * 0.7;
      settle('turn', false);
    },
    [begin, complete, settle]
  );

  // The page moved for some other reason (read-aloud, a jump, a resize): drop the turn.
  useLayoutEffect(() => {
    if (turnRef.current && !committingRef.current) tearDown();
  }, [
    options.active,
    options.chapterIndex,
    options.currentPage,
    options.endingOpen,
    options.pageWidth,
    options.layoutTick,
    tearDown,
  ]);

  useEffect(() => tearDown, [tearDown]);

  // Keep the copy current while the reader is still on the page, so a turn starts at once.
  useEffect(() => {
    const live = options.liveSheetRef.current;
    if (!options.active || !options.ready || !live) return;
    let timer = 0;
    let idle = 0;
    const prepare = () => {
      if (turnRef.current) schedule();
      else if (!copyFreshRef.current) refreshCopy();
    };
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (window.requestIdleCallback) {
          window.cancelIdleCallback(idle);
          idle = window.requestIdleCallback(prepare, { timeout: 1000 });
        } else prepare();
      }, 200);
    };
    const observer = new MutationObserver((records) => {
      // Turning a page only moves the article, and folding only clips the sheet.
      const changed = records.some(
        (r) => r.type !== 'attributes' || (r.target !== live && r.target !== optsRef.current.articleRef.current)
      );
      if (!changed) return;
      copyFreshRef.current = false;
      schedule();
    });
    observer.observe(live, { subtree: true, childList: true, characterData: true, attributes: true });
    copyFreshRef.current = false;
    schedule();
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
      if (window.cancelIdleCallback) window.cancelIdleCallback(idle);
    };
  }, [options.active, options.ready, options.liveSheetRef, refreshCopy]);

  // Whatever the reader does next, a page they already let go of has been turned.
  useEffect(() => {
    if (!options.active) return;
    const finish = () => {
      if (turnRef.current?.settling) complete();
    };
    window.addEventListener('pointerdown', finish, { capture: true });
    window.addEventListener('pagehide', finish);
    document.addEventListener('visibilitychange', finish);
    return () => {
      window.removeEventListener('pointerdown', finish, { capture: true });
      window.removeEventListener('pagehide', finish);
      document.removeEventListener('visibilitychange', finish);
    };
  }, [options.active, complete]);

  // Swiping, by touch only: a mouse or pen drag marks a passage.
  useEffect(() => {
    const root = options.rootRef.current;
    if (!options.active || !root) return;
    let phase: 'idle' | 'pending' | 'dragging' = 'idle';
    let pointerId = -1;
    let startX = 0;
    let startY = 0;
    let startedAt = 0;
    let originX = 0;
    let delta: -1 | 1 = 1;
    /** Folding, or just measuring the swipe because motion is off or no sheet is ready. */
    let folding = false;
    let travelled = 0;
    let samples: Array<{ x: number; t: number }> = [];
    let swipedAt = -Infinity;

    const drop = () => {
      if (phase === 'dragging' && folding) settle('back', true);
      phase = 'idle';
      pointerId = -1;
    };

    const onDown = (e: PointerEvent) => {
      if (!e.isPrimary) {
        // A second finger means something else is meant.
        drop();
        return;
      }
      if (e.pointerType !== 'touch' || !optsRef.current.canSwipe || !optsRef.current.ready) return;
      if (e.target instanceof Element && e.target.closest('[data-overflowing], textarea')) return;
      if (window.getSelection()?.toString()) return;
      phase = 'pending';
      pointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      startedAt = e.timeStamp;
      samples = [{ x: e.clientX, t: e.timeStamp }];
    };

    const onMove = (e: PointerEvent) => {
      if (phase === 'idle' || e.pointerId !== pointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (phase === 'pending') {
        if (Math.hypot(dx, dy) < SLOP_PX) return;
        // A still finger is a long press, which selects text.
        const held = e.timeStamp - startedAt > LONG_PRESS_MS;
        if (held || Math.abs(dx) <= Math.abs(dy) || window.getSelection()?.toString()) {
          phase = 'idle';
          return;
        }
        phase = 'dragging';
        delta = dx < 0 ? 1 : -1;
        originX = e.clientX;
        travelled = 0;
        folding = !prefersReducedMotion() && begin(delta);
        try {
          root.setPointerCapture(e.pointerId);
        } catch {
          // The finger may already be up.
        }
      }
      samples.push({ x: e.clientX, t: e.timeStamp });
      if (samples.length > 6) samples.shift();

      const width = root.clientWidth;
      const height = root.clientHeight;
      const progress = dragProgress(delta, originX, e.clientX - originX, width);
      travelled = delta === 1 ? progress : 1 - progress;
      const turn = turnRef.current;
      if (!folding) return;
      if (!turn) {
        // Dropped from outside, for example because read-aloud turned the page.
        phase = 'idle';
        return;
      }
      const atBookEnd = !turn.under;
      turn.progress = atBookEnd ? END_LIFT * (1 - Math.exp(-3 * progress)) : progress;
      // The corner nearest the finger lifts first, and leans further as the finger moves off.
      turn.tilt = maxTilt(width, height) * clamp((startY / height - 0.4) * 2.2 - (dy / height) * 3, -1, 1);
      if (!frameRef.current) {
        frameRef.current = requestAnimationFrame(() => {
          frameRef.current = 0;
          draw();
        });
      }
    };

    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      if (phase === 'dragging') {
        swipedAt = performance.now();
        const recent = samples.filter((s) => e.timeStamp - s.t < 120);
        const first = recent[0];
        const velocity =
          first && e.timeStamp > first.t ? (e.clientX - first.x) / (e.timeStamp - first.t) : 0;
        const turning = shouldTurn(delta, travelled, velocity);
        if (!folding) {
          if (turning) optsRef.current.onTurned(delta);
        } else if (turnRef.current) {
          settle(turning && turnRef.current.under ? 'turn' : 'back', true);
        }
      }
      phase = 'idle';
      pointerId = -1;
    };

    const onCancel = (e: PointerEvent) => {
      if (e.pointerId === pointerId) drop();
    };

    // Lifting the finger over a link, a note or a tap zone must not also press it.
    const onClick = (e: MouseEvent) => {
      if (performance.now() - swipedAt > 350) return;
      e.preventDefault();
      e.stopPropagation();
    };

    root.addEventListener('pointerdown', onDown);
    root.addEventListener('pointermove', onMove);
    root.addEventListener('pointerup', onUp);
    root.addEventListener('pointercancel', onCancel);
    root.addEventListener('click', onClick, true);
    return () => {
      root.removeEventListener('pointerdown', onDown);
      root.removeEventListener('pointermove', onMove);
      root.removeEventListener('pointerup', onUp);
      root.removeEventListener('pointercancel', onCancel);
      root.removeEventListener('click', onClick, true);
    };
  }, [options.active, options.rootRef, begin, draw, settle]);

  return { turnPage };
}
