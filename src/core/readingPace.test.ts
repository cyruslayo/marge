import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { addReading, NO_PACE, paceWpm, parsePace, type ReadingPace } from './readingPace';

const read = (pace: ReadingPace, wpm: number, words: number, page = 200) => {
  for (let done = 0; done < words; done += page) pace = addReading(pace, page, (page / wpm) * 60_000);
  return pace;
};

describe('reading pace', () => {
  it('starts at the usual speed and moves to the reader’s own', () => {
    expect(paceWpm(NO_PACE)).toBeCloseTo(230);
    for (const own of [110, 420]) {
      const few = paceWpm(read(NO_PACE, own, 400));
      const many = paceWpm(read(NO_PACE, own, 12_000));
      expect(Math.abs(few - 230)).toBeLessThan(Math.abs(own - 230) / 2);
      expect(Math.abs(many - own) / own).toBeLessThan(0.15);
    }
  });

  it('is barely moved by one odd page', () => {
    const settled = read(NO_PACE, 200, 8000);
    const odd = addReading(settled, 200, (200 / 60) * 60_000);
    expect(paceWpm(settled) - paceWpm(odd)).toBeLessThan(15);
  });

  it('ignores flicking through and a book left open', () => {
    expect(addReading(NO_PACE, 200, 2000)).toBe(NO_PACE);
    expect(addReading(NO_PACE, 200, 15 * 60_000)).toBe(NO_PACE);
    expect(addReading(NO_PACE, 0, 5000)).toBe(NO_PACE);
    expect(addReading(NO_PACE, 200, Number.NaN)).toBe(NO_PACE);
  });

  it('follows a reader whose pace changes', () => {
    const now = paceWpm(read(read(NO_PACE, 150, 60_000), 300, 16_000));
    expect(now).toBeGreaterThan(250);
  });

  it('falls back to none when what was saved makes no sense', () => {
    for (const raw of [null, '', 'null', '{}', '[1]', '{"words":-1,"ms":5}', '{"words":500,"ms":1}', '{"words":1e12,"ms":3e14}']) {
      expect(parsePace(raw)).toEqual(NO_PACE);
    }
  });

  it('stays within what is possible and survives being saved', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.integer({ min: -50, max: 900 }), fc.integer({ min: -5, max: 2_000_000 })), { maxLength: 80 }),
        (steps) => {
          const pace = steps.reduce((p, [words, ms]) => addReading(p, words, ms), NO_PACE);
          expect(paceWpm(pace)).toBeGreaterThanOrEqual(40);
          expect(paceWpm(pace)).toBeLessThanOrEqual(900);
          expect(parsePace(JSON.stringify(pace))).toEqual(pace);
        }
      )
    );
  });
});
