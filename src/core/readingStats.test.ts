import { describe, expect, it } from 'vitest';
import {
  computeStreakDays,
  countWords,
  DEFAULT_READING_WPM,
  estimateReadingMinutes,
  formatTimeLeft,
  toLocalDayKey,
} from './readingStats';

describe('estimateReadingMinutes', () => {
  it('rounds up partial minutes at the default 230 wpm', () => {
    expect(DEFAULT_READING_WPM).toBe(230);
    expect(estimateReadingMinutes(0)).toBe(0);
    expect(estimateReadingMinutes(-50)).toBe(0);
    expect(estimateReadingMinutes(1)).toBe(1);
    expect(estimateReadingMinutes(230)).toBe(1);
    expect(estimateReadingMinutes(231)).toBe(2);
    expect(estimateReadingMinutes(460)).toBe(2);
    expect(estimateReadingMinutes(Number.NaN)).toBe(0);
  });

  it('honours a custom reading speed and falls back on an invalid one', () => {
    expect(estimateReadingMinutes(600, 300)).toBe(2);
    expect(estimateReadingMinutes(230, 0)).toBe(1);
    expect(estimateReadingMinutes(460, 0)).toBe(2);
  });
});

describe('formatTimeLeft', () => {
  it('uses minutes below an hour and hours above it', () => {
    expect(formatTimeLeft(0)).toBe('< 1 min');
    expect(formatTimeLeft(0.4)).toBe('< 1 min');
    expect(formatTimeLeft(1)).toBe('1 min');
    expect(formatTimeLeft(12)).toBe('12 min');
    expect(formatTimeLeft(59)).toBe('59 min');
    expect(formatTimeLeft(60)).toBe('1h');
    expect(formatTimeLeft(135)).toBe('2h 15m');
    expect(formatTimeLeft(Number.NaN)).toBe('< 1 min');
  });
});

describe('countWords', () => {
  it('ignores surrounding and repeated whitespace', () => {
    expect(countWords('  one   two\nthree ')).toBe(3);
    expect(countWords('')).toBe(0);
  });
});

describe('toLocalDayKey', () => {
  it('formats the local calendar date as YYYY-MM-DD', () => {
    expect(toLocalDayKey(new Date(2026, 0, 5, 23, 30))).toBe('2026-01-05');
    expect(toLocalDayKey(new Date(2026, 11, 31, 0, 5))).toBe('2026-12-31');
  });
});

describe('computeStreakDays', () => {
  it('counts a run ending today', () => {
    expect(
      computeStreakDays(['2026-01-01', '2026-01-02', '2026-01-03'], '2026-01-03')
    ).toEqual({ current: 3, longest: 3 });
  });

  it('keeps yesterday’s streak alive until today ends', () => {
    expect(
      computeStreakDays(['2026-01-01', '2026-01-02'], '2026-01-03')
    ).toEqual({ current: 2, longest: 2 });
  });

  it('breaks the current streak after a missed day but keeps the longest', () => {
    expect(
      computeStreakDays(
        ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-06'],
        '2026-01-08'
      )
    ).toEqual({ current: 0, longest: 3 });
  });

  it('reports the longest historical run and dedupes input', () => {
    expect(
      computeStreakDays(
        [
          '2026-02-01',
          '2026-02-02',
          '2026-02-03',
          '2026-02-04',
          '2026-02-02',
          '2026-02-10',
        ],
        '2026-02-11'
      )
    ).toEqual({ current: 1, longest: 4 });
  });

  it('handles empty and malformed input', () => {
    expect(computeStreakDays([], '2026-01-01')).toEqual({ current: 0, longest: 0 });
    expect(computeStreakDays(['not-a-day'], '2026-01-01')).toEqual({ current: 0, longest: 0 });
  });

  it('counts a single day as a one-day streak', () => {
    expect(computeStreakDays(['2026-03-04'], '2026-03-04')).toEqual({ current: 1, longest: 1 });
  });
});
