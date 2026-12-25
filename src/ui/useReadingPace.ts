import { useEffect, useRef, useState } from 'react';
import { addReading, FASTEST_WPM, paceWpm, parsePace, type ReadingPace } from '../core/readingPace';
import type { ReaderReadingMode } from './readerPrefs';

/** Kept on this device only. It is never synced or sent, and has nothing to do with shared reading time. */
export const PACE_KEY = 'marge:reading-pace';

/** A page is where the reader is once they stop turning; scrolling takes longer to come to rest. */
const PAGE_REST_MS = 300;
const SCROLL_REST_MS = 1200;
/** Short pages and small scrolls add up to this before they say anything about pace. */
const MIN_WORDS = 80;
/** Scrolling further than this at once is moving through the book, not reading it. */
const MAX_SCREENS = 1.25;

function loadPace(): ReadingPace {
  try {
    return parsePace(window.localStorage.getItem(PACE_KEY));
  } catch {
    return parsePace(null);
  }
}

function savePace(pace: ReadingPace): void {
  try {
    window.localStorage.setItem(PACE_KEY, JSON.stringify(pace));
  } catch {
    // Without storage the pace is learned again next time.
  }
}

/** Where the reader came to rest. */
interface Spot {
  mode: ReaderReadingMode;
  layout: string;
  chapter: number;
  page: number;
  pages: number;
  ending: boolean;
  scrollY: number;
  atBottom: boolean;
  /** Words from the start of the book to the first one on screen. */
  words: number;
  /** Reading time when they got here. */
  at: number;
}

/** True when `to` is the next thing someone reading at `from` would come to. */
function readsOn(from: Spot, to: Spot): boolean {
  if (from.mode !== to.mode || from.ending) return false;
  const paged = to.mode === 'paginated';
  const atChapterEnd = paged ? from.page >= from.pages - 1 : from.atBottom;
  if (to.ending) return atChapterEnd && to.chapter === from.chapter;
  if (to.chapter === from.chapter + 1) {
    return atChapterEnd && (paged ? to.page === 0 : to.scrollY < window.innerHeight / 2);
  }
  if (to.chapter !== from.chapter || to.layout !== from.layout) return false;
  return paged
    ? to.page === from.page + 1
    : Math.abs(to.scrollY - from.scrollY) <= window.innerHeight * MAX_SCREENS;
}

interface UseReadingPaceOptions {
  /** The open chapter is laid out and its pages are counted. */
  ready: boolean;
  /** Something is open over the page. The time does not count. */
  paused: boolean;
  /**
   * The time says nothing about this reader's pace, so nothing is learned from it: a voice is
   * reading, or a note is open beside text they may or may not go on reading.
   */
  unsure: boolean;
  mode: ReaderReadingMode;
  /** Changes whenever the text is laid out differently. */
  layout: string;
  /** The chapter's place in the book, counting by ones. */
  chapter: number;
  page: number;
  pages: number;
  /** The page after the book's last one is open. */
  ending: boolean;
  /** Words from the start of the book to the first one on screen. */
  findWords: () => number | null;
}

/** Learns how fast this reader reads, and keeps the exact word they are at. */
export function useReadingPace(options: UseReadingPaceOptions) {
  const { ready, paused, unsure, mode, layout, chapter, page, pages, ending } = options;
  const [wpm, setWpm] = useState(() => paceWpm(loadPace()));
  const [place, setPlace] = useState<{ chapter: number; words: number } | null>(null);

  const optionsRef = useRef(options);
  optionsRef.current = options;
  const spotRef = useRef<Spot | null>(null);
  const unsavedRef = useRef({ words: 0, ms: 0 });
  const clockRef = useRef<{ total: number; since: number | null }>({ total: 0, since: null });
  const movedAtRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);

  // Reading time runs only while the page can be seen and nothing covers it.
  useEffect(() => {
    const update = () => {
      const clock = clockRef.current;
      if (clock.since !== null) clock.total += Date.now() - clock.since;
      clock.since = !paused && document.visibilityState === 'visible' ? Date.now() : null;
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, [paused]);

  useEffect(() => {
    spotRef.current = null;
    unsavedRef.current = { words: 0, ms: 0 };
  }, [unsure]);

  const settleRef = useRef<() => void>(() => {});
  settleRef.current = () => {
    const now = optionsRef.current;
    const at = movedAtRef.current;
    timerRef.current = null;
    movedAtRef.current = null;
    if (!now.ready || at === null) return;
    const words = now.findWords();
    if (words === null) return;
    setPlace((prev) =>
      prev?.chapter === now.chapter && prev.words === words ? prev : { chapter: now.chapter, words }
    );
    if (now.unsure) return;

    const y = window.scrollY;
    const to: Spot = {
      mode: now.mode,
      layout: `${now.layout}:${window.innerWidth}`,
      chapter: now.chapter,
      page: now.page,
      pages: now.pages,
      ending: now.ending,
      scrollY: y,
      atBottom: y >= document.documentElement.scrollHeight - window.innerHeight - 4,
      words,
      at,
    };
    const from = spotRef.current;
    spotRef.current = to;
    if (!from) return;
    // Laid out again around the same word, for example when a picture loads: still the same page.
    if (from.words === words && from.chapter === to.chapter && !to.ending) {
      to.at = from.at;
      return;
    }

    const readWords = words - from.words;
    const ms = at - from.at;
    const unsaved = unsavedRef.current;
    // A small scroll can bring many words up at once, so there only a fresh stretch is judged.
    const flicked =
      (to.mode === 'paginated' || unsaved.ms === 0) && readWords > (ms / 60_000) * FASTEST_WPM;
    if (!readsOn(from, to) || flicked) {
      unsavedRef.current = { words: 0, ms: 0 };
      return;
    }
    unsaved.words += readWords;
    unsaved.ms += ms;
    if (unsaved.words < MIN_WORDS) return;
    unsavedRef.current = { words: 0, ms: 0 };
    const before = loadPace();
    const after = addReading(before, unsaved.words, unsaved.ms);
    if (after === before) return;
    savePace(after);
    setWpm(paceWpm(after));
  };

  const movedRef = useRef((restMs: number) => {
    const clock = clockRef.current;
    // Several moves in a row are one: reading stopped at the first and starts after the last.
    movedAtRef.current ??= clock.total + (clock.since === null ? 0 : Date.now() - clock.since);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => settleRef.current(), restMs);
  });

  useEffect(() => {
    if (ready) movedRef.current(PAGE_REST_MS);
  }, [ready, mode, layout, chapter, page, pages, ending]);

  useEffect(() => {
    if (mode !== 'scroll') return;
    const onScroll = () => movedRef.current(SCROLL_REST_MS);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [mode]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = null;
      movedAtRef.current = null;
    },
    []
  );

  return { wpm, place };
}
