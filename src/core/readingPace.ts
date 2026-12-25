import { DEFAULT_READING_WPM } from './readingStats';

/** What a reader has read, as running totals. Older reading fades as new reading comes in. */
export interface ReadingPace {
  words: number;
  ms: number;
}

export const NO_PACE: ReadingPace = { words: 0, ms: 0 };

/** A reader starts at the usual speed, which counts for this many words of their own reading. */
const USUAL_WORDS = 1000;
/** Totals stop growing here, so a pace from months ago gives way to how they read now. */
const MEMORY_WORDS = 8000;
/** Slower than this is a book left open; faster is flicking through. Both ends are generous. */
export const SLOWEST_WPM = 40;
export const FASTEST_WPM = 900;

const wpmOf = (words: number, ms: number) => (words / ms) * 60_000;

/** Add a stretch of reading, or leave the pace alone when it cannot have been reading. */
export function addReading(pace: ReadingPace, words: number, ms: number): ReadingPace {
  if (!(words > 0) || !(ms > 0)) return pace;
  const wpm = wpmOf(words, ms);
  if (wpm < SLOWEST_WPM || wpm > FASTEST_WPM) return pace;
  const total = pace.words + words;
  const keep = Math.min(1, MEMORY_WORDS / total);
  return { words: total * keep, ms: (pace.ms + ms) * keep };
}

/** Words a minute, moving from the usual speed to the reader's own as they read. */
export function paceWpm(pace: ReadingPace): number {
  const usualMs = (USUAL_WORDS / DEFAULT_READING_WPM) * 60_000;
  return wpmOf(USUAL_WORDS + pace.words, usualMs + pace.ms);
}

/** A saved pace, or none when what was saved makes no sense. */
export function parsePace(raw: string | null): ReadingPace {
  try {
    const { words, ms } = JSON.parse(raw ?? '') as Partial<ReadingPace>;
    if (typeof words !== 'number' || typeof ms !== 'number' || !(words > 0) || !(ms > 0)) return NO_PACE;
    const wpm = wpmOf(words, ms);
    if (words > MEMORY_WORDS * 1.01 || wpm < SLOWEST_WPM * 0.99 || wpm > FASTEST_WPM * 1.01) return NO_PACE;
    return { words, ms };
  } catch {
    return NO_PACE;
  }
}
