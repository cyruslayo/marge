import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  addDaysCivil,
  compareCivilDates,
  diffDaysCivil,
  formatCivilDate,
  parseCivilDate,
  weekdayOfCivil,
} from './civilDate';
import { PBT_OPTIONS } from '../../test/pbt';
import {
  ReadingPlanError,
  cumulativeFractions,
  fractionAtBlock,
  generateReadingPlan,
  milestoneStatusForProgress,
  validatePlan,
  validatePlanInput,
  type ReadingPlanInput,
  type ReadingUnit,
} from './readingPlan';

const titleArb = fc
  .stringMatching(/^[A-Za-z][A-Za-z ]{0,11}$/)
  .filter((t) => t.trim().length > 0);
const unitsArb = fc.array(
  fc.record({ title: titleArb, weight: fc.integer({ min: 1, max: 500 }) }),
  { minLength: 1, maxLength: 8 },
);
const dateOffsetArb = fc.integer({ min: 0, max: 1500 });
const dateAtOffset = (offset: number): string => addDaysCivil('2023-01-01', offset);

function readingDayExists(
  start: string,
  target: string,
  allowedWeekdays: readonly number[],
  blackoutDates: readonly string[],
): boolean {
  const allowed = new Set(allowedWeekdays);
  const blackout = new Set(blackoutDates);
  let day = start;
  for (;;) {
    if (allowed.has(weekdayOfCivil(day)) && !blackout.has(day)) return true;
    if (day === target) return false;
    day = addDaysCivil(day, 1);
  }
}

const planInputArb = fc
  .record({
    units: unitsArb,
    startOffset: dateOffsetArb,
    span: fc.integer({ min: 0, max: 90 }),
    weekdays: fc.subarray([0, 1, 2, 3, 4, 5, 6], { minLength: 1 }),
    blackoutOffsets: fc.array(fc.integer({ min: 0, max: 90 }), { maxLength: 5 }),
    cadenceDays: fc.integer({ min: 1, max: 14 }),
    seed: fc.option(
      fc.oneof(
        fc.integer({ min: -100000, max: 100000 }),
        fc.stringMatching(/^[a-z0-9-]{1,12}$/),
      ),
      { nil: null },
    ),
  })
  .map((raw): ReadingPlanInput => {
    const startDate = dateAtOffset(raw.startOffset);
    return {
      units: raw.units,
      startDate,
      targetDate: addDaysCivil(startDate, raw.span),
      allowedWeekdays: raw.weekdays,
      blackoutDates: raw.blackoutOffsets.map((o) => addDaysCivil(startDate, o)),
      cadenceDays: raw.cadenceDays,
      seed: raw.seed,
    };
  })
  .filter((input) =>
    readingDayExists(
      input.startDate,
      input.targetDate as string,
      input.allowedWeekdays ?? [],
      input.blackoutDates ?? [],
    ),
  );

