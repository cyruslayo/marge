import { useCallback, useEffect, useRef, type CSSProperties, type RefObject } from 'react';
import type { Timeline } from 'animejs';
import { DemoCursor } from './DemoCursor';
import { DemoStage } from './DemoStage';
import { useDemoTimeline } from './useDemoTimeline';
import {
  buildInviteUrl,
  HOW_IT_STARTS_BOOK,
  HOW_IT_STARTS_DEMO_CAPTION,
  HOW_IT_STARTS_DEMO_LABEL,
  HOW_IT_STARTS_PLACEHOLDERS,
  HOW_IT_STARTS_ROSTER,
  HOW_IT_STARTS_SHEET,
  HOW_IT_STARTS_SHELF_LABEL,
  HOW_IT_STARTS_TIMING,
} from './howItStartsDemoContent';

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

interface Point {
  x: number;
  y: number;
}

type Step = '1' | '2' | '3';

const EDGE_PAD_PX = 8;
const clampN = (value: number, lo: number, hi: number) => Math.max(lo, Math.min(value, hi));

/**
 * Offset of an element from an ancestor, summed through offsetParent. Transforms are ignored,
 * so the sheet and its panes report their resting positions even while translated away.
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

/** Sets or clears the active step on the section's list. Colour only: the step text is never hidden. */
function setActiveStep(list: HTMLElement | null, step: Step | null) {
  if (!list) return;
  if (step) list.dataset.active = step;
  else delete list.dataset.active;
}

/* ------------------------------------------------------------------ */
/* Timeline (about 11 s): beat 1 pick, beat 2 send, beat 3 start, reset */
/* Only transform and opacity are animated. No book text ever fades.   */
/* ------------------------------------------------------------------ */

