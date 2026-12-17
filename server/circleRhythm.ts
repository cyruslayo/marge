import {
  buildIcsCalendar,
  formatCivilDate,
  liveSessionToCalendarEvent,
  milestoneToCalendarEvent,
  parseCivilDate,
  validatePlan,
  type CalendarEventInput,
  type Milestone,
  type ReadingPlan,
  type ReadingUnit,
} from '../src/core/circles';
import type { ScheduledSessionRecord } from './db';

/**
 * Circle Rhythm server helpers: structural validation for host-authored
 * reading plans and scheduled sessions, plus calendar-feed assembly.
 *
 * The server never generates reading plans; it only validates and stores
 * the plan JSON a host produced client-side. Validation reuses the core
 * invariants (validatePlan) after normalizing the wire shape to the
 * ReadingPlan type, and adds store-level bounds (counts, string lengths,
 * unique milestone ids) that keep a hostile or buggy client from writing
 * unbounded rows.
 */

export const READING_PLAN_MAX_UNITS = 1000;
export const READING_PLAN_MAX_MILESTONES = 500;
export const READING_PLAN_MAX_LABEL_CHARS = 200;
export const READING_PLAN_MAX_TITLE_CHARS = 200;
export const SESSION_MAX_TITLE_CHARS = 120;
export const SESSION_MAX_SCOPE_LABEL_CHARS = 120;
export const SESSION_MAX_DURATION_MINUTES = 1440;
/** 2000-01-01T00:00:00Z — session starts before this are rejected as nonsense. */
export const SESSION_MIN_STARTS_AT_MS = Date.UTC(2000, 0, 1);
/** 2100-01-01T00:00:00Z — session ends after this are rejected as nonsense. */
export const SESSION_MAX_END_AT_MS = Date.UTC(2100, 0, 1);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > maxChars) return null;
  return trimmed;
}

function canonicalCivilDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    return formatCivilDate(parseCivilDate(value.trim()));
  } catch {
    return null;
  }
}

export type ReadingPlanValidation =
  | { ok: true; plan: ReadingPlan }
  | { ok: false; errors: string[] };

/**
 * Normalizes untrusted JSON into a ReadingPlan and validates it with the
 * core invariants. Defaults mirror generateReadingPlan: all weekdays
 * allowed, no blackouts, milestone ids milestone-N, unitIndex inferred
 * from the first unit whose cumulative fraction reaches targetFraction.
 */
