import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { Timeline } from 'animejs';
import { DemoCursor } from './DemoCursor';
import { DemoStage } from './DemoStage';
import { isPhoneWidth, useDemoTimeline } from './useDemoTimeline';
import {
  FRIEND_NOTE_DEMO_BOOK_LINE,
  FRIEND_NOTE_DEMO_CAPTION,
  FRIEND_NOTE_DEMO_LABEL,
  FRIEND_NOTE_DEMO_NOTES,
  FRIEND_NOTE_DEMO_PARAGRAPHS,
  FRIEND_NOTE_DEMO_PHRASES,
} from './friendNoteDemoContent';

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

const BAR_BASE = '#D6CFC4';
const BAR_ON = '#d97706';
const BARS_DESKTOP = 40;
const BARS_PHONE = 28;
/** Reading line sits this far down the viewport (fraction of its height), unless Clara's paragraph needs it higher. */
const READING_LINE_RATIO = 0.42;
/** At t = 0 Clara's paragraph sits this far below the reading line, so it is not read yet. */
const P2_CLEARANCE_PX = 24;
/** A thread's bottom keeps at least this gap above the viewport's bottom edge. */
const EDGE_PAD = 14;
/** Share of the waveform filled in the static frame (about 0:07 played). */
const STATIC_FILL = 0.6;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** Splits text once around a phrase: [before, after]. The phrase must occur exactly once. */
function splitOnce(text: string, phrase: string): [string, string] {
  const at = text.indexOf(phrase);
  if (at < 0) throw new Error(`Friend-note demo phrase not found: ${phrase}`);
  return [text.slice(0, at), text.slice(at + phrase.length)];
}

const [P2_BEFORE, P2_AFTER] = splitOnce(
  FRIEND_NOTE_DEMO_PARAGRAPHS.p2,
  FRIEND_NOTE_DEMO_PHRASES.claraAnchor
);
const [P3_BEFORE, P3_AFTER] = splitOnce(
  FRIEND_NOTE_DEMO_PARAGRAPHS.p3,
  FRIEND_NOTE_DEMO_PHRASES.marcusAnchor
);

function barCount(phone: boolean) {
  return phone ? BARS_PHONE : BARS_DESKTOP;
}

/** Deterministic waveform heights, in px, so every render draws the same bars. */
function barHeight(i: number): string {
  return `${Math.round(7 + 10 * (0.5 + 0.5 * Math.sin(i * 1.7 + 0.4)) + ((i * 5) % 4))}px`;
}

interface Point {
  x: number;
  y: number;
}

/** Offset of an element from an ancestor, summed through offsetParent (ignores transforms). */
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

interface FriendNoteMetrics {
  /** Viewport height. */
  H: number;
  /** Reading line, from the top of the viewport. */
  Y: number;
  /** Viewport origin inside the scene. */
  vpX: number;
  vpY: number;
  /** Track offsets (translateY) at the start, at Clara's mark, and at Marcus's mark. */
  o0: number;
  oClara: number;
  oMarcus: number;
  /** Full heights of the two threads (open). */
  claraH: number;
  marcusH: number;
  /** Bottom of Clara's thread, in track coordinates. */
  claraBottom: number;
  /** Centre of the voice play button, in scene coordinates, once the track has scrolled to oMarcus. */
  playX: number;
  playY: number;
}

/**
 * Reads every position the script needs from the real layout. Call it only while the threads are
 * collapsed (their CSS default), so offsets describe the resting page.
 */
/** Reading line, from the viewport top: the default ratio, but never so low that Clara's paragraph starts above it. */
function readingLineY(H: number, p2Y: number): number {
  return Math.max(0, Math.min(Math.round(H * READING_LINE_RATIO), p2Y - P2_CLEARANCE_PX));
}