function buildHowItStartsTimeline(
  tl: Timeline,
  scene: HTMLElement | null,
  cursor: HTMLElement | null,
  steps: HTMLElement | null
) {
  // A rebuild (resize, replay) can seek into the middle of a beat, and revert() does not undo call side effects.
  setActiveStep(steps, null);
  if (!scene || !cursor) return;
  const circle = scene.querySelector<HTMLElement>('[data-demo="hs-circle"]');
  const sheet = scene.querySelector<HTMLElement>('[data-demo="hs-sheet"]');
  const paneInitial = scene.querySelector<HTMLElement>('[data-demo="hs-pane-initial"]');
  const paneCreated = scene.querySelector<HTMLElement>('[data-demo="hs-pane-created"]');
  const createBtn = scene.querySelector<HTMLElement>('[data-demo="hs-create"]');
  const copyBtn = scene.querySelector<HTMLElement>('[data-demo="hs-copy"]');
  const copyLabel = scene.querySelector<HTMLElement>('[data-demo="hs-copy-label"]');
  const copiedLabel = scene.querySelector<HTMLElement>('[data-demo="hs-copied-label"]');
  const rowHost = scene.querySelector<HTMLElement>('[data-demo="hs-row-host"]');
  const rowClara = scene.querySelector<HTMLElement>('[data-demo="hs-row-clara"]');
  if (
    !circle || !sheet || !paneInitial || !paneCreated || !createBtn || !copyBtn || !copyLabel || !copiedLabel ||
    !rowHost || !rowClara
  ) {
    return;
  }

  // Keep the cursor inside the scene. Every target is measured here, after the layout is final.
  const width = scene.clientWidth;
  const height = scene.clientHeight;
  const cursorW = cursor.offsetWidth;
  const cursorH = cursor.offsetHeight;
  const clamp = (p: Point): Point => ({
    x: clampN(p.x, 0, width - EDGE_PAD_PX - cursorW),
    y: clampN(p.y, 0, height - EDGE_PAD_PX - cursorH),
  });
  const pointOn = (el: HTMLElement) => clamp(centreWithin(el, scene));

  const startPt = clamp({ x: width * 0.86, y: height * 0.08 });
  const circlePt = pointOn(circle);
  const createPt = pointOn(createBtn);
  const copyPt = pointOn(copyBtn);

  // Resting state at t = 0. Every loop starts here.
  tl.set(cursor, { x: startPt.x, y: startPt.y, opacity: 0, scale: 1 }, 0);
  tl.set(sheet, { translateY: '100%' }, 0);
  tl.set(paneInitial, { translateY: '0%' }, 0);
  tl.set(paneCreated, { translateY: '100%' }, 0);
  tl.set(copyLabel, { opacity: 1 }, 0);
  tl.set(copiedLabel, { opacity: 0 }, 0);
  tl.set(rowHost, { opacity: 0, translateY: 8 }, 0);
  tl.set(rowClara, { opacity: 0, translateY: 8 }, 0);
  tl.call(() => setActiveStep(steps, '1'), 0);

  // Beat 1 (0–3 s): the cursor finds Circle on the sample book and taps it.
  tl.add(cursor, { opacity: [0, 1], duration: 300, ease: 'out(2)' }, 0);
  tl.add(
    cursor,
    { x: [startPt.x, circlePt.x], y: [startPt.y, circlePt.y], duration: 1000, ease: 'inOut(3)' },
    300
  );
  tl.add(cursor, { scale: [1, 0.8, 1], duration: 200, ease: 'out(2)' }, 1400);
  tl.add(circle, { scale: [1, 0.92, 1], duration: 200, ease: 'out(2)' }, 1400);

  // Beat 2 (3–7.5 s): the sheet slides up, the cursor creates the circle, then copies the link.
  tl.call(() => setActiveStep(steps, '2'), HOW_IT_STARTS_TIMING.step2);
  tl.add(sheet, { translateY: ['100%', '0%'], duration: 600, ease: 'out(3)' }, HOW_IT_STARTS_TIMING.step2);
  tl.add(
    cursor,
    { x: [circlePt.x, createPt.x], y: [circlePt.y, createPt.y], duration: 800, ease: 'inOut(3)' },
    3400
  );
  tl.add(cursor, { scale: [1, 0.8, 1], duration: 200, ease: 'out(2)' }, 4200);
  tl.add(createBtn, { scale: [1, 0.96, 1], duration: 200, ease: 'out(2)' }, 4200);
  tl.add(paneInitial, { translateY: ['0%', '-100%'], duration: 500, ease: 'out(3)' }, 4400);
  tl.add(paneCreated, { translateY: ['100%', '0%'], duration: 500, ease: 'out(3)' }, 4400);
  tl.add(
    cursor,
    { x: [createPt.x, copyPt.x], y: [createPt.y, copyPt.y], duration: 800, ease: 'inOut(3)' },
    5200
  );
  tl.add(cursor, { scale: [1, 0.8, 1], duration: 200, ease: 'out(2)' }, 6100);
  tl.add(copyBtn, { scale: [1, 0.96, 1], duration: 200, ease: 'out(2)' }, 6100);
  // Cross-fade the two UI labels inside one grid cell, so they never show stacked.
  tl.add(copyLabel, { opacity: [1, 0], duration: 250, ease: 'out(2)' }, 6200);
  tl.add(copiedLabel, { opacity: [0, 1], duration: 250, ease: 'out(2)' }, 6200);
  tl.add(cursor, { opacity: [1, 0], duration: 300, ease: 'out(2)' }, 7000);

  // Beat 3 (7.5–10 s): the host row is first, then Clara's row slides in. Then a short hold.
  tl.call(() => setActiveStep(steps, '3'), HOW_IT_STARTS_TIMING.step3);
  tl.add(rowHost, { opacity: [0, 1], translateY: [8, 0], duration: 400, ease: 'out(3)' }, 7600);
  tl.add(rowClara, { opacity: [0, 1], translateY: [8, 0], duration: 500, ease: 'out(3)' }, 8400);

  // Reset (10–11 s): the sheet slides away and the step highlight clears before the loop restarts.
  tl.call(() => setActiveStep(steps, null), HOW_IT_STARTS_TIMING.reset);
  tl.add(sheet, { translateY: ['0%', '100%'], duration: 600, ease: 'in(2)' }, HOW_IT_STARTS_TIMING.reset);
  tl.call(() => undefined, HOW_IT_STARTS_TIMING.end);
}

