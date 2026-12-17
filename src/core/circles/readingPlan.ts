/**
 * Edition-independent reading plans ("Circle Rhythm").
 *
 * A plan turns an ordered list of book units (chapters/sections, each with a
 * positive weight in words or blocks) and a start/finish window into dated
 * milestones. Milestone fractions depend only on the *relative* unit weights:
 * scaling every weight by a constant, or re-cutting the book into different
 * units, never changes the fraction of the book a milestone asks for — so two
 * readers with different editions of the same book share one plan.
 *
 * Allocation semantics (documented, deterministic):
 * - With a target finish date, total reading weight is spread evenly over the
 *   allowed reading days (allowed weekdays, excluding blackout dates). A
 *   milestone falls due every `cadenceDays` calendar days (default 7),
 *   snapped back to the most recent reading day, and the final milestone is
 *   due on the last reading day at or before the target. Fractions are the
 *   cumulative share of reading-day weight elapsed by each due date.
 * - With no target date (`null`), there is no calendar to spread over, so
 *   milestones land on unit boundaries and carry no due date.
 * - An optional `seed` perturbs each reading day's weight by at most ±10%
 *   via a seeded PRNG. The same seed always yields the same plan; without a
 *   seed the spread is exactly even. Fractions stay edition-independent
 *   either way because they are derived from day weights, not unit weights.
 *
 * Labels come from unit boundaries: the unit whose cumulative fraction first
 * reaches the milestone fraction. All dates are civil dates (see
 * `civilDate.ts`); nothing here reads the clock or the local timezone.
 */

import {
  civilFromDays,
  compareCivilDates,
  daysFromCivil,
  formatCivilDate,
  parseCivilDate,
  weekdayFromDays,
  type CivilDate,
} from './civilDate';

export interface ReadingUnit {
  /** Optional stable id for the unit within one edition. */
  id?: string;
  title: string;
  /** Positive, finite weight (words, blocks, ...). Only ratios matter. */
  weight: number;
}

export interface ReadingPlanInput {
  units: readonly ReadingUnit[];
  /** First planned reading day, `YYYY-MM-DD`. */
  startDate: string;
  /** Finish-by date, `YYYY-MM-DD`, or `null` for no deadline. */
  targetDate?: string | null;
  /** Allowed reading weekdays, 0 = Sunday ... 6 = Saturday. Default: all days. */
  allowedWeekdays?: readonly number[];
  /** Civil dates on which no reading is planned. */
  blackoutDates?: readonly string[];
  /** Optional seed for the ±10% day-weight jitter described above. */
  seed?: number | string | null;
  /** Days between milestone due dates (before snapping). Default: 7. */
  cadenceDays?: number;
}

export interface Milestone {
  id: string;
  /** Human label derived from unit boundaries, e.g. `Through Chapter 3`. */
  label: string;
  /** Fraction of the book to have finished: in (0, 1]; the last milestone is 1. */
  targetFraction: number;
  /** Due civil date `YYYY-MM-DD`, or `null` when the plan has no deadline. */
  dueDate: string | null;
  /** Index of the unit this milestone's label refers to. */
  unitIndex: number;
  unitTitle: string;
}

export interface ReadingPlan {
  startDate: string;
  targetDate: string | null;
  milestones: Milestone[];
  /** Sum of unit weights, for display/diagnostics. Ratios are what matter. */
  totalWeight: number;
  units: ReadingUnit[];
  allowedWeekdays: number[];
  blackoutDates: string[];
}

export interface PlanValidation {
  ok: boolean;
  errors: string[];
}

export class ReadingPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReadingPlanError';
  }
}

interface CheckedUnits {
  units: ReadingUnit[];
  /** Raw sum of weights (may overflow to Infinity for extreme inputs; fractions never use it). */
  totalWeight: number;
  cumulativeFractions: number[];
  maxWeight: number;
  scaledTotalWeight: number;
}