function measure(scene: HTMLElement): FriendNoteMetrics | null {
  const at = <T extends HTMLElement = HTMLElement>(key: string) =>
    scene.querySelector<T>(`[data-demo="${key}"]`);
  const viewport = at('fn-viewport');
  const track = at('fn-track');
  const p2 = at('fn-p2');
  const p3 = at('fn-p3');
  const wrapC = at('fn-wrap-clara');
  const wrapM = at('fn-wrap-marcus');
  const play = at('fn-play');
  if (!viewport || !track || !p2 || !p3 || !wrapC || !wrapM || !play) return null;

  const H = viewport.clientHeight;
  const vp = offsetWithin(viewport, scene);
  const p2Y = offsetWithin(p2, track).y;
  const Y = readingLineY(H, p2Y);

  const p3Y = offsetWithin(p3, track).y;
  const claraY = offsetWithin(wrapC, track).y;
  const marcusY = offsetWithin(wrapM, track).y;
  const claraH = wrapC.scrollHeight;
  const marcusH = wrapM.scrollHeight;
  const claraBottom = claraY + claraH;

  // The track starts at rest (o0 = 0), with the first paragraph just under the header.
  // Clara's sentence crosses the reading line at t = 3 s, and her thread stays inside the card.
  const o0 = 0;
  const oClara = Math.min(Y - p2Y, H - EDGE_PAD - claraBottom);
  // Marcus's paragraph moves down by Clara's thread height once that thread is open.
  const oMarcus = Math.min(
    oClara,
    Y - (p3Y + claraH),
    H - EDGE_PAD - (marcusY + claraH + marcusH)
  );

  // The play button, read at rest: Clara's thread is still closed when the reader sees it, so add its height
  // (the Marcus wrapper sits below Clara's thread), then the track's scroll at oMarcus.
  const playAt = offsetWithin(play, scene);
  return {
    H,
    Y,
    vpX: vp.x,
    vpY: vp.y,
    o0,
    oClara,
    oMarcus,
    claraH,
    marcusH,
    claraBottom,
    playX: playAt.x + play.offsetWidth / 2,
    playY: playAt.y + play.offsetHeight / 2 + claraH + oMarcus,
  };
}

/* ------------------------------------------------------------------ */
/* Timeline script (about 11 s, then the hook's loop delay)            */
/* ------------------------------------------------------------------ */