export function normalizeReadingPlan(input: unknown): ReadingPlanValidation {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Reading plan must be a JSON object.'] };
  }
  const errors: string[] = [];

  const startDate = canonicalCivilDate(input.startDate);
  if (startDate === null) errors.push('startDate must be a YYYY-MM-DD date.');

  let targetDate: string | null = null;
  if (input.targetDate !== undefined && input.targetDate !== null) {
    targetDate = canonicalCivilDate(input.targetDate);
    if (targetDate === null) errors.push('targetDate must be a YYYY-MM-DD date or null.');
  }

  let allowedWeekdays: number[] = [0, 1, 2, 3, 4, 5, 6];
  if (input.allowedWeekdays !== undefined) {
    if (!Array.isArray(input.allowedWeekdays)) {
      errors.push('allowedWeekdays must be an array of integers 0-6.');
    } else {
      const seen = new Set<number>();
      for (const day of input.allowedWeekdays) {
        if (typeof day !== 'number' || !Number.isInteger(day) || day < 0 || day > 6) {
          errors.push('allowedWeekdays entries must be integers 0-6.');
        } else {
          seen.add(day);
        }
      }
      if (seen.size > 0) allowedWeekdays = [...seen].sort((a, b) => a - b);
    }
  }

  let blackoutDates: string[] = [];
  if (input.blackoutDates !== undefined && input.blackoutDates !== null) {
    if (!Array.isArray(input.blackoutDates)) {
      errors.push('blackoutDates must be an array of YYYY-MM-DD dates.');
    } else if (input.blackoutDates.length > 3660) {
      errors.push('blackoutDates is too long.');
    } else {
      const seen = new Set<string>();
      for (const day of input.blackoutDates) {
        const canonical = canonicalCivilDate(day);
        if (canonical === null) errors.push('blackoutDates entries must be YYYY-MM-DD dates.');
        else seen.add(canonical);
      }
      blackoutDates = [...seen].sort();
    }
  }

  const units: ReadingUnit[] = [];
  if (!Array.isArray(input.units) || input.units.length === 0) {
    errors.push('Plan needs at least one reading unit.');
  } else if (input.units.length > READING_PLAN_MAX_UNITS) {
    errors.push('Plan has too many reading units.');
  } else {
    input.units.forEach((raw, i) => {
      if (!isRecord(raw)) {
        errors.push('Unit ' + i + ' must be an object.');
        return;
      }
      const title = cleanString(raw.title, READING_PLAN_MAX_TITLE_CHARS);
      if (title === null) {
        errors.push('Unit ' + i + ' needs a title of 1-' + READING_PLAN_MAX_TITLE_CHARS + ' characters.');
      }
      const weight = raw.weight;
      if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0 || weight > 1e15) {
        errors.push('Unit ' + i + ' needs a positive finite weight.');
      }
      let id: string | undefined;
      if (raw.id !== undefined && raw.id !== null) {
        const cleaned = cleanString(raw.id, 100);
        if (cleaned === null) errors.push('Unit ' + i + ' id must be a short string.');
        else id = cleaned;
      }
      if (title !== null && typeof weight === 'number' && Number.isFinite(weight) && weight > 0) {
        units.push(id !== undefined ? { id, title, weight } : { title, weight });
      }
    });
  }

  if (
    input.totalWeight !== undefined &&
    input.totalWeight !== null &&
    (typeof input.totalWeight !== 'number' || !Number.isFinite(input.totalWeight) || input.totalWeight <= 0)
  ) {
    errors.push('totalWeight must be a positive finite number.');
  }
  const totalWeight = units.reduce((sum, unit) => sum + unit.weight, 0);
  const cumulative: number[] = [];
  {
    let running = 0;
    for (const unit of units) {
      running += unit.weight;
      cumulative.push(totalWeight > 0 ? running / totalWeight : 0);
    }
    if (cumulative.length > 0) cumulative[cumulative.length - 1] = 1;
  }

  const milestones: Milestone[] = [];
  if (!Array.isArray(input.milestones) || input.milestones.length === 0) {
    errors.push('Plan needs at least one milestone.');
  } else if (input.milestones.length > READING_PLAN_MAX_MILESTONES) {
    errors.push('Plan has too many milestones.');
  } else {
    const seenIds = new Set<string>();
    input.milestones.forEach((raw, i) => {
      if (!isRecord(raw)) {
        errors.push('Milestone ' + i + ' must be an object.');
        return;
      }
      const label = cleanString(raw.label, READING_PLAN_MAX_LABEL_CHARS);
      if (label === null) {
        errors.push('Milestone ' + i + ' needs a label of 1-' + READING_PLAN_MAX_LABEL_CHARS + ' characters.');
      }
      const fraction = raw.targetFraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction <= 0 || fraction > 1) {
        errors.push('Milestone ' + i + ' targetFraction must be in (0, 1].');
      }
      let dueDate: string | null = null;
      if (raw.dueDate !== undefined && raw.dueDate !== null) {
        dueDate = canonicalCivilDate(raw.dueDate);
        if (dueDate === null) errors.push('Milestone ' + i + ' dueDate must be YYYY-MM-DD or null.');
      }
      let unitIndex: number | null = null;
      if (raw.unitIndex !== undefined && raw.unitIndex !== null) {
        if (
          typeof raw.unitIndex === 'number' &&
          Number.isInteger(raw.unitIndex) &&
          raw.unitIndex >= 0 &&
          raw.unitIndex < Math.max(units.length, 1)
        ) {
          unitIndex = raw.unitIndex;
        } else {
          errors.push('Milestone ' + i + ' unitIndex is out of range.');
        }
      } else if (typeof fraction === 'number' && Number.isFinite(fraction) && units.length > 0) {
        unitIndex = cumulative.findIndex((value) => value >= fraction);
        if (unitIndex < 0) unitIndex = units.length - 1;
      }
      const unitTitle =
        raw.unitTitle !== undefined && raw.unitTitle !== null
          ? cleanString(raw.unitTitle, READING_PLAN_MAX_TITLE_CHARS)
          : unitIndex !== null && units[unitIndex]
            ? units[unitIndex].title
            : null;
      if (raw.unitTitle !== undefined && raw.unitTitle !== null && unitTitle === null) {
        errors.push('Milestone ' + i + ' unitTitle must be a short string.');
      }
      let id = 'milestone-' + (i + 1);
      if (raw.id !== undefined && raw.id !== null) {
        const cleaned = cleanString(raw.id, 120);
        if (cleaned === null) errors.push('Milestone ' + i + ' id must be a short string.');
        else id = cleaned;
      }
      if (seenIds.has(id)) errors.push('Duplicate milestone id: ' + id + '.');
      seenIds.add(id);
      if (label !== null && unitIndex !== null && unitTitle !== null && typeof fraction === 'number') {
        milestones.push({ id, label, targetFraction: fraction, dueDate, unitIndex, unitTitle });
      }
    });
  }

  if (errors.length > 0 || startDate === null) {
    return { ok: false, errors: errors.length > 0 ? errors : ['Invalid reading plan.'] };
  }
  const plan: ReadingPlan = {
    startDate,
    targetDate,
    milestones,
    totalWeight,
    units,
    allowedWeekdays,
    blackoutDates,
  };
  const validation = validatePlan(plan);
  if (!validation.ok) return { ok: false, errors: validation.errors };
  return { ok: true, plan };
}