function checkedUnits(units: readonly ReadingUnit[]): CheckedUnits {
  if (!Array.isArray(units) || units.length === 0) {
    throw new ReadingPlanError('Plan needs at least one reading unit.');
  }
  const checked: ReadingUnit[] = [];
  const weights: number[] = [];
  let total = 0;
  let maxWeight = 0;
  for (let i = 0; i < units.length; i++) {
    const unit = units[i];
    if (!unit || typeof unit.title !== 'string' || unit.title.trim() === '') {
      throw new ReadingPlanError(`Reading unit ${i} needs a non-empty title.`);
    }
    if (typeof unit.weight !== 'number' || !Number.isFinite(unit.weight) || unit.weight <= 0) {
      throw new ReadingPlanError(
        `Reading unit "${unit.title}" needs a positive finite weight, got ${unit.weight}.`,
      );
    }
    total += unit.weight;
    weights.push(unit.weight);
    if (unit.weight > maxWeight) maxWeight = unit.weight;
    checked.push({
      ...(unit.id !== undefined ? { id: unit.id } : {}),
      title: unit.title.trim(),
      weight: unit.weight,
    });
  }
  // Normalize by the maximum weight before summing: raw sums of extreme
  // finite weights (e.g. two 1e308 units) overflow to Infinity, which would
  // corrupt every fraction. Scaled weights are each in (0, 1], so their sum
  // is finite and fractions depend only on weight ratios.
  const scaledWeights = weights.map((w) => w / maxWeight);
  const scaledTotalWeight = scaledWeights.reduce((sum, w) => sum + w, 0);
  const cumulativeFractions: number[] = [];
  let runningScaled = 0;
  for (const scaled of scaledWeights) {
    runningScaled += scaled;
    cumulativeFractions.push(runningScaled / scaledTotalWeight);
  }
  // Pin the last fraction to exactly 1 despite floating-point summation.
  cumulativeFractions[cumulativeFractions.length - 1] = 1;
  return { units: checked, totalWeight: total, cumulativeFractions, maxWeight, scaledTotalWeight };
}

/** Cumulative fraction of the book finished at the end of each unit. */
export function cumulativeFractions(units: readonly ReadingUnit[]): number[] {
  return checkedUnits(units).cumulativeFractions;
}

interface CheckedPlanInput {
  units: ReadingUnit[];
  totalWeight: number;
  cumulative: number[];
  startDate: string;
  targetDate: string | null;
  allowedWeekdays: number[];
  blackoutDates: string[];
  seed: number | string | null;
  cadenceDays: number;
}