function buildFriendNoteTimeline(tl: Timeline, scene: HTMLElement | null, cursor: HTMLElement | null) {
  if (!scene || !cursor) return;
  const m = measure(scene);
  if (!m) return;

  const at = <T extends HTMLElement = HTMLElement>(key: string) =>
    scene.querySelector<T>(`[data-demo="${key}"]`);
  const track = at('fn-track');
  const markC = at('fn-mark-clara');
  const markM = at('fn-mark-marcus');
  const wrapC = at('fn-wrap-clara');
  const wrapM = at('fn-wrap-marcus');
  const innerC = at('fn-thread-clara');
  const innerM = at('fn-thread-marcus');
  const play = at('fn-play');
  const dur = at('fn-dur');
  const bars = Array.from(scene.querySelectorAll<HTMLElement>('[data-demo="fn-bar"]'));
  if (!track || !markC || !markM || !wrapC || !wrapM || !innerC || !innerM || !play || !dur) return;
  if (bars.length === 0) return;

  const phone = isPhoneWidth();
  const W = scene.clientWidth;
  const SH = scene.clientHeight;
  const cw = cursor.offsetWidth;
  const ch = cursor.offsetHeight;
  // Lesson (c): keep the arrow and its "You" pill inside the scene.
  const clamp = (p: Point): Point => ({
    x: Math.max(0, Math.min(p.x, W - 8 - cw)),
    y: Math.max(0, Math.min(p.y, SH - 8 - ch)),
  });
  const startPt = clamp({ x: W * (phone ? 0.7 : 0.9), y: m.vpY + m.H * 0.2 });
  const restPt = clamp({ x: W * (phone ? 0.72 : 0.8), y: m.vpY + m.Y + 26 });
  const playPt = clamp({ x: m.playX, y: m.playY });

  const setDur = (text: string) => {
    dur.textContent = text;
  };

  // Resting page at t = 0. Threads are collapsed by CSS; only the timeline opens them.
  tl.set(track, { translateY: m.o0 }, 0);
  tl.set(cursor, { x: startPt.x, y: startPt.y, opacity: 0 }, 0);
  tl.set(markC, { '--rose-a': 0 }, 0);
  tl.set(markM, { '--sky-a': 0 }, 0);
  tl.set([wrapC, wrapM], { height: 0 }, 0);
  tl.set([innerC, innerM], { opacity: 0 }, 0);
  tl.set(bars, { backgroundColor: BAR_BASE }, 0);
  tl.set(play, { scale: 1 }, 0);
  tl.call(() => setDur('0:00'), 0);

  // 0–3 s: you are reading; the text scrolls up slowly. Clara's sentence is below the line.
  tl.add(track, { translateY: [m.o0, m.oClara], duration: 3000, ease: 'linear' }, 0);

  // 1.5–3 s: the "You" cursor enters and rests near the text.
  tl.add(cursor, { opacity: [0, 1], duration: 400, ease: 'out(2)' }, 1500);
  tl.add(cursor, { x: [startPt.x, restPt.x], y: [startPt.y, restPt.y], duration: 1500, ease: 'inOut(2)' }, 1500);

  // 3 s: your place passes Clara's sentence. Her mark fades in, then her thread opens under it.
  tl.add(markC, { '--rose-a': [0, 1], duration: 400, ease: 'out(2)' }, 3000);
  tl.add(wrapC, { height: [0, m.claraH], duration: 700, ease: 'out(3)' }, 3200);
  tl.add(innerC, { opacity: [0, 1], duration: 500, ease: 'out(2)' }, 3300);

  // 3–5.6 s: the text scrolls on to Marcus's sentence.
  tl.add(track, { translateY: [m.oClara, m.oMarcus], duration: 2600, ease: 'inOut(2)' }, 3000);

  // 5.6–6.6 s: Marcus's sentence gets the sky mark, and his thread opens with a voice entry.
  tl.add(markM, { '--sky-a': [0, 1], duration: 400, ease: 'out(2)' }, 5600);
  tl.add(wrapM, { height: [0, m.marcusH], duration: 700, ease: 'out(3)' }, 6000);
  tl.add(innerM, { opacity: [0, 1], duration: 500, ease: 'out(2)' }, 6100);

  // 6.1–6.9 s: the cursor moves to the play button, then presses it.
  tl.add(cursor, { x: [restPt.x, playPt.x], y: [restPt.y, playPt.y], duration: 800, ease: 'inOut(3)' }, 6100);
  tl.add(play, { scale: [1, 0.92], duration: 120, ease: 'out(2)' }, 6950);
  tl.add(play, { scale: [0.92, 1], duration: 160, ease: 'out(2)' }, 7070);

  // 7.15–9.15 s: the waveform fills left to right in amber, and the duration counts up to 0:07.
  const FILL_START = 7150;
  const FILL_MS = 2000;
  const step = FILL_MS / bars.length;
  bars.forEach((bar, i) => {
    tl.add(bar, { backgroundColor: [BAR_BASE, BAR_ON], duration: 180, ease: 'out(2)' }, FILL_START + i * step);
  });
  for (let k = 0; k <= 7; k++) {
    tl.call(() => setDur(`0:0${k}`), FILL_START + (k * FILL_MS) / 7);
  }

  // 9.4–10.8 s: everything resets smoothly for the loop: threads close, marks fade, scroll returns.
  tl.add(cursor, { opacity: [1, 0], duration: 300, ease: 'out(2)' }, 9400);
  tl.add([innerC, innerM], { opacity: [1, 0], duration: 350, ease: 'out(2)' }, 9400);
  tl.add(markC, { '--rose-a': [1, 0], duration: 400, ease: 'out(2)' }, 9400);
  tl.add(markM, { '--sky-a': [1, 0], duration: 400, ease: 'out(2)' }, 9400);
  tl.add(bars, { backgroundColor: [BAR_ON, BAR_BASE], duration: 300, ease: 'out(2)' }, 9400);
  tl.add(wrapC, { height: [m.claraH, 0], duration: 500, ease: 'inOut(2)' }, 9550);
  tl.add(wrapM, { height: [m.marcusH, 0], duration: 500, ease: 'inOut(2)' }, 9550);
  tl.add(track, { translateY: [m.oMarcus, m.o0], duration: 1100, ease: 'inOut(2)' }, 9700);

  // Holds the loop at 10.8 s, so the loop delay starts from the resting page.
  tl.call(() => undefined, 10800);
}

/* ------------------------------------------------------------------ */
/* Component                                                           */
/* ------------------------------------------------------------------ */