describe('civil dates', () => {
  it('handles leap day correctly', () => {
    expect(parseCivilDate('2024-02-29')).toEqual({ year: 2024, month: 2, day: 29 });
    expect(() => parseCivilDate('2023-02-29')).toThrow(RangeError);
    expect(addDaysCivil('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDaysCivil('2023-02-28', 1)).toBe('2023-03-01');
    expect(weekdayOfCivil('2024-02-29')).toBe(4); // Thursday
  });

  it('crosses DST transition weekends as plain calendar days', () => {
    // US spring-forward 2026-03-08 and fall-back 2026-11-01: civil arithmetic
    // must not gain or lose a day regardless of the host timezone.
    expect(addDaysCivil('2026-03-07', 2)).toBe('2026-03-09');
    expect(diffDaysCivil('2026-03-07', '2026-03-09')).toBe(2);
    expect(weekdayOfCivil('2026-03-08')).toBe(0); // Sunday
    expect(addDaysCivil('2026-10-31', 2)).toBe('2026-11-02');
    expect(weekdayOfCivil('2026-11-01')).toBe(0); // Sunday
  });

  it('round-trips civil date arithmetic in a property test', () => {
    fc.assert(
      fc.property(dateOffsetArb, fc.integer({ min: -2000, max: 2000 }), (offset, delta) => {
        const date = dateAtOffset(offset);
        const shifted = addDaysCivil(date, delta);
        expect(diffDaysCivil(date, shifted)).toBe(delta);
        expect(formatCivilDate(parseCivilDate(shifted))).toBe(shifted);
        const expectedWeekday = (((weekdayOfCivil(date) + delta) % 7) + 7) % 7;
        expect(weekdayOfCivil(shifted)).toBe(expectedWeekday);
      }),
      PBT_OPTIONS,
    );
  });
});

describe('generateReadingPlan examples', () => {
  const chapterUnits: ReadingUnit[] = [
    { title: 'Chapter 1', weight: 100 },
    { title: 'Chapter 2', weight: 100 },
    { title: 'Chapter 3', weight: 100 },
    { title: 'Chapter 4', weight: 100 },
  ];

  it('builds a weekly plan over four weeks', () => {
    const plan = generateReadingPlan({
      units: chapterUnits,
      startDate: '2026-01-05', // Monday
      targetDate: '2026-02-01',
    });
    expect(plan.milestones.map((m) => m.targetFraction)).toEqual([0.25, 0.5, 0.75, 1]);
    expect(plan.milestones.map((m) => m.dueDate)).toEqual([
      '2026-01-11',
      '2026-01-18',
      '2026-01-25',
      '2026-02-01',
    ]);
    expect(plan.milestones.map((m) => m.label)).toEqual([
      'Through Chapter 1',
      'Through Chapter 2',
      'Through Chapter 3',
      'Finish Chapter 4',
    ]);
    expect(validatePlan(plan)).toEqual({ ok: true, errors: [] });
  });

  it('respects allowed weekdays and blackout dates', () => {
    const plan = generateReadingPlan({
      units: chapterUnits,
      startDate: '2026-01-05',
      targetDate: '2026-01-16',
      allowedWeekdays: [1, 2, 3, 4, 5],
      blackoutDates: ['2026-01-09'],
    });
    expect(plan.milestones.length).toBeGreaterThan(0);
    for (const m of plan.milestones) {
      expect(m.dueDate).not.toBeNull();
      const weekday = weekdayOfCivil(m.dueDate as string);
      expect([1, 2, 3, 4, 5]).toContain(weekday);
      expect(m.dueDate).not.toBe('2026-01-09');
    }
    expect(plan.milestones[plan.milestones.length - 1].dueDate).toBe('2026-01-16');
    expect(plan.milestones[plan.milestones.length - 1].targetFraction).toBe(1);
  });

  it('emits undated unit-boundary milestones with no deadline', () => {
    const plan = generateReadingPlan({
      units: [
        { title: 'Part 1', weight: 1 },
        { title: 'Part 2', weight: 3 },
      ],
      startDate: '2026-01-05',
      targetDate: null,
    });
    expect(plan.milestones.map((m) => [m.targetFraction, m.dueDate, m.label])).toEqual([
      [0.25, null, 'Finish Part 1'],
      [1, null, 'Finish Part 2'],
    ]);
  });

  it('is deterministic for seeded allocation', () => {
    const input: ReadingPlanInput = {
      units: chapterUnits,
      startDate: '2026-01-05',
      targetDate: '2026-03-01',
      seed: 'circle-7',
    };
    expect(generateReadingPlan(input)).toEqual(generateReadingPlan(input));
    expect(generateReadingPlan({ ...input, seed: 7 })).toEqual(
      generateReadingPlan({ ...input, seed: 7 }),
    );
  });

  it('rejects invalid inputs', () => {
    const base: ReadingPlanInput = {
      units: chapterUnits,
      startDate: '2026-01-05',
      targetDate: '2026-02-01',
    };
    expect(() => generateReadingPlan({ ...base, units: [] })).toThrow(ReadingPlanError);
    expect(() =>
      generateReadingPlan({ ...base, units: [{ title: 'X', weight: 0 }] }),
    ).toThrow(ReadingPlanError);
    expect(() =>
      generateReadingPlan({ ...base, units: [{ title: 'X', weight: Number.NaN }] }),
    ).toThrow(ReadingPlanError);
    expect(() => generateReadingPlan({ ...base, targetDate: '2026-01-04' })).toThrow(
      ReadingPlanError,
    );
    expect(() => generateReadingPlan({ ...base, allowedWeekdays: [] })).toThrow(ReadingPlanError);
    expect(() => generateReadingPlan({ ...base, allowedWeekdays: [7] })).toThrow(ReadingPlanError);
    expect(() => generateReadingPlan({ ...base, blackoutDates: ['2026-02-30'] })).toThrow(
      ReadingPlanError,
    );
    // 2026-01-04 is a Sunday; allowing Mondays only leaves no reading day.
    expect(() =>
      generateReadingPlan({
        units: chapterUnits,
        startDate: '2026-01-04',
        targetDate: '2026-01-04',
        allowedWeekdays: [1],
      }),
    ).toThrow(ReadingPlanError);
    expect(validatePlanInput({ ...base, targetDate: '2026-01-04' }).ok).toBe(false);
    expect(validatePlanInput(base).ok).toBe(true);
  });

  it('flags tampered plans in validatePlan', () => {
    const plan = generateReadingPlan({
      units: chapterUnits,
      startDate: '2026-01-05',
      targetDate: '2026-02-01',
    });
    const short = {
      ...plan,
      milestones: plan.milestones.map((m, i) =>
        i === plan.milestones.length - 1 ? { ...m, targetFraction: 0.9 } : m,
      ),
    };
    const result = validatePlan(short);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('100%');
    const early = {
      ...plan,
      milestones: plan.milestones.map((m, i) =>
        i === 0 ? { ...m, dueDate: '2026-01-01' } : m,
      ),
    };
    expect(validatePlan(early).ok).toBe(false);
  });
});

describe('fractionAtBlock and milestoneStatusForProgress', () => {
  const units: ReadingUnit[] = [
    { title: 'A', weight: 100 },
    { title: 'B', weight: 300 },
  ];

  it('handles extreme finite weights without overflow', () => {
    const huge = (weight: number, title: string): ReadingUnit => ({ title, weight });
    expect(cumulativeFractions([huge(1e308, 'A'), huge(1e308, 'B')])).toEqual([0.5, 1]);
    const thirds = cumulativeFractions([huge(1e308, 'A'), huge(1e308, 'B'), huge(1e308, 'C')]);
    expect(thirds[0]).toBeCloseTo(1 / 3, 15);
    expect(thirds[2]).toBe(1);
    expect(thirds.every((f) => Number.isFinite(f))).toBe(true);
    const mixed = cumulativeFractions([huge(1e308, 'A'), huge(1e306, 'B')]);
    expect(mixed[0]).toBeCloseTo(1e308 / 1.01e308, 12);
    expect(mixed[1]).toBe(1);
    const pair = [huge(1e308, 'A'), huge(1e308, 'B')];
    expect(fractionAtBlock(pair, 5e307)).toBeCloseTo(0.25, 15);
    expect(fractionAtBlock(pair, 1e308)).toBe(0.5);
    const plan = generateReadingPlan({
      units: pair,
      startDate: '2026-01-05',
      targetDate: null,
    });
    expect(plan.milestones.map((m) => m.targetFraction)).toEqual([0.5, 1]);
    expect(validatePlan(plan).ok).toBe(true);
    const extremeRatio = cumulativeFractions([huge(1e308, 'A'), huge(1e-308, 'B')]);
    expect(extremeRatio.every((f) => Number.isFinite(f))).toBe(true);
    expect(extremeRatio[1]).toBe(1);
    expect(extremeRatio[1]).toBeGreaterThanOrEqual(extremeRatio[0]);
  });
  it('computes block fractions with clamping', () => {
    expect(fractionAtBlock(units, 0)).toBe(0);
    expect(fractionAtBlock(units, -5)).toBe(0);
    expect(fractionAtBlock(units, 100)).toBe(0.25);
    expect(fractionAtBlock(units, 400)).toBe(1);
    expect(fractionAtBlock(units, 9999)).toBe(1);
    expect(() => fractionAtBlock(units, Number.NaN)).toThrow(RangeError);
    expect(cumulativeFractions(units)).toEqual([0.25, 1]);
  });

  it('reports on-pace, overdue, completed, and no-deadline states', () => {
    const plan = generateReadingPlan({
      units: [
        { title: 'Chapter 1', weight: 100 },
        { title: 'Chapter 2', weight: 100 },
        { title: 'Chapter 3', weight: 100 },
        { title: 'Chapter 4', weight: 100 },
      ],
      startDate: '2026-01-05',
      targetDate: '2026-02-01',
    });
    const onPace = milestoneStatusForProgress(0.3, plan.milestones, '2026-01-12');
    expect(onPace.state).toBe('on_pace');
    expect(onPace.completedMilestones).toBe(1);
    expect(onPace.nextMilestone?.label).toBe('Through Chapter 2');
    expect(onPace.daysUntilDue).toBe(6);
    expect(onPace.dueLabel).toBe('70% to go · Due in 6 days');

    const overdue = milestoneStatusForProgress(0.1, plan.milestones, '2026-01-12');
    expect(overdue.state).toBe('overdue');
    expect(overdue.dueLabel).toBe('Overdue by 1 day · 90% to go');

    const done = milestoneStatusForProgress(1, plan.milestones, '2026-03-01');
    expect(done.state).toBe('completed');
    expect(done.dueLabel).toBe('Completed ✓');

    const undated = generateReadingPlan({ units, startDate: '2026-01-05', targetDate: null });
    const noDeadline = milestoneStatusForProgress(0.1, undated.milestones, '2026-01-12');
    expect(noDeadline.state).toBe('no_deadline');
    expect(noDeadline.dueLabel).toBe('90% to go · No deadline');
  });
});

describe('reading plan properties', () => {
  it('keeps milestones sorted, bounded, covering 100%, and on reading days', () => {
    fc.assert(
      fc.property(planInputArb, (input) => {
        const plan = generateReadingPlan(input);
        const again = generateReadingPlan(input);
        expect(again).toEqual(plan);
        expect(validatePlan(plan)).toEqual({ ok: true, errors: [] });

        const allowed = new Set(input.allowedWeekdays ?? [0, 1, 2, 3, 4, 5, 6]);
        const blackout = new Set(input.blackoutDates ?? []);
        let prevFraction = 0;
        let prevDue = input.startDate;
        for (const m of plan.milestones) {
          expect(m.targetFraction).toBeGreaterThan(0);
          expect(m.targetFraction).toBeLessThanOrEqual(1);
          expect(m.targetFraction).toBeGreaterThanOrEqual(prevFraction);
          prevFraction = m.targetFraction;
          expect(m.dueDate).not.toBeNull();
          expect(compareCivilDates(m.dueDate as string, input.startDate)).toBeGreaterThanOrEqual(0);
          expect(compareCivilDates(m.dueDate as string, input.targetDate as string)).toBeLessThanOrEqual(0);
          expect(compareCivilDates(m.dueDate as string, prevDue)).toBeGreaterThanOrEqual(0);
          prevDue = m.dueDate as string;
          expect(allowed.has(weekdayOfCivil(m.dueDate as string))).toBe(true);
          expect(blackout.has(m.dueDate as string)).toBe(false);
        }
        expect(plan.milestones[plan.milestones.length - 1].targetFraction).toBe(1);
      }),
      PBT_OPTIONS,
    );
  });

  it('is invariant under weight scaling and proportional unit splitting', () => {
    fc.assert(
      fc.property(
        unitsArb,
        dateOffsetArb,
        fc.integer({ min: 0, max: 60 }),
        fc.integer({ min: 2, max: 7 }),
        (units, startOffset, span, scale) => {
          const startDate = dateAtOffset(startOffset);
          const targetDate = addDaysCivil(startDate, span);
          const scaled = units.map((u) => ({ ...u, weight: u.weight * scale }));
          const split: ReadingUnit[] = [];
          for (const u of units) {
            const first = Math.max(1, Math.floor(u.weight / 2));
            if (u.weight >= 2 && first < u.weight) {
              split.push({ title: `${u.title} A`, weight: first });
              split.push({ title: `${u.title} B`, weight: u.weight - first });
            } else {
              split.push(u);
            }
          }
          const baseInput: ReadingPlanInput = { units, startDate, targetDate };
          if (
            !readingDayExists(startDate, targetDate, [0, 1, 2, 3, 4, 5, 6], [])
          ) {
            return;
          }
          const base = generateReadingPlan(baseInput);
          const scaledPlan = generateReadingPlan({ ...baseInput, units: scaled });
          expect(scaledPlan.milestones.map((m) => m.targetFraction)).toEqual(
            base.milestones.map((m) => m.targetFraction),
          );
          expect(scaledPlan.milestones.map((m) => m.dueDate)).toEqual(
            base.milestones.map((m) => m.dueDate),
          );
          const splitPlan = generateReadingPlan({ ...baseInput, units: split });
          expect(splitPlan.milestones.map((m) => m.targetFraction)).toEqual(
            base.milestones.map((m) => m.targetFraction),
          );
          expect(splitPlan.milestones.map((m) => m.dueDate)).toEqual(
            base.milestones.map((m) => m.dueDate),
          );

          // Cumulative fractions at original boundaries survive splitting.
          const originalCumulative = cumulativeFractions(units);
          let boundaryBlocks = 0;
          units.forEach((u, i) => {
            boundaryBlocks += u.weight;
            expect(fractionAtBlock(split, boundaryBlocks)).toBeCloseTo(
              originalCumulative[i],
              12,
            );
          });
        },
      ),
      PBT_OPTIONS,
    );
  });

  it('keeps fractions finite and ratio-based at extreme scales (property)', () => {
    fc.assert(
      fc.property(unitsArb, fc.constantFrom(1e-280, 1e280), (units, scale) => {
        const scaled = units.map((u) => ({ ...u, weight: u.weight * scale }));
        const base = cumulativeFractions(units);
        const scaledFractions = cumulativeFractions(scaled);
        scaledFractions.forEach((f, i) => {
          expect(Number.isFinite(f)).toBe(true);
          expect(f).toBeGreaterThanOrEqual(i === 0 ? 0 : scaledFractions[i - 1]);
          expect(f).toBeCloseTo(base[i], 9);
        });
        expect(scaledFractions[scaledFractions.length - 1]).toBe(1);
      }),
      PBT_OPTIONS,
    );
  });
  it('emits undated cumulative milestones without a deadline (property)', () => {
    fc.assert(
      fc.property(unitsArb, dateOffsetArb, (units, startOffset) => {
        const plan = generateReadingPlan({
          units,
          startDate: dateAtOffset(startOffset),
          targetDate: null,
        });
        expect(plan.milestones.map((m) => m.targetFraction)).toEqual(cumulativeFractions(units));
        expect(plan.milestones.every((m) => m.dueDate === null)).toBe(true);
        expect(validatePlan(plan).ok).toBe(true);
      }),
      PBT_OPTIONS,
    );
  });
});