function checkedInput(input: ReadingPlanInput): CheckedPlanInput {
  if (!input || typeof input !== 'object') {
    throw new ReadingPlanError('Reading plan input is required.');
  }
  const { units, totalWeight, cumulativeFractions: cumulative } = checkedUnits(input.units);

  let startDate: string;
  try {
    startDate = formatCivilDate(parseCivilDate(input.startDate));
  } catch {
    throw new ReadingPlanError(`Invalid startDate (expected YYYY-MM-DD): ${String(input.startDate)}`);
  }

  let targetDate: string | null = null;
  if (input.targetDate !== undefined && input.targetDate !== null) {
    try {
      targetDate = formatCivilDate(parseCivilDate(input.targetDate));
    } catch {
      throw new ReadingPlanError(
        `Invalid targetDate (expected YYYY-MM-DD or null): ${String(input.targetDate)}`,
      );
    }
    if (compareCivilDates(targetDate, startDate) < 0) {
      throw new ReadingPlanError(`targetDate ${targetDate} is before startDate ${startDate}.`);
    }
  }

  const weekdayInput = input.allowedWeekdays ?? [0, 1, 2, 3, 4, 5, 6];
  if (!Array.isArray(weekdayInput)) {
    throw new ReadingPlanError('allowedWeekdays must be an array of integers 0-6.');
  }
  const weekdaySet = new Set<number>();
  for (const w of weekdayInput) {
    if (!Number.isInteger(w) || w < 0 || w > 6) {
      throw new ReadingPlanError(`allowedWeekdays entries must be integers 0-6, got ${w}.`);
    }
    weekdaySet.add(w);
  }
  if (weekdaySet.size === 0) {
    throw new ReadingPlanError('allowedWeekdays must allow at least one weekday.');
  }

  const blackoutInput = input.blackoutDates ?? [];
  if (!Array.isArray(blackoutInput)) {
    throw new ReadingPlanError('blackoutDates must be an array of YYYY-MM-DD dates.');
  }
  const blackoutSet = new Set<string>();
  for (const d of blackoutInput) {
    try {
      blackoutSet.add(formatCivilDate(parseCivilDate(d)));
    } catch {
      throw new ReadingPlanError(`Invalid blackout date (expected YYYY-MM-DD): ${String(d)}`);
    }
  }

  const cadenceDays = input.cadenceDays ?? 7;
  if (!Number.isInteger(cadenceDays) || cadenceDays <= 0) {
    throw new ReadingPlanError(`cadenceDays must be a positive integer, got ${cadenceDays}.`);
  }

  const seed = input.seed ?? null;
  if (seed !== null && typeof seed !== 'number' && typeof seed !== 'string') {
    throw new ReadingPlanError('seed must be a number, a string, or null.');
  }
  if (typeof seed === 'number' && !Number.isFinite(seed)) {
    throw new ReadingPlanError('seed must be finite.');
  }

  return {
    units,
    totalWeight,
    cumulative,
    startDate,
    targetDate,
    allowedWeekdays: [...weekdaySet].sort((a, b) => a - b),
    blackoutDates: [...blackoutSet].sort(),
    seed,
    cadenceDays,
  };
}

/** Validates plan inputs without generating a plan. Never throws. */
export function validatePlanInput(input: ReadingPlanInput): PlanValidation {
  try {
    checkedInput(input);
    return { ok: true, errors: [] };
  } catch (err) {
    return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
  }
}

