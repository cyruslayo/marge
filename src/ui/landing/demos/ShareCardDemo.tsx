import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { Timeline } from 'animejs';
import { renderMarginQuoteCard } from '../../../core/quoteCard';
import { DemoCursor } from './DemoCursor';
import { DemoStage } from './DemoStage';
import { useDemoTimeline } from './useDemoTimeline';
import {
  SHARE_CARD_DEMO_BOOK,
  SHARE_CARD_DEMO_BOOK_LINE,
  SHARE_CARD_DEMO_CAPTION,
  SHARE_CARD_DEMO_COLOURS,
  SHARE_CARD_DEMO_LABEL,
  SHARE_CARD_DEMO_PARAGRAPHS,
  SHARE_CARD_DEMO_QUOTE,
  SHARE_CARD_DEMO_SHEET,
} from './shareCardDemoContent';

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

interface RelRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface Point {
  x: number;
  y: number;
}

const clampN = (value: number, lo: number, hi: number) => Math.max(lo, Math.min(value, hi));

/** Splits text once around a phrase: [before, after]. The phrase must occur exactly once. */
function splitOnce(text: string, phrase: string): [string, string] {
  const at = text.indexOf(phrase);
  if (at < 0) throw new Error(`Share-card demo phrase not found: ${phrase}`);
  return [text.slice(0, at), text.slice(at + phrase.length)];
}

const [P1_BEFORE, P1_AFTER] = splitOnce(SHARE_CARD_DEMO_PARAGRAPHS.p1, SHARE_CARD_DEMO_QUOTE);

function toRelative(scene: HTMLElement, r: DOMRect): RelRect {
  const s = scene.getBoundingClientRect();
  return {
    left: r.left - s.left,
    top: r.top - s.top,
    right: r.right - s.left,
    bottom: r.bottom - s.top,
    width: r.width,
    height: r.height,
  };
}

/** One rect per word of the quote, measured with Range (the quote is one text node in one span). */
function wordRects(scene: HTMLElement, host: HTMLElement | null): RelRect[] {
  const node = host?.firstChild;
  if (!node || node.nodeType !== Node.TEXT_NODE) return [];
  const text = (node as Text).data;
  const rects: RelRect[] = [];
  let pos = 0;
  for (const word of text.split(' ')) {
    if (word) {
      const range = document.createRange();
      range.setStart(node, pos);
      range.setEnd(node, pos + word.length);
      rects.push(toRelative(scene, range.getBoundingClientRect()));
    }
    pos += word.length + 1;
  }
  return rects;
}

