/** Average adult silent-reading speed, in words per minute. */
export const DEFAULT_READING_WPM = 230;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Words in a passage, used for reading-time estimates. */
export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Minutes needed to read `wordCount` words at `wpm`. Always at least one minute for
 * a non-empty passage, so the shelf never claims a page takes no time at all.
 */
export function estimateReadingMinutes(
  wordCount: number,
  wpm: number = DEFAULT_READING_WPM
): number {
  if (!Number.isFinite(wordCount) || wordCount <= 0) return 0;
  const safeWpm = Number.isFinite(wpm) && wpm > 0 ? wpm : DEFAULT_READING_WPM;
  return Math.max(1, Math.ceil(wordCount / safeWpm));
}

/** A quiet, human reading-time label: `< 1 min`, `12 min`, `2h 15m`. */
export function formatTimeLeft(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes < 1) return '< 1 min';
  const rounded = Math.round(minutes);
  if (rounded < 1) return '< 1 min';
  if (rounded < 60) return `${rounded} min`;
  const hours = Math.floor(rounded / 60);
  const rest = rounded % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** The local calendar day as `YYYY-MM-DD`. Local, not UTC, so a streak follows the reader. */
export function toLocalDayKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Day number since the epoch for a valid `YYYY-MM-DD` key, or null for anything else. */
function parseDayKey(key: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utc = Date.UTC(year, month - 1, day);
  const date = new Date(utc);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return Math.floor(utc / DAY_MS);
}

/**
 * Current and longest run of consecutive reading days. The current streak survives until
 * the end of the day after the last read: a reader who read yesterday still has a streak
 * this morning, and loses it only once two days pass.
 */
export function computeStreakDays(
  dayKeys: string[],
  todayKey?: string
): { current: number; longest: number } {
  const days = Array.from(
    new Set(dayKeys.map(parseDayKey).filter((day): day is number => day !== null))
  ).sort((a, b) => a - b);
  if (days.length === 0) return { current: 0, longest: 0 };

  let longest = 1;
  let run = 1;
  for (let i = 1; i < days.length; i++) {
    if (days[i] === days[i - 1] + 1) {
      run += 1;
    } else {
      run = 1;
    }
    if (run > longest) longest = run;
  }

  const today = parseDayKey(todayKey ?? toLocalDayKey()) ?? days[days.length - 1];
  const present = new Set(days);
  let anchor: number | null = null;
  if (present.has(today)) anchor = today;
  else if (present.has(today - 1)) anchor = today - 1;

  let current = 0;
  if (anchor !== null) {
    current = 1;
    for (let day = anchor - 1; present.has(day); day -= 1) current += 1;
  }

  return { current, longest: Math.max(longest, current) };
}