function hashSeed(seed: number | string): number {
  if (typeof seed === 'number') return Math.floor(Math.abs(seed)) >>> 0;
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function mulberry32(state: number): () => number {
  let s = state >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Index of the first unit whose cumulative fraction reaches `fraction`. */
export function unitIndexAtFraction(units: readonly ReadingUnit[], fraction: number): number {
  const { cumulativeFractions: cumulative } = checkedUnits(units);
  const f = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  for (let i = 0; i < cumulative.length; i++) {
    if (cumulative[i] >= f) return i;
  }
  return cumulative.length - 1;
}

function planOf(checked: CheckedPlanInput, milestones: Milestone[]): ReadingPlan {
  return {
    startDate: checked.startDate,
    targetDate: checked.targetDate,
    milestones,
    totalWeight: checked.totalWeight,
    units: checked.units.map((u) => ({ ...u })),
    allowedWeekdays: [...checked.allowedWeekdays],
    blackoutDates: [...checked.blackoutDates],
  };
}

/**
 * Generates a reading plan. Throws {@link ReadingPlanError} on invalid input
 * (non-positive weights, target before start, no allowed weekdays, invalid
 * dates, or — with a deadline — no reading day at all inside the window).
 */
export function generateReadingPlan(input: ReadingPlanInput): ReadingPlan {
  const checked = checkedInput(input);
  const milestones: Milestone[] = [];

  if (checked.targetDate === null) {
    checked.units.forEach((unit, i) => {
      milestones.push({
        id: `milestone-${i + 1}`,
        label: `Finish ${unit.title}`,
        targetFraction: checked.cumulative[i],
        dueDate: null,
        unitIndex: i,
        unitTitle: unit.title,
      });
    });
    return planOf(checked, milestones);
  }

  const start = parseCivilDate(checked.startDate);
  const startDays = daysFromCivil(start.year, start.month, start.day);
  const target = parseCivilDate(checked.targetDate);
  const targetDays = daysFromCivil(target.year, target.month, target.day);
  const allowed = new Set(checked.allowedWeekdays);
  const blackout = new Set(checked.blackoutDates);

  const readingDayNumbers: number[] = [];
  for (let d = startDays; d <= targetDays; d++) {
    if (!allowed.has(weekdayFromDays(d))) continue;
    if (blackout.has(formatCivilDate(civilFromDays(d)))) continue;
    readingDayNumbers.push(d);
  }
  if (readingDayNumbers.length === 0) {
    throw new ReadingPlanError(
      `No allowed reading day between ${checked.startDate} and ${checked.targetDate} (check allowedWeekdays and blackoutDates).`,
    );
  }

  const random = checked.seed === null ? null : mulberry32(hashSeed(checked.seed));
  const dayWeights = readingDayNumbers.map(() => (random ? 0.9 + 0.2 * random() : 1));
  const totalDayWeight = dayWeights.reduce((sum, w) => sum + w, 0);
  const cumulativeDayFraction: number[] = [];
  let running = 0;
  for (const w of dayWeights) {
    running += w;
    cumulativeDayFraction.push(running / totalDayWeight);
  }

  // Candidate due dates: every cadenceDays-th calendar day from the start,
  // snapped back to the latest reading day at or before it, plus the final
  // reading day. A Map keyed by day number dedupes snaps; the fraction is a
  // function of the day itself, so dedupe never loses the larger fraction.
  const fractionByDay = new Map<number, number>();
  for (let ideal = startDays + checked.cadenceDays - 1; ideal <= targetDays; ideal += checked.cadenceDays) {
    let idx = -1;
    let lo = 0;
    let hi = readingDayNumbers.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (readingDayNumbers[mid] <= ideal) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (idx >= 0) fractionByDay.set(readingDayNumbers[idx], cumulativeDayFraction[idx]);
  }
  const lastDay = readingDayNumbers[readingDayNumbers.length - 1];
  fractionByDay.set(lastDay, 1);

  const sortedDays = [...fractionByDay.keys()].sort((a, b) => a - b);
  sortedDays.forEach((dayNumber, i) => {
    const fraction = fractionByDay.get(dayNumber) as number;
    let unitIndex = checked.cumulative.findIndex((c) => c >= fraction);
    if (unitIndex < 0) unitIndex = checked.units.length - 1;
    const unit = checked.units[unitIndex];
    milestones.push({
      id: `milestone-${i + 1}`,
      label: fraction >= 1 ? `Finish ${unit.title}` : `Through ${unit.title}`,
      targetFraction: fraction,
      dueDate: formatCivilDate(civilFromDays(dayNumber)),
      unitIndex,
      unitTitle: unit.title,
    });
  });
  // The final milestone always covers exactly 100%.
  milestones[milestones.length - 1].targetFraction = 1;

  return planOf(checked, milestones);
}

/**
 * Fraction of the book covered by `blockPosition` blocks, reading unit
 * weights as block counts (the same relative-weight math works for words:
 * pass a word position with word weights). Positions at or below 0 yield 0,
 * positions at or past the total yield 1. Throws on non-finite positions or
 * invalid units.
 */
export function fractionAtBlock(units: readonly ReadingUnit[], blockPosition: number): number {
  if (typeof blockPosition !== 'number' || !Number.isFinite(blockPosition)) {
    throw new RangeError(`blockPosition must be a finite number, got ${blockPosition}.`);
  }
  const { maxWeight, scaledTotalWeight } = checkedUnits(units);
  if (blockPosition <= 0) return 0;
  // Compare in max-normalized space so extreme finite weights cannot
  // overflow the total (see checkedUnits).
  const scaledPosition = blockPosition / maxWeight;
  if (scaledPosition >= scaledTotalWeight) return 1;
  return scaledPosition / scaledTotalWeight;
}

export type MilestoneProgressState = 'completed' | 'on_pace' | 'overdue' | 'no_deadline';

export interface MilestoneProgressStatus {
  state: MilestoneProgressState;
  /** The reader's fraction, clamped to [0, 1] (non-finite reads as 0). */
  fraction: number;
  fractionRemaining: number;
  completedMilestones: number;
  totalMilestones: number;
  /** First milestone not yet reached, or null when the plan is complete. */
  nextMilestone: Milestone | null;
  /** Whole civil days from `today` until the next due date (negative = overdue). */
  daysUntilDue: number | null;
  dueLabel: string;
}

function pluralDays(count: number): string {
  return `${count} ${count === 1 ? 'day' : 'days'}`;
}

function daysBetween(from: string, to: string): number {
  return diffDaysViaCivil(from, to);
}

function diffDaysViaCivil(from: string, to: string): number {
  const a = parseCivilDate(from);
  const b = parseCivilDate(to);
  return daysFromCivil(b.year, b.month, b.day) - daysFromCivil(a.year, a.month, a.day);
}

/**
 * Status of a reader at `fraction` against `milestones` on civil date
 * `today`. A milestone is reached once `fraction >= targetFraction` (exact
 * comparison). An unreached milestone reads `overdue` only after its due date
 * has passed; due-today is still `on_pace`. Undated plans read
 * `no_deadline`. (Milestones are assumed sorted, as generated.)
 */
export function milestoneStatusForProgress(
  fraction: number,
  milestones: readonly Milestone[],
  today: string,
): MilestoneProgressStatus {
  // Validate `today` even for undated plans so callers notice bad dates.
  parseCivilDate(today);
  const clamped = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  const completedMilestones = milestones.filter((m) => clamped >= m.targetFraction).length;
  const nextMilestone = milestones.find((m) => clamped < m.targetFraction) ?? null;
  const fractionRemaining = Math.max(0, 1 - clamped);
  const percentLeft = Math.round(fractionRemaining * 100);
  const base = {
    fraction: clamped,
    fractionRemaining,
    completedMilestones,
    totalMilestones: milestones.length,
    nextMilestone,
  };

  if (!nextMilestone) {
    return { ...base, state: 'completed', daysUntilDue: null, dueLabel: 'Completed ✓' };
  }
  if (nextMilestone.dueDate === null) {
    return {
      ...base,
      state: 'no_deadline',
      daysUntilDue: null,
      dueLabel: `${percentLeft}% to go · No deadline`,
    };
  }
  const daysUntilDue = daysBetween(today, nextMilestone.dueDate);
  if (daysUntilDue < 0) {
    return {
      ...base,
      state: 'overdue',
      daysUntilDue,
      dueLabel: `Overdue by ${pluralDays(-daysUntilDue)} · ${percentLeft}% to go`,
    };
  }
  return {
    ...base,
    state: 'on_pace',
    daysUntilDue,
    dueLabel:
      daysUntilDue === 0
        ? 'Due today'
        : `${percentLeft}% to go · Due in ${pluralDays(daysUntilDue)}`,
  };
}

/**
 * Validates a generated (or hand-built) plan. Never throws; collects every
 * problem found. Checks fraction bounds/order/coverage, due-date bounds and
 * ordering, weekday/blackout compliance, and unit weights.
 */
export function validatePlan(plan: ReadingPlan): PlanValidation {
  const errors: string[] = [];
  if (!plan || typeof plan !== 'object') {
    return { ok: false, errors: ['Plan is required.'] };
  }

  let startDays: number | null = null;
  try {
    const s = parseCivilDate(plan.startDate);
    startDays = daysFromCivil(s.year, s.month, s.day);
  } catch {
    errors.push(`Invalid startDate: ${String(plan.startDate)}`);
  }

  let targetDays: number | null = null;
  if (plan.targetDate !== null && plan.targetDate !== undefined) {
    try {
      const t = parseCivilDate(plan.targetDate);
      targetDays = daysFromCivil(t.year, t.month, t.day);
    } catch {
      errors.push(`Invalid targetDate: ${String(plan.targetDate)}`);
    }
  }
  if (startDays !== null && targetDays !== null && targetDays < startDays) {
    errors.push('targetDate is before startDate.');
  }

  const allowed = new Set<number>();
  if (Array.isArray(plan.allowedWeekdays)) {
    for (const w of plan.allowedWeekdays) {
      if (!Number.isInteger(w) || w < 0 || w > 6) errors.push(`Invalid allowedWeekdays entry: ${w}.`);
      else allowed.add(w);
    }
  }
  const blackout = new Set<string>(Array.isArray(plan.blackoutDates) ? plan.blackoutDates : []);

  if (Array.isArray(plan.units)) {
    plan.units.forEach((unit, i) => {
      if (!unit || typeof unit.title !== 'string' || unit.title.trim() === '') {
        errors.push(`Unit ${i} needs a non-empty title.`);
      } else if (typeof unit.weight !== 'number' || !Number.isFinite(unit.weight) || unit.weight <= 0) {
        errors.push(`Unit "${unit.title}" needs a positive finite weight.`);
      }
    });
  }

  const milestones = Array.isArray(plan.milestones) ? plan.milestones : [];
  if (milestones.length === 0) {
    errors.push('Plan needs at least one milestone.');
  }

  let prevFraction = 0;
  let prevDueDays: number | null = null;
  milestones.forEach((m, i) => {
    if (!m || typeof m !== 'object') {
      errors.push(`Milestone ${i} is missing.`);
      return;
    }
    if (typeof m.label !== 'string' || m.label.trim() === '') {
      errors.push(`Milestone ${i} needs a label.`);
    }
    if (typeof m.targetFraction !== 'number' || !Number.isFinite(m.targetFraction) || m.targetFraction <= 0 || m.targetFraction > 1) {
      errors.push(`Milestone ${i} targetFraction must be in (0, 1], got ${m.targetFraction}.`);
    } else {
      if (m.targetFraction < prevFraction) {
        errors.push(`Milestone ${i} targetFraction ${m.targetFraction} is below the previous ${prevFraction}.`);
      }
      prevFraction = m.targetFraction;
    }
    if (m.dueDate === null || m.dueDate === undefined) {
      if (plan.targetDate !== null && plan.targetDate !== undefined) {
        errors.push(`Milestone ${i} has no dueDate but the plan has a targetDate.`);
      }
      return;
    }
    if (plan.targetDate === null || plan.targetDate === undefined) {
      errors.push(`Milestone ${i} has a dueDate but the plan has a targetDate.`);
    }
    let due: CivilDate;
    try {
      due = parseCivilDate(m.dueDate);
    } catch {
      errors.push(`Milestone ${i} has an invalid dueDate: ${String(m.dueDate)}.`);
      return;
    }
    const dueDays = daysFromCivil(due.year, due.month, due.day);
    if (prevDueDays !== null && dueDays < prevDueDays) {
      errors.push(`Milestone ${i} dueDate ${m.dueDate} is before the previous dueDate.`);
    }
    prevDueDays = dueDays;
    if (startDays !== null && dueDays < startDays) {
      errors.push(`Milestone ${i} dueDate ${m.dueDate} is before startDate.`);
    }
    if (targetDays !== null && dueDays > targetDays) {
      errors.push(`Milestone ${i} dueDate ${m.dueDate} is after targetDate.`);
    }
    if (allowed.size > 0 && !allowed.has(weekdayFromDays(dueDays))) {
      errors.push(`Milestone ${i} dueDate ${m.dueDate} falls on a disallowed weekday.`);
    }
    if (blackout.has(m.dueDate)) {
      errors.push(`Milestone ${i} dueDate ${m.dueDate} is a blackout date.`);
    }
  });

  if (milestones.length > 0) {
    const last = milestones[milestones.length - 1];
    if (typeof last?.targetFraction === 'number' && Math.abs(last.targetFraction - 1) > 1e-9) {
      errors.push(`Last milestone must cover 100% (targetFraction 1), got ${last.targetFraction}.`);
    }
  }

  return { ok: errors.length === 0, errors };
}