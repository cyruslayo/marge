/**
 * Civil (calendar) dates: timezone- and DST-independent arithmetic on
 * `YYYY-MM-DD` values.
 *
 * A civil date names a day on a wall calendar, not an instant. Parsing it with
 * `new Date('YYYY-MM-DD')` or `Date.parse` would interpret it in a timezone
 * and can shift the day, so all arithmetic here goes through a days-from-civil
 * conversion (Howard Hinnant's algorithm) on plain integers. The same inputs
 * always produce the same outputs in every timezone, which keeps reading-plan
 * due dates identical on every reader's device.
 */

export interface CivilDate {
  year: number;
  month: number; // 1-12
  day: number; // 1-daysInMonth
}

const CIVIL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

export function daysInMonth(year: number, month: number): number {
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new RangeError(`Invalid month: ${month}`);
  }
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** Parses a strict `YYYY-MM-DD` string, rejecting impossible dates (e.g. 2023-02-29). */
export function parseCivilDate(value: string): CivilDate {
  if (typeof value !== 'string' || !CIVIL_DATE_RE.test(value)) {
    throw new RangeError(`Invalid civil date (expected YYYY-MM-DD): ${String(value)}`);
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new RangeError(`Invalid civil date (not a real calendar day): ${value}`);
  }
  return { year, month, day };
}

export function isValidCivilDateString(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    parseCivilDate(value);
    return true;
  } catch {
    return false;
  }
}

/** Formats a civil date as `YYYY-MM-DD` (year zero-padded to four digits). */
export function formatCivilDate(date: CivilDate): string {
  const { year, month, day } = date;
  if (
    !Number.isInteger(year) || year < 0 || year > 9999 ||
    !Number.isInteger(month) || month < 1 || month > 12 ||
    !Number.isInteger(day) || day < 1 || day > daysInMonth(year, month)
  ) {
    throw new RangeError(`Invalid civil date components: ${JSON.stringify(date)}`);
  }
  const y = String(year).padStart(4, '0');
  const m = String(month).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Days since 1970-01-01 for a civil date (Hinnant's days_from_civil).
 * Pure integer arithmetic: no `Date`, no timezone, no DST.
 */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400; // [0, 399]
  const mp = (month + 9) % 12; // March = 0 ... February = 11
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** Inverse of {@link daysFromCivil} (Hinnant's civil_from_days). */
export function civilFromDays(days: number): CivilDate {
  if (!Number.isInteger(days)) {
    throw new RangeError(`Civil day count must be an integer: ${days}`);
  }
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097; // [0, 146096]
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153); // March = 0 ... February = 11
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { year: month <= 2 ? y + 1 : y, month, day };
}

function daysOf(date: string): number {
  const { year, month, day } = parseCivilDate(date);
  return daysFromCivil(year, month, day);
}

/** Adds `n` calendar days (may be negative) to a `YYYY-MM-DD` date. */
export function addDaysCivil(date: string, n: number): string {
  if (!Number.isInteger(n)) {
    throw new RangeError(`Day offset must be an integer: ${n}`);
  }
  return formatCivilDate(civilFromDays(daysOf(date) + n));
}

/** Whole days from `from` to `to` (positive when `to` is later). */
export function diffDaysCivil(from: string, to: string): number {
  return daysOf(to) - daysOf(from);
}

/** -1 when `a` is earlier, 0 when equal, 1 when later. */
export function compareCivilDates(a: string, b: string): number {
  const diff = daysOf(a) - daysOf(b);
  return diff < 0 ? -1 : diff > 0 ? 1 : 0;
}

/** Weekday of a day count: 0 = Sunday ... 6 = Saturday. 1970-01-01 was a Thursday. */
export function weekdayFromDays(days: number): number {
  return (((days + 4) % 7) + 7) % 7;
}

/** Weekday of a civil date: 0 = Sunday ... 6 = Saturday. */
export function weekdayOfCivil(date: string): number {
  return weekdayFromDays(daysOf(date));
}