/** Phone keeps the card inside the viewport: the script uses only the visible column. */
export function FriendNoteDemo() {
  const sceneRef = useRef<HTMLDivElement | null>(null);
  const cursorRef = useRef<HTMLDivElement | null>(null);
  const readRef = useRef<HTMLDivElement | null>(null);
  const [phone, setPhone] = useState(false);

  const buildTimeline = useCallback(
    (tl: Timeline) => buildFriendNoteTimeline(tl, sceneRef.current, cursorRef.current),
    []
  );

  const demo = useDemoTimeline({ targetRef: sceneRef, buildTimeline });
  const staticFrame = demo.staticFrame;
  const staticRef = useRef(staticFrame);
  staticRef.current = staticFrame;

  // Layout: place the reading line, and in the static frame set the scroll and open both threads from measurement.
  useLayoutEffect(() => {
    const scene = sceneRef.current;
    const track = scene?.querySelector<HTMLElement>('[data-demo="fn-track"]');
    const read = readRef.current;
    if (!scene || !track || !read) return;

    const apply = () => {
      setPhone(isPhoneWidth());
      // The reading line depends on Clara's paragraph position, which the threads below it never move.
      const viewport = scene.querySelector<HTMLElement>('[data-demo="fn-viewport"]');
      const p2 = scene.querySelector<HTMLElement>('[data-demo="fn-p2"]');
      if (viewport && p2) {
        const Y = readingLineY(viewport.clientHeight, offsetWithin(p2, track).y);
        read.style.top = `${Y - 1}px`;
      }
      if (!staticRef.current) return;

      // Measure the resting page: collapse both threads, measure, then restore the static state.
      const wrapC = scene.querySelector<HTMLElement>('[data-demo="fn-wrap-clara"]');
      const wrapM = scene.querySelector<HTMLElement>('[data-demo="fn-wrap-marcus"]');
      if (!wrapC || !wrapM) return;
      const prevC = wrapC.style.height;
      const prevM = wrapM.style.height;
      wrapC.style.height = '0px';
      wrapM.style.height = '0px';
      const m = measure(scene);
      wrapC.style.height = prevC;
      wrapM.style.height = prevM;
      if (!m) return;

      // Phone: Clara's thread only. Desktop: both threads.
      const offset = isPhoneWidth() ? m.H - EDGE_PAD - m.claraBottom : m.oMarcus;
      track.style.transform = `translateY(${offset}px)`;
    };

    apply();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(apply);
    ro.observe(scene);
    return () => ro.disconnect();
  }, [staticFrame]);

  const count = barCount(phone);
  const staticOn = Math.round(count * STATIC_FILL);
  const claraStatic = staticFrame ? ({ '--rose-a': 1 } as CSSProperties) : undefined;
  const marcusStatic = staticFrame ? ({ '--sky-a': 1 } as CSSProperties) : undefined;
  const claraWrapStatic = staticFrame ? ({ height: 'auto' } as CSSProperties) : undefined;
  const claraInnerStatic = staticFrame ? ({ opacity: 1 } as CSSProperties) : undefined;
  // Phone static frame: Marcus's mark only, no thread.
  const marcusOpen = staticFrame && !phone;
  const marcusWrapStatic = marcusOpen ? ({ height: 'auto' } as CSSProperties) : undefined;
  const marcusInnerStatic = marcusOpen ? ({ opacity: 1 } as CSSProperties) : undefined;

  return (
    <div className="marge-demo-root" data-testid="friend-note-demo">
      <DemoStage
        tone="sage"
        label={FRIEND_NOTE_DEMO_LABEL}
        sceneRef={sceneRef}
        controlsHidden={staticFrame}
        paused={demo.paused}
        onTogglePause={demo.togglePause}
        onReplay={demo.replay}
      >
        <div className="marge-demo-header">{FRIEND_NOTE_DEMO_BOOK_LINE}</div>

        <div data-demo="fn-viewport" className="marge-demo-fn-viewport">
          <div ref={readRef} aria-hidden="true" className="marge-demo-fn-readline" />

          <div data-demo="fn-track" className="marge-demo-fn-track marge-font-source-serif">
            <p className="marge-demo-p">{FRIEND_NOTE_DEMO_PARAGRAPHS.p1}</p>

            <p className="marge-demo-p" data-demo="fn-p2">
              {P2_BEFORE}
              <span
                data-demo="fn-mark-clara"
                className="marge-demo-mark-rose"
                style={claraStatic}
              >
                {FRIEND_NOTE_DEMO_PHRASES.claraAnchor}
              </span>
              {P2_AFTER}
            </p>

            <div
              data-demo="fn-wrap-clara"
              className="marge-demo-fn-wrap"
              style={claraWrapStatic}
            >
              <aside
                data-demo="fn-thread-clara"
                className="marge-demo-fn-thread"
                style={claraInnerStatic}
              >
                <header className="marge-demo-fn-thread-head">
                  <span>Margin Thread (1)</span>
                  <span className="marge-demo-fn-collapse">Collapse</span>
                </header>
                <div className="marge-demo-fn-entry">
                  <div className="marge-demo-fn-entry-head">
                    <span className="marge-demo-fn-name marge-demo-fn-name-rose">
                      {FRIEND_NOTE_DEMO_NOTES.clara.author}
                    </span>
                    <span className="marge-demo-fn-type">{FRIEND_NOTE_DEMO_NOTES.clara.type}</span>
                    <span className="marge-demo-fn-time">{FRIEND_NOTE_DEMO_NOTES.clara.time}</span>
                  </div>
                  <p className="marge-demo-fn-anchor">{`\u201C${FRIEND_NOTE_DEMO_PHRASES.claraAnchor}\u201D`}</p>
                  <p className="marge-demo-fn-body">{FRIEND_NOTE_DEMO_NOTES.clara.body}</p>
                </div>
              </aside>
            </div>

            <p className="marge-demo-p" data-demo="fn-p3">
              {P3_BEFORE}
              <span
                data-demo="fn-mark-marcus"
                className="marge-demo-mark-sky"
                style={marcusStatic}
              >
                {FRIEND_NOTE_DEMO_PHRASES.marcusAnchor}
              </span>
              {P3_AFTER}
            </p>

            <div
              data-demo="fn-wrap-marcus"
              className="marge-demo-fn-wrap"
              style={marcusWrapStatic}
            >
              <aside
                data-demo="fn-thread-marcus"
                className="marge-demo-fn-thread"
                style={marcusInnerStatic}
              >
                <header className="marge-demo-fn-thread-head">
                  <span>Margin Thread (1)</span>
                  <span className="marge-demo-fn-collapse">Collapse</span>
                </header>
                <div className="marge-demo-fn-entry">
                  <div className="marge-demo-fn-entry-head">
                    <span className="marge-demo-fn-name marge-demo-fn-name-sky">
                      {FRIEND_NOTE_DEMO_NOTES.marcus.author}
                    </span>
                    <span className="marge-demo-fn-type">{FRIEND_NOTE_DEMO_NOTES.marcus.type}</span>
                    <span className="marge-demo-fn-time">{FRIEND_NOTE_DEMO_NOTES.marcus.time}</span>
                  </div>
                  <p className="marge-demo-fn-anchor">{`\u201C${FRIEND_NOTE_DEMO_PHRASES.marcusAnchor}\u201D`}</p>
                  <div className="marge-demo-fn-voice">
                    {/* Decorative: spans, not buttons, so the static frame has no controls inside the scene. */}
                    <span data-demo="fn-play" aria-hidden="true" className="marge-demo-fn-play">
                      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                        <path d="M4 2.2 L12 7 L4 11.8 Z" fill="currentColor" />
                      </svg>
                    </span>
                    <span className="marge-demo-fn-wave">
                      {Array.from({ length: count }, (_, i) => (
                        <span
                          key={`${count}-${i}`}
                          data-demo="fn-bar"
                          className="marge-demo-fn-bar"
                          style={{
                            height: barHeight(i),
                            ...(staticFrame && i < staticOn ? { backgroundColor: BAR_ON } : {}),
                          }}
                        />
                      ))}
                    </span>
                    <span data-demo="fn-dur" className="marge-demo-fn-dur">
                      {staticFrame ? FRIEND_NOTE_DEMO_NOTES.marcus.duration : '0:00'}
                    </span>
                  </div>
                </div>
              </aside>
            </div>
          </div>
        </div>

        <DemoCursor ref={cursorRef} />
      </DemoStage>

      <p className="mt-4 text-center text-xs text-[#6B645F]">{FRIEND_NOTE_DEMO_CAPTION}</p>
    </div>
  );
}