function centreOfRect(r: RelRect): Point {
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

/**
 * Offset of an element from an ancestor, summed through offsetParent. Transforms are ignored,
 * so a sheet or menu that is translated or scaled still reports its resting position.
 */
function offsetWithin(el: HTMLElement, root: HTMLElement): Point {
  let x = 0;
  let y = 0;
  let node: HTMLElement | null = el;
  while (node && node !== root) {
    x += node.offsetLeft;
    y += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  return { x, y };
}

function centreWithin(el: HTMLElement, root: HTMLElement): Point {
  const p = offsetWithin(el, root);
  return { x: p.x + el.offsetWidth / 2, y: p.y + el.offsetHeight / 2 };
}

/* ------------------------------------------------------------------ */
/* Layout: the action bar sits below the quote, from the real text.    */
/* ------------------------------------------------------------------ */

/** Gap between the bar and the last line of the selection. */
const BAR_GAP_PX = 8;
const EDGE_PAD_PX = 8;

/* The card lift at its peak (7.0–8.6 s). Keep these in step with the timeline and the preview CSS. */
const LIFT_SCALE = 1.15;
const LIFT_TILT_DEG = -3;
const LIFT_Y_PX = -18;
/** Transform origin of the preview, as fractions of its box: right edge, vertical centre (CSS: 100% 50%). */
const LIFT_ORIGIN = { x: 1, y: 0.5 } as const;

export interface LiftBox {
  /** Layout position of the preview inside the scene (transforms ignored). */
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * The extra translate needed so the lifted card keeps EDGE_PAD_PX inside the scene on every side.
 * Works from the measured box, so it adapts to desktop and phone widths. Returns {0, 0} when the
 * card already fits with its lift.
 */
export function liftShift(box: LiftBox, sceneW: number, sceneH: number): { dx: number; dy: number } {
  const ox = LIFT_ORIGIN.x * box.width;
  const oy = LIFT_ORIGIN.y * box.height;
  const rad = (LIFT_TILT_DEG * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const px of [0, box.width]) {
    for (const py of [0, box.height]) {
      // CSS applies translate, then rotate, then scale, all about the transform origin.
      const sx = (px - ox) * LIFT_SCALE;
      const sy = (py - oy) * LIFT_SCALE;
      const x = box.left + ox + sx * cos - sy * sin;
      const y = box.top + oy + sx * sin + sy * cos + LIFT_Y_PX;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  let dx = 0;
  let dy = 0;
  if (minX < EDGE_PAD_PX) dx = EDGE_PAD_PX - minX;
  else if (maxX > sceneW - EDGE_PAD_PX) dx = sceneW - EDGE_PAD_PX - maxX;
  if (minY < EDGE_PAD_PX) dy = EDGE_PAD_PX - minY;
  else if (maxY > sceneH - EDGE_PAD_PX) dy = sceneH - EDGE_PAD_PX - maxY;
  return { dx, dy };
}

/**
 * Places the action bar just below the last line of the quote, clamped inside the scene.
 * The menu always opens below the bar.
 * Runs before every timeline build and on resize.
 */
function layoutScene(scene: HTMLElement) {
  const quote = scene.querySelector<HTMLElement>('[data-demo="sc-quote"]');
  const bar = scene.querySelector<HTMLElement>('[data-demo="sc-bar"]');
  const menu = scene.querySelector<HTMLElement>('[data-demo="sc-menu"]');
  const words = wordRects(scene, quote);
  const first = words[0];
  const last = words[words.length - 1];
  if (!first || !last) return null;

  if (bar && menu) {
    const width = scene.clientWidth;
    const barW = bar.offsetWidth;
    const barH = bar.offsetHeight;
    const centreX = (first.left + last.right) / 2;
    const left = clampN(centreX - barW / 2, EDGE_PAD_PX, Math.max(EDGE_PAD_PX, width - barW - EDGE_PAD_PX));
    // Below the selection: just under its last line, clamped so the bar stays inside the scene.
    const top = clampN(last.bottom + BAR_GAP_PX, EDGE_PAD_PX, Math.max(EDGE_PAD_PX, scene.clientHeight - barH - EDGE_PAD_PX));
    bar.style.left = `${left}px`;
    bar.style.top = `${top}px`;
  }
  return { first, last };
}

/* ------------------------------------------------------------------ */
/* Timeline script (one loop of 10 s, then a 1.5 s pause)              */
/* ------------------------------------------------------------------ */

function buildShareCardTimeline(tl: Timeline, scene: HTMLElement | null, cursor: HTMLElement | null) {
  if (!scene || !cursor) return;
  const quote = scene.querySelector<HTMLElement>('[data-demo="sc-quote"]');
  const bar = scene.querySelector<HTMLElement>('[data-demo="sc-bar"]');
  const more = scene.querySelector<HTMLElement>('[data-demo="sc-more"]');
  const menuShare = scene.querySelector<HTMLElement>('[data-demo="sc-menu-share"]');
  const sheet = scene.querySelector<HTMLElement>('[data-demo="sc-sheet"]');
  const menu = scene.querySelector<HTMLElement>('[data-demo="sc-menu"]');
  const sheetShare = scene.querySelector<HTMLElement>('[data-demo="sc-share"]');
  const preview = scene.querySelector<HTMLElement>('[data-demo="sc-preview"]');
  if (!quote || !bar || !more || !menu || !menuShare || !sheet || !sheetShare || !preview) return;

  if (!layoutScene(scene)) return;

  // Keep the arrow and its "You" pill inside the scene, with a little margin.
  const width = scene.clientWidth;
  const height = scene.clientHeight;
  const cursorW = cursor.offsetWidth;
  const cursorH = cursor.offsetHeight;
  const clamp = (p: Point): Point => ({
    x: clampN(p.x, 0, width - EDGE_PAD_PX - cursorW),
    y: clampN(p.y, 0, height - EDGE_PAD_PX - cursorH),
  });

  // Every target is measured after layoutScene, so the bar and menu positions are final.
  const wordPts = wordRects(scene, quote).map((r) => clamp(centreOfRect(r)));
  if (wordPts.length === 0) return;
  const startPt = clamp({ x: width * 0.86, y: height * 0.14 });
  const morePt = clamp(centreWithin(more, scene));
  const menuPt = clamp(centreWithin(menuShare, scene));
  const btnPt = clamp(centreWithin(sheetShare, scene));
  const sheetH = sheet.offsetHeight;
  const firstPt = wordPts[0];
  const lastPt = wordPts[wordPts.length - 1];

  // Resting state at t = 0 (every loop starts here).
  tl.set(cursor, { x: startPt.x, y: startPt.y, opacity: 0, scale: 1 }, 0);
  tl.set(quote, { backgroundSize: '0% 100%' }, 0);
  tl.set(bar, { opacity: 0, scale: 0.96 }, 0);
  tl.set(more, { scale: 1 }, 0);
  tl.set(menuShare, { scale: 1 }, 0);
  tl.set(sheet, { translateY: sheetH }, 0);
  // Keep the lifted card inside the scene: the shift is measured from the preview's real box.
  const previewBox = offsetWithin(preview, scene);
  const { dx, dy } = liftShift(
    { left: previewBox.x, top: previewBox.y, width: preview.offsetWidth, height: preview.offsetHeight },
    width,
    height
  );
  const liftX = dx;
  const liftY = LIFT_Y_PX + dy;

  tl.set(preview, { scale: 1, rotate: 0, translateX: 0, translateY: 0, '--sc-lift': 0 }, 0);
  tl.set(sheetShare, { scale: 1 }, 0);

  // 0–1 s: the cursor enters and glides to the start of the quote.
  tl.add(cursor, { opacity: [0, 1], duration: 300, ease: 'out(2)' }, 0);
  tl.add(cursor, { x: [startPt.x, firstPt.x], y: [startPt.y, firstPt.y], duration: 1000, ease: 'inOut(3)' }, 0);

  // 1–2.6 s: the cursor drags across the quote while the wash grows left to right.
  const step = 1600 / Math.max(1, wordPts.length - 1);
  for (let i = 1; i < wordPts.length; i++) {
    const prev = wordPts[i - 1];
    const cur = wordPts[i];
    tl.add(cursor, { x: [prev.x, cur.x], y: [prev.y, cur.y], duration: step, ease: 'linear' }, 1000 + (i - 1) * step);
  }
  tl.add(quote, { backgroundSize: ['0% 100%', '100% 100%'], duration: 1600, ease: 'linear' }, 1000);

  // 2.8 s: the action bar pops in above the selection.
  tl.add(bar, { opacity: [0, 1], scale: [0.96, 1], duration: 350, ease: 'out(3)' }, 2800);

  // 3.6–4.3 s: the cursor moves to "⋯", presses it, the menu opens, and the cursor moves to "Share image".
  tl.add(cursor, { x: [lastPt.x, morePt.x], y: [lastPt.y, morePt.y], duration: 400, ease: 'inOut(3)' }, 3600);
  tl.add(more, { scale: [1, 0.82, 1], duration: 260, ease: 'out(2)' }, 4000);
  tl.add(menu, { opacity: [0, 1], translateY: [4, 0], duration: 300, ease: 'out(3)' }, 4050);
  tl.add(cursor, { x: [morePt.x, menuPt.x], y: [morePt.y, menuPt.y], duration: 280, ease: 'inOut(3)' }, 4020);
  tl.add(cursor, { scale: [1, 0.8, 1], duration: 200, ease: 'out(2)' }, 4300);
  tl.add(menuShare, { scale: [1, 0.96, 1], duration: 200, ease: 'out(2)' }, 4300);

  // 4.8–5.4 s: the action bar and menu fade; the bottom sheet slides up over the lower page.
  tl.add(bar, { opacity: [1, 0], duration: 400, ease: 'out(2)' }, 4800);
  tl.add(sheet, { translateY: [sheetH, 0], duration: 600, ease: 'out(3)' }, 4800);

  // 5.2–6.3 s: the cursor moves to "Share Image".
  tl.add(cursor, { x: [menuPt.x, btnPt.x], y: [menuPt.y, btnPt.y], duration: 1100, ease: 'inOut(3)' }, 5200);

  // 6.6 s: the cursor presses "Share Image".
  tl.add(cursor, { scale: [1, 0.8, 1], duration: 220, ease: 'out(2)' }, 6600);
  tl.add(sheetShare, { scale: [1, 0.94, 1], duration: 240, ease: 'out(2)' }, 6600);

  // 7.0–8.6 s: the payoff. The card lifts out of the sheet, as if sent.
  tl.add(cursor, { opacity: [1, 0], duration: 300, ease: 'out(2)' }, 7000);
  tl.add(
    preview,
    {
      '--sc-lift': [0, 1],
      scale: [1, LIFT_SCALE],
      translateX: [0, liftX],
      translateY: [0, liftY],
      rotate: [0, LIFT_TILT_DEG],
      duration: 800,
      ease: 'out(3)',
    },
    7000
  );

  // 9.2–9.9 s: everything resets: the card returns, the sheet slides down, the selection clears.
  tl.add(
    preview,
    {
      '--sc-lift': [1, 0],
      scale: [LIFT_SCALE, 1],
      translateX: [liftX, 0],
      translateY: [liftY, 0],
      rotate: [LIFT_TILT_DEG, 0],
      duration: 600,
      ease: 'inOut(2)',
    },
    9200
  );
  tl.add(sheet, { translateY: [0, sheetH], duration: 700, ease: 'in(2)' }, 9200);
  tl.add(quote, { backgroundSize: ['100% 100%', '0% 100%'], duration: 500, ease: 'out(2)' }, 9200);

  // Holds the loop at 10 s, so the loop delay starts from the resting page.
  tl.call(() => undefined, 10000);
}

/* ------------------------------------------------------------------ */
/* Component                                                           */
/* ------------------------------------------------------------------ */

/** Static frame: the sheet is open, the selection wash is full, and no bar or menu is drawn. */
const STATIC_SHEET_OPEN: CSSProperties = { transform: 'none' };
const STATIC_WASH: CSSProperties = { backgroundSize: '100% 100%' };

export function ShareCardDemo() {
  const sceneRef = useRef<HTMLDivElement | null>(null);
  const cursorRef = useRef<HTMLDivElement | null>(null);
  const [cardUrl, setCardUrl] = useState<string | null>(null);

  const buildTimeline = useCallback(
    (tl: Timeline) => buildShareCardTimeline(tl, sceneRef.current, cursorRef.current),
    []
  );

  const demo = useDemoTimeline({ targetRef: sceneRef, buildTimeline });
  const staticFrame = demo.staticFrame;

  // Keep the bar, the menu and the sheet positioned from the real text, on mount and on resize.
  useLayoutEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    layoutScene(scene);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => layoutScene(scene));
    ro.observe(scene);
    return () => ro.disconnect();
  }, []);

  // Render the real card once. A failure (for example no canvas) keeps the placeholder.
  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    renderMarginQuoteCard({
      quote: SHARE_CARD_DEMO_QUOTE,
      bookTitle: SHARE_CARD_DEMO_BOOK.title,
      bookAuthor: SHARE_CARD_DEMO_BOOK.author,
      aspect: 'story',
      theme: 'paper',
      note: null,
    })
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setCardUrl(objectUrl);
      })
      .catch(() => {
        // Keep the "Rendering your card…" placeholder.
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, []);

  return (
    <div className="marge-demo-root" data-testid="share-cards-demo">
      <DemoStage
        label={SHARE_CARD_DEMO_LABEL}
        sceneRef={sceneRef}
        controlsHidden={staticFrame}
        paused={demo.paused}
        onTogglePause={demo.togglePause}
        onReplay={demo.replay}
        tone="peach"
      >
        <div className="marge-demo-sc-header">{SHARE_CARD_DEMO_BOOK_LINE}</div>

        <div data-demo="sc-page" className="marge-demo-sc-page marge-font-source-serif">
          <p className="marge-demo-sc-p">
            {P1_BEFORE}
            <span
              data-demo="sc-quote"
              className="marge-demo-sc-wash"
              style={staticFrame ? STATIC_WASH : undefined}
            >
              {SHARE_CARD_DEMO_QUOTE}
            </span>
            {P1_AFTER}
          </p>
          <p className="marge-demo-sc-p">{SHARE_CARD_DEMO_PARAGRAPHS.p2}</p>
        </div>

        {staticFrame ? null : (
          <div data-demo="sc-bar" className="marge-demo-sc-bar">
            <span className="marge-demo-sc-dots">
              {SHARE_CARD_DEMO_COLOURS.map((colour) => (
                <span key={colour} className="marge-demo-sc-dot" style={{ background: colour }} />
              ))}
            </span>
            <span className="marge-demo-sc-copy">Copy</span>
            <span data-demo="sc-more" className="marge-demo-sc-more">
              {'\u22EF'}
            </span>
            <div data-demo="sc-menu" className="marge-demo-sc-menu">
              <span data-demo="sc-menu-share" className="marge-demo-sc-menu-item">
                Share image
              </span>
              <span className="marge-demo-sc-menu-item">Link passage</span>
            </div>
          </div>
        )}

        <div
          data-demo="sc-sheet"
          className="marge-demo-sc-sheet"
          style={staticFrame ? STATIC_SHEET_OPEN : undefined}
        >
          <div className="marge-demo-sc-head">
            <p className="marge-demo-sc-title">{SHARE_CARD_DEMO_SHEET.title}</p>
            <p className="marge-demo-sc-sub">{SHARE_CARD_DEMO_SHEET.subtitle}</p>
          </div>

          <div data-demo="sc-preview" className="marge-demo-sc-preview">
            {cardUrl ? (
              <img src={cardUrl} alt="" className="marge-demo-sc-img" />
            ) : (
              <span className="marge-demo-sc-placeholder">{SHARE_CARD_DEMO_SHEET.rendering}</span>
            )}
          </div>

          <div className="marge-demo-sc-actions">
            <span data-demo="sc-share" className="marge-demo-sc-btn marge-demo-sc-btn-primary">
              {SHARE_CARD_DEMO_SHEET.primary}
            </span>
            <span className="marge-demo-sc-btn marge-demo-sc-btn-outline">
              {SHARE_CARD_DEMO_SHEET.secondary}
            </span>
            <p className="marge-demo-sc-meta">{SHARE_CARD_DEMO_SHEET.size}</p>
          </div>
        </div>

        <DemoCursor ref={cursorRef} />
      </DemoStage>

      <p className="mt-4 text-center text-xs text-[#6B645F]">{SHARE_CARD_DEMO_CAPTION}</p>
    </div>
  );
}