export interface SessionFields {
  title?: string;
  starts_at?: number;
  duration_minutes?: number;
  spoiler_scope_fraction?: number | null;
  scope_label?: string | null;
}

export type SessionValidation =
  | { ok: true; fields: SessionFields }
  | { ok: false; errors: string[] };

function parseStartsAt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '' || trimmed.length > 40) return null;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Validates session create/patch fields. Create requires title, starts_at,
 * and duration_minutes; patch requires at least one recognized field.
 * Explicit null clears the optional scope fields and is rejected elsewhere.
 */
export function validateSessionFields(body: unknown, mode: 'create' | 'patch'): SessionValidation {
  if (!isRecord(body)) return { ok: false, errors: ['Session must be a JSON object.'] };
  const errors: string[] = [];
  const fields: SessionFields = {};
  const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key);

  if (has('title') || mode === 'create') {
    const title = body.title === null ? null : cleanString(body.title, SESSION_MAX_TITLE_CHARS);
    if (title === null) errors.push('title must be 1-' + SESSION_MAX_TITLE_CHARS + ' characters.');
    else fields.title = title;
  }

  if (has('starts_at') || mode === 'create') {
    const startsAt = body.starts_at === null ? null : parseStartsAt(body.starts_at);
    if (startsAt === null || startsAt < SESSION_MIN_STARTS_AT_MS || startsAt > SESSION_MAX_END_AT_MS) {
      errors.push('starts_at must be a valid timestamp between 2000 and 2100.');
    } else {
      fields.starts_at = startsAt;
    }
  }

  if (has('duration_minutes') || mode === 'create') {
    const duration = body.duration_minutes;
    if (
      typeof duration !== 'number' ||
      !Number.isInteger(duration) ||
      duration < 1 ||
      duration > SESSION_MAX_DURATION_MINUTES
    ) {
      errors.push('duration_minutes must be an integer between 1 and ' + SESSION_MAX_DURATION_MINUTES + '.');
    } else {
      fields.duration_minutes = duration;
    }
  }

  if (has('spoiler_scope_fraction')) {
    const fraction = body.spoiler_scope_fraction;
    if (fraction === null) {
      fields.spoiler_scope_fraction = null;
    } else if (
      typeof fraction !== 'number' ||
      !Number.isFinite(fraction) ||
      fraction < 0 ||
      fraction > 1
    ) {
      errors.push('spoiler_scope_fraction must be a number between 0 and 1, or null.');
    } else {
      fields.spoiler_scope_fraction = fraction;
    }
  } else if (mode === 'create') {
    fields.spoiler_scope_fraction = null;
  }

  if (has('scope_label')) {
    const label = body.scope_label;
    if (label === null) {
      fields.scope_label = null;
    } else if (typeof label !== 'string') {
      errors.push('scope_label must be a string or null.');
    } else {
      const cleaned = label.trim();
      if (cleaned === '') fields.scope_label = null;
      else if (cleaned.length > SESSION_MAX_SCOPE_LABEL_CHARS) {
        errors.push('scope_label must be ' + SESSION_MAX_SCOPE_LABEL_CHARS + ' characters or fewer.');
      } else fields.scope_label = cleaned;
    }
  } else if (mode === 'create') {
    fields.scope_label = null;
  }

  const recognized = ['title', 'starts_at', 'duration_minutes', 'spoiler_scope_fraction', 'scope_label'];
  const anyRecognized = recognized.some((key) => has(key));
  if (mode === 'patch' && !anyRecognized) {
    errors.push('Patch must include at least one of: ' + recognized.join(', ') + '.');
  }

  if (
    fields.starts_at !== undefined &&
    fields.duration_minutes !== undefined &&
    fields.starts_at + fields.duration_minutes * 60_000 > SESSION_MAX_END_AT_MS
  ) {
    errors.push('Session must end by 2100.');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, fields };
}

