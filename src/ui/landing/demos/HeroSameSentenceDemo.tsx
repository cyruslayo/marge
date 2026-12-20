import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { Timeline } from 'animejs';
import { DemoCursor } from './DemoCursor';
import { DemoStage } from './DemoStage';
import { isPhoneWidth, useDemoTimeline } from './useDemoTimeline';
import {
  HERO_DEMO_BOOK_LINE,
  HERO_DEMO_CAPTION,
  HERO_DEMO_CHIP_TEXT,
  HERO_DEMO_LABEL,
  HERO_DEMO_NOTES,
  HERO_DEMO_PARAGRAPHS,
  HERO_DEMO_PHRASES,
} from './heroDemoContent';

/* ------------------------------------------------------------------ */
/* Scene markup                                                        */
/* ------------------------------------------------------------------ */

const STATIC_VISIBLE: CSSProperties = { opacity: 1, transform: 'none' };
const STATIC_SWEPT: CSSProperties = { backgroundSize: '100% 100%' };
/** Rose alpha lives on a CSS custom property, so the phrase text itself never fades. */
const STATIC_ROSE = { '--rose-a': 1 } as CSSProperties;
/** Marcus's sky mark, shown in the static frame on desktop only (on phone the frame shows Clara's note). */
const STATIC_SKY = { '--sky-a': 1 } as CSSProperties;

/** Splits text once around a phrase: [before, after]. The phrase must occur exactly once. */
function splitOnce(text: string, phrase: string): [string, string] {
  const at = text.indexOf(phrase);
  if (at < 0) throw new Error(`Hero demo phrase not found: ${phrase}`);
  return [text.slice(0, at), text.slice(at + phrase.length)];
}

const [P2_BEFORE, P2_AFTER] = splitOnce(HERO_DEMO_PARAGRAPHS.p2, HERO_DEMO_PHRASES.claraMark);
const [P4_BEFORE, P4_REST] = splitOnce(HERO_DEMO_PARAGRAPHS.p4, HERO_DEMO_PHRASES.marcusAnchor);
const [P4_MIDDLE, P4_AFTER] = splitOnce(P4_REST, HERO_DEMO_PHRASES.readerHighlight);

interface NoteShape {
  author: string;
  initial: string;
  body: string;
  time?: string;
}

function MarginNote({
  note,
  tone,
  demoKey,
  style,
}: {
  note: NoteShape;
  tone: 'rose' | 'sky';
  demoKey: string;
  style?: CSSProperties;
}) {
  return (
    <article data-demo={demoKey} className="marge-demo-note" style={style}>
      <header className="marge-demo-note-head">
        <span className="marge-demo-note-who">
          <span
            aria-hidden="true"
            className={
              tone === 'rose'
                ? 'marge-demo-avatar marge-demo-avatar-rose'
                : 'marge-demo-avatar marge-demo-avatar-sky'
            }
          >
            {note.initial}
          </span>
          <span className="marge-demo-note-name">{note.author}</span>
        </span>
        {note.time ? <span className="marge-demo-note-time">{note.time}</span> : null}
      </header>
      <p className="marge-demo-note-body">{note.body}</p>
    </article>
  );
}

/* ------------------------------------------------------------------ */
/* Measurement: positions come from the real text, never hard-coded.    */
/* ------------------------------------------------------------------ */

interface RelRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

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

function relativeRect(scene: HTMLElement, el: Element): RelRect {
  return toRelative(scene, el.getBoundingClientRect());
}

/** One rect per word of a marked phrase, measured with Range so no extra spans are needed. */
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