/* ------------------------------------------------------------------ */
/* Component                                                           */
/* ------------------------------------------------------------------ */

const STATIC_NO_TRANSFORM: CSSProperties = { transform: 'none' };
const STATIC_SHOWN: CSSProperties = { opacity: 1 };
const STATIC_HIDDEN: CSSProperties = { opacity: 0 };

export interface HowItStartsDemoProps {
  /** The section's step list. The timeline sets data-active on it (colour sync only). */
  stepsRef: RefObject<HTMLElement | null>;
}

export function HowItStartsDemo({ stepsRef }: HowItStartsDemoProps) {
  const sceneRef = useRef<HTMLDivElement | null>(null);
  const cursorRef = useRef<HTMLDivElement | null>(null);

  const buildTimeline = useCallback(
    (tl: Timeline) =>
      buildHowItStartsTimeline(tl, sceneRef.current, cursorRef.current, stepsRef.current),
    [stepsRef]
  );

  const demo = useDemoTimeline({ targetRef: sceneRef, buildTimeline, loopDelayMs: 0 });
  const staticFrame = demo.staticFrame;

  // The step highlight is only ever set by the timeline. Clear it when the demo goes static or unmounts.
  useEffect(() => {
    const list = stepsRef.current;
    if (staticFrame) setActiveStep(list, null);
    return () => setActiveStep(list, null);
  }, [staticFrame, stepsRef]);

  const inviteUrl = buildInviteUrl(typeof window === 'undefined' ? 'localhost' : window.location.host);
  const sheet = HOW_IT_STARTS_SHEET;

  return (
    <div className="marge-demo-root" data-testid="how-it-starts-demo">
      <DemoStage
        label={HOW_IT_STARTS_DEMO_LABEL}
        sceneRef={sceneRef}
        controlsHidden={staticFrame}
        paused={demo.paused}
        onTogglePause={demo.togglePause}
        onReplay={demo.replay}
        tone="lilac"
      >
        <div className="marge-demo-hs-shelf">
          <p className="marge-demo-hs-shelf-label">{HOW_IT_STARTS_SHELF_LABEL}</p>

          <div className="marge-demo-hs-card">
            <div className="marge-demo-hs-cover" aria-hidden="true">
              <span lang="en" className="marge-demo-hs-cover-title">
                {/* Soft hyphen: the narrow cover breaks "Archipelago" as "Archi-pelago", never mid-letter. */}
                {HOW_IT_STARTS_BOOK.title.replace('Archipelago', 'Archi\u00ADpelago')}
              </span>
            </div>
            <div className="marge-demo-hs-card-main">
              <p className="marge-demo-hs-card-title">{HOW_IT_STARTS_BOOK.title}</p>
              <p className="marge-demo-hs-card-author">{HOW_IT_STARTS_BOOK.author}</p>
              <div className="marge-demo-hs-bar">
                <span style={{ width: `${HOW_IT_STARTS_BOOK.progressPct}%` }} />
              </div>
              <div className="marge-demo-hs-card-row">
                <span className="marge-demo-hs-card-progress">{HOW_IT_STARTS_BOOK.progressLabel}</span>
                <span data-demo="hs-circle" className="marge-demo-hs-pill">
                  Circle
                </span>
              </div>
            </div>
          </div>

          {HOW_IT_STARTS_PLACEHOLDERS.map((book, index) => (
            <div
              key={book.title}
              className={`marge-demo-hs-card${index > 1 ? ' marge-demo-hs-card-extra' : ''}`}
            >
              <div className="marge-demo-hs-cover marge-demo-hs-cover-plain" aria-hidden="true" />
              <div className="marge-demo-hs-card-main">
                <p className="marge-demo-hs-card-title">{book.title}</p>
                <p className="marge-demo-hs-card-author">{book.author}</p>
                <div className="marge-demo-hs-bar">
                  <span style={{ width: `${book.progressPct}%` }} />
                </div>
                <div className="marge-demo-hs-card-row">
                  <span className="marge-demo-hs-card-progress">{book.progressLabel}</span>
                  <span className="marge-demo-hs-pill">Circle</span>
                </div>
              </div>
            </div>
          ))}
        </div>

        <div
          data-demo="hs-sheet"
          className="marge-demo-hs-sheet"
          style={staticFrame ? STATIC_NO_TRANSFORM : undefined}
        >
          <span className="marge-demo-hs-grip" aria-hidden="true" />
          <div className="marge-demo-hs-head">
            <p className="marge-demo-hs-title-sheet">{sheet.title}</p>
            <p className="marge-demo-hs-sub">{sheet.subtitle}</p>
          </div>

          <div className="marge-demo-hs-body">
            {staticFrame ? null : (
              <div data-demo="hs-pane-initial" className="marge-demo-hs-pane">
                <p className="marge-demo-hs-text">{sheet.body}</p>
                <div className="marge-demo-hs-check">
                  <span className="marge-demo-hs-box" aria-hidden="true" />
                  <span className="marge-demo-hs-check-text">
                    <span className="marge-demo-hs-check-label">{sheet.checkboxLabel}</span>
                    <span className="marge-demo-hs-check-detail">{sheet.checkboxDetail}</span>
                  </span>
                </div>
                <span data-demo="hs-create" className="marge-demo-hs-primary">
                  {sheet.create}
                </span>
              </div>
            )}

            <div
              data-demo="hs-pane-created"
              className="marge-demo-hs-pane marge-demo-hs-pane-created"
              style={staticFrame ? STATIC_NO_TRANSFORM : undefined}
            >
              <span className="marge-demo-hs-badge">{sheet.badge}</span>
              <p className="marge-demo-hs-text">{sheet.inviteIntro}</p>
              <span className="marge-demo-hs-url">{inviteUrl}</span>
              <div className="marge-demo-hs-actions">
                <span
                  data-demo="hs-copy"
                  className="flex min-h-[40px] flex-1 items-center justify-center rounded-xl bg-stone-900 px-3 text-xs font-medium text-white"
                >
                  <span className="marge-demo-hs-swap">
                    <span data-demo="hs-copy-label" style={staticFrame ? STATIC_HIDDEN : undefined}>
                      {sheet.copy}
                    </span>
                    <span
                      data-demo="hs-copied-label"
                      className="marge-demo-hs-copied"
                      style={staticFrame ? STATIC_SHOWN : undefined}
                    >
                      {sheet.copied}
                    </span>
                  </span>
                </span>
                <span className="flex min-h-[40px] flex-1 items-center justify-center rounded-xl border border-stone-300 bg-white px-3 text-xs font-medium text-stone-800">
                  {sheet.share}
                </span>
                <span className="flex min-h-[40px] flex-1 items-center justify-center rounded-xl border border-emerald-300 bg-emerald-50 px-3 text-xs font-medium text-emerald-900">
                  {sheet.whatsapp}
                </span>
              </div>
              <p className="marge-demo-hs-readers">{sheet.readers}</p>
              <div className="marge-demo-hs-roster">
                <div data-demo="hs-row-host" className="marge-demo-hs-row">
                  <span className="marge-demo-hs-avatar-spacer" aria-hidden="true" />
                  <span>{HOW_IT_STARTS_ROSTER.host}</span>
                </div>
                <div data-demo="hs-row-clara" className="marge-demo-hs-row">
                  <span className="marge-demo-hs-avatar" aria-hidden="true">
                    {HOW_IT_STARTS_ROSTER.memberInitial}
                  </span>
                  <span>{HOW_IT_STARTS_ROSTER.member}</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        {staticFrame ? null : <DemoCursor ref={cursorRef} />}
      </DemoStage>

      <p className="mt-4 text-center text-xs text-[#6B645F]">{HOW_IT_STARTS_DEMO_CAPTION}</p>
    </div>
  );
}