function fractionScopeText(fraction: number): string {
  return 'Through ' + Math.round(fraction * 100) + '% of the book';
}

export function sessionScopeDescription(session: ScheduledSessionRecord): string | undefined {
  if (session.scope_label) return session.scope_label;
  if (session.spoiler_scope_fraction != null) return fractionScopeText(session.spoiler_scope_fraction);
  return undefined;
}

function eventUid(kind: string, groupId: string, itemId: string): string {
  return kind + '-' + encodeURIComponent(groupId) + '-' + encodeURIComponent(itemId) + '@marge.circles';
}

/**
 * Builds the ICS feed body from a stored plan and scheduled sessions.
 * Payloads carry only summaries, scope text, and times: no notes,
 * annotations, member names, or reading pace can reach this function.
 * Milestone SEQUENCE follows the plan version so a host PUT propagates
 * as an update; session SEQUENCE is the stored per-session counter.
 */
export function buildCircleCalendarFeed(input: {
  groupId: string;
  plan: unknown;
  planVersion?: number;
  sessions: readonly ScheduledSessionRecord[];
  nowUtcMs: number;
}): string {
  const events: CalendarEventInput[] = [];
  if (isRecord(input.plan) && Array.isArray(input.plan.milestones)) {
    const sequence = Math.max(0, Math.trunc(input.planVersion ?? 0));
    for (const raw of input.plan.milestones as unknown[]) {
      if (!isRecord(raw)) continue;
      const label = typeof raw.label === 'string' ? raw.label : '';
      const dueDate = raw.dueDate === undefined || raw.dueDate === null ? null : canonicalCivilDate(raw.dueDate);
      if (!label.trim() || !dueDate) continue;
      const milestoneId = typeof raw.id === 'string' && raw.id.trim() ? raw.id : label;
      const fraction = raw.targetFraction;
      events.push(
        milestoneToCalendarEvent(
          { label, dueDate },
          {
            uid: eventUid('plan', input.groupId, milestoneId),
            sequence,
            ...(typeof fraction === 'number' && Number.isFinite(fraction)
              ? { description: fractionScopeText(fraction) }
              : {}),
          }
        )
      );
    }
  }
  for (const session of input.sessions) {
    events.push(
      liveSessionToCalendarEvent({
        uid: eventUid('session', input.groupId, session.id),
        title: session.title,
        scopeLabel: sessionScopeDescription(session),
        startUtcMs: session.starts_at,
        endUtcMs: session.starts_at + session.duration_minutes * 60_000,
        sequence: session.sequence,
        status: session.cancelled_at != null ? 'CANCELLED' : 'CONFIRMED',
      })
    );
  }
  return buildIcsCalendar(events, { nowUtcMs: input.nowUtcMs, calendarName: 'Marge Circle' });
}