function centreOf(r: RelRect) {
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

/** Positions the margin notes and the chip from the real text. Runs on mount and on resize. */
function layoutFloaters(scene: HTMLElement, chip: HTMLElement | null) {
  const claraSlot = scene.querySelector<HTMLElement>('[data-demo="slot-clara"]');
  const marcusSlot = scene.querySelector<HTMLElement>('[data-demo="slot-marcus"]');
  const p2 = scene.querySelector('[data-demo="p2"]');
  const anchor = scene.querySelector('[data-demo="marcus-anchor"]');
  const hl = scene.querySelector<HTMLElement>('[data-demo="hl"]');

  if (claraSlot && p2) claraSlot.style.top = `${relativeRect(scene, p2).top}px`;
  if (marcusSlot && anchor) marcusSlot.style.top = `${relativeRect(scene, anchor).top}px`;

  const words = wordRects(scene, hl);
  const lastWord = words[words.length - 1];
  const page = scene.querySelector('[data-demo="page"]');
  if (chip && lastWord && page) {
    // Clamp to the page column, so the chip never leaves the text or the card.
    const pageRect = relativeRect(scene, page);
    const chipWidth = chip.offsetWidth;
    const wanted = lastWord.right - chipWidth;
    const maxLeft = Math.max(pageRect.left, pageRect.right - chipWidth);
    chip.style.top = `${lastWord.bottom + 8}px`;
    chip.style.left = `${Math.max(pageRect.left, Math.min(wanted, maxLeft))}px`;
  }
}

/* ------------------------------------------------------------------ */
/* Timeline script (one loop of 10 s, then a 1.5 s pause)              */
/* ------------------------------------------------------------------ */

function buildHeroTimeline(tl: Timeline, scene: HTMLElement | null, cursor: HTMLElement | null) {
  if (!scene || !cursor) return;

  const hl = scene.querySelector<HTMLElement>('[data-demo="hl"]');
  const hlRose = scene.querySelector<HTMLElement>('[data-demo="hl-rose"]');
  const clRose = scene.querySelector<HTMLElement>('[data-demo="cl-rose"]');
  const claraNote = scene.querySelector<HTMLElement>('[data-demo="note-clara"]');
  const marcusNote = scene.querySelector<HTMLElement>('[data-demo="note-marcus"]');
  const chip = scene.querySelector<HTMLElement>('[data-demo="chip"]');
  const anchor = scene.querySelector<HTMLElement>('[data-demo="marcus-anchor"]');
  if (!hl || !hlRose || !clRose || !claraNote || !marcusNote || !chip || !anchor) return;

  const phone = isPhoneWidth();
  const sceneRect = scene.getBoundingClientRect();
  // Keep the arrow and its "You" pill inside the scene: x + width and y + height stay within 8px of the edges.
  const cursorW = cursor.offsetWidth;
  const cursorH = cursor.offsetHeight;
  const clamp = (p: { x: number; y: number }) => ({
    x: Math.max(0, Math.min(p.x, sceneRect.width - 8 - cursorW)),
    y: Math.max(0, Math.min(p.y, sceneRect.height - 8 - cursorH)),
  });
  const start = clamp({
    x: sceneRect.width * (phone ? 0.7 : 0.9),
    y: sceneRect.height * 0.2,
  });
  const hlC = wordRects(scene, hl).map((r) => clamp(centreOf(r)));
  const clC0 = clamp(centreOf(wordRects(scene, clRose)[0]));
  const anchorR = relativeRect(scene, anchor);
  const marcusPoint = clamp({ x: anchorR.left + 6, y: anchorR.top + anchorR.height / 2 });
  if (hlC.length === 0) return;

  // Notes slide in from the right on desktop, or rise 12px when docked on a phone.
  const slideIn = (note: HTMLElement, at: number) => {
    if (phone) {
      tl.add(note, { opacity: [0, 1], translateY: [12, 0], duration: 500, ease: 'out(3)' }, at);
    } else {
      tl.add(note, { opacity: [0, 1], translateX: [18, 0], duration: 500, ease: 'out(3)' }, at);
    }
  };

  // Resting state at t = 0 (every loop starts here).
  tl.set(cursor, { x: start.x, y: start.y, opacity: 0 }, 0);
  tl.set(hl, { backgroundSize: '0% 100%' }, 0);
  tl.set([hlRose, clRose], { '--rose-a': 0 }, 0);
  tl.set(anchor, { '--sky-a': 0 }, 0);
  tl.set(chip, { opacity: 0, translateY: 4 }, 0);
  for (const note of [claraNote, marcusNote]) {
    if (phone) tl.set(note, { opacity: 0, translateX: 0, translateY: 12 }, 0);
    else tl.set(note, { opacity: 0, translateX: 18, translateY: 0 }, 0);
  }

  // Beat 1 (0–1.2 s): the "You" cursor glides to the start of the highlight.
  tl.add(cursor, { opacity: [0, 1], duration: 300, ease: 'out(2)' }, 0);
  tl.add(cursor, { x: [start.x, hlC[0].x], y: [start.y, hlC[0].y], duration: 1200, ease: 'inOut(3)' }, 0);

  // Beat 2 (1.2–2.6 s): the cursor walks the words while the amber stroke fills left to right.
  const wordAt = (i: number) => 1200 + i * 280;
  for (let i = 1; i < hlC.length; i++) {
    tl.add(
      cursor,
      { x: [hlC[i - 1].x, hlC[i].x], y: [hlC[i - 1].y, hlC[i].y], duration: 280, ease: 'inOut(2)' },
      wordAt(i) - 280
    );
  }
  tl.add(hl, { backgroundSize: ['0% 100%', '100% 100%'], duration: 1400, ease: 'out(2)' }, 1200);

  // Beat 3 (2.6–3.6 s): Clara's rose underline lands on the same phrase; the chip confirms it.
  tl.add(hlRose, { '--rose-a': [0, 1], duration: 400, ease: 'out(2)' }, 2640);
  tl.add(chip, { opacity: [0, 1], translateY: [4, 0], duration: 400, ease: 'out(3)' }, 2900);

  // Beat 4 (4.0–5.0 s): the cursor moves up to Clara's phrase in paragraph two.
  tl.add(cursor, { x: [hlC[4].x, clC0.x], y: [hlC[4].y, clC0.y], duration: 600, ease: 'inOut(3)' }, 4000);
  tl.add(clRose, { '--rose-a': [0, 1], duration: 400, ease: 'out(2)' }, 4600);
  tl.add(cursor, { opacity: [1, 0], duration: 250, ease: 'out(2)' }, 4800);

  // Beat 5 (5.0–7.5 s): Clara's margin note appears beside paragraph two.
  slideIn(claraNote, 5000);

  // Beat 6 (7.5–9.5 s): the cursor rests on Marcus's clause; his note appears beside paragraph four.
  // On a phone Marcus's card takes Clara's place in the same docked spot.
  if (phone) tl.add(claraNote, { opacity: [1, 0], duration: 300, ease: 'out(2)' }, 7300);
  tl.set(cursor, { x: marcusPoint.x, y: marcusPoint.y }, 6900);
  tl.add(cursor, { opacity: [0, 1], duration: 250, ease: 'out(2)' }, 6900);
  tl.add(cursor, { opacity: [1, 0], duration: 250, ease: 'out(2)' }, 7700);
  tl.add(anchor, { '--sky-a': [0, 1], duration: 400, ease: 'out(2)' }, 7200);
  slideIn(marcusNote, 7500);

  // Beat 7 (9.5–9.9 s): everything fades back to the resting page, then the loop repeats.
  tl.add([claraNote, marcusNote, chip], { opacity: [1, 0], duration: 400, ease: 'out(2)' }, 9500);
  tl.add(hl, { backgroundSize: ['100% 100%', '0% 100%'], duration: 400, ease: 'out(2)' }, 9500);
  tl.add([hlRose, clRose], { '--rose-a': [1, 0], duration: 400, ease: 'out(2)' }, 9500);
  tl.add(anchor, { '--sky-a': [1, 0], duration: 400, ease: 'out(2)' }, 9500);

  // Holds the loop at 10 s, so the loop delay starts from the resting page.
  tl.call(() => undefined, 10000);
}

/* ------------------------------------------------------------------ */
/* Component                                                           */
/* ------------------------------------------------------------------ */

export function HeroSameSentenceDemo() {
  const sceneRef = useRef<HTMLDivElement | null>(null);
  const cursorRef = useRef<HTMLDivElement | null>(null);
  const chipRef = useRef<HTMLDivElement | null>(null);
  const [phone, setPhone] = useState(false);

  const buildTimeline = useCallback(
    (tl: Timeline) => buildHeroTimeline(tl, sceneRef.current, cursorRef.current),
    []
  );

  const demo = useDemoTimeline({ targetRef: sceneRef, buildTimeline });
  const staticFrame = demo.staticFrame;

  useLayoutEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    const apply = () => {
      setPhone(isPhoneWidth());
      layoutFloaters(scene, chipRef.current);
    };
    apply();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(apply);
    ro.observe(scene);
    return () => ro.disconnect();
  }, []);

  // Static frame: both highlights, Clara's note and the chip. On a phone Marcus's card stays out of the frame.
  const claraStatic = staticFrame ? STATIC_VISIBLE : undefined;
  const marcusStatic = staticFrame && !phone ? STATIC_VISIBLE : undefined;

  return (
    <div className="marge-demo-root">
      <DemoStage
        label={HERO_DEMO_LABEL}
        sceneRef={sceneRef}
        controlsHidden={staticFrame}
        paused={demo.paused}
        onTogglePause={demo.togglePause}
        onReplay={demo.replay}
      >
        <div className="marge-demo-header">{HERO_DEMO_BOOK_LINE}</div>

        <div data-demo="page" className="marge-demo-page marge-font-source-serif">
          <p className="marge-demo-p" data-demo="p2">
            {P2_BEFORE}
            <span
              data-demo="cl-rose"
              className="marge-demo-mark-rose"
              style={staticFrame ? STATIC_ROSE : undefined}
            >
              {HERO_DEMO_PHRASES.claraMark}
            </span>
            {P2_AFTER}
          </p>
          <div data-demo="slot-clara" className="marge-demo-slot">
            <MarginNote
              note={HERO_DEMO_NOTES.clara}
              tone="rose"
              demoKey="note-clara"
              style={claraStatic}
            />
          </div>
          <p className="marge-demo-p marge-demo-p3">{HERO_DEMO_PARAGRAPHS.p3}</p>
          <p className="marge-demo-p" data-demo="p4">
            {P4_BEFORE}
            <span
              data-demo="marcus-anchor"
              className="marge-demo-mark-sky"
              style={staticFrame && !phone ? STATIC_SKY : undefined}
            >
              {HERO_DEMO_PHRASES.marcusAnchor}
            </span>
            {P4_MIDDLE}
            <span
              data-demo="hl-rose"
              className="marge-demo-mark-rose"
              style={staticFrame ? STATIC_ROSE : undefined}
            >
              <span
                data-demo="hl"
                className="marge-demo-mark-hl"
                style={staticFrame ? STATIC_SWEPT : undefined}
              >
                {HERO_DEMO_PHRASES.readerHighlight}
              </span>
            </span>
            {P4_AFTER}
          </p>
          <div data-demo="slot-marcus" className="marge-demo-slot">
            <MarginNote
              note={HERO_DEMO_NOTES.marcus}
              tone="sky"
              demoKey="note-marcus"
              style={marcusStatic}
            />
          </div>
        </div>

        <div
          ref={chipRef}
          data-demo="chip"
          className="marge-demo-chip"
          style={staticFrame ? STATIC_VISIBLE : undefined}
        >
          <span aria-hidden="true" className="marge-demo-chip-dot" />
          {HERO_DEMO_CHIP_TEXT}
        </div>

        <DemoCursor ref={cursorRef} />
      </DemoStage>

      <p className="mt-4 text-center text-xs text-[#6B645F]">{HERO_DEMO_CAPTION}</p>
    </div>
  );
}
