/**
 * Whether someone is really here. The server's awake hours are limited (see DEPLOY.md, "Staying
 * inside the $5 plan"), and one forgotten tab with an open circle used to cost a whole night.
 */
const IDLE_MS = 15 * 60_000;
/** Long enough to answer a message and come back without the circle noticing. */
const HIDDEN_MS = 60_000;
const INPUTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll'] as const;

type Listener = (active: boolean) => void;

const listeners = new Set<Listener>();
let holds = 0;
let active = true;
let lastSeen = 0;
let hiddenAt: number | null = null;
let timer: number | null = null;

function check(): void {
  const now = Date.now();
  const away =
    hiddenAt !== null ? now - hiddenAt >= HIDDEN_MS : now - lastSeen >= IDLE_MS;
  const next = holds > 0 || !away;
  if (timer !== null) window.clearTimeout(timer);
  timer = null;
  if (next && holds === 0) {
    const due = hiddenAt !== null ? hiddenAt + HIDDEN_MS : lastSeen + IDLE_MS;
    timer = window.setTimeout(check, Math.max(0, due - now));
  }
  if (next === active) return;
  active = next;
  for (const listener of [...listeners]) listener(active);
}

/** Something happened that shows the reader is here, such as their host turning the page. */
export function noteReaderActivity(): void {
  lastSeen = Date.now();
  // The timer checks again when it fires, so pointer moves stay cheap.
  if (!active) check();
}

function onVisibility(): void {
  if (document.visibilityState === 'hidden') {
    hiddenAt ??= Date.now();
  } else {
    hiddenAt = null;
    lastSeen = Date.now();
  }
  check();
}

/** Calls back when the reader goes away and when they return. */
export function onReaderActive(listener: Listener): () => void {
  if (listeners.size === 0) {
    lastSeen = Date.now();
    hiddenAt = document.visibilityState === 'hidden' ? Date.now() : null;
    active = true;
    for (const type of INPUTS) {
      window.addEventListener(type, noteReaderActivity, { passive: true, capture: true });
    }
    document.addEventListener('visibilitychange', onVisibility);
  }
  listeners.add(listener);
  check();
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    for (const type of INPUTS) {
      window.removeEventListener(type, noteReaderActivity, { capture: true });
    }
    document.removeEventListener('visibilitychange', onVisibility);
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
  };
}

/** Counts the reader as here until released: people talking may not touch the screen for an hour. */
export function holdReaderActive(): () => void {
  holds += 1;
  if (listeners.size > 0) check();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
    lastSeen = Date.now();
    if (listeners.size > 0) check();
  };
}
