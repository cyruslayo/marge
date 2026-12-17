/**
 * RFC 5545 (iCalendar) builder and internal parser for circle events:
 * all-day milestone deadlines and timed live sessions.
 *
 * Privacy boundary: event payloads carry only a UID, a title/summary, an
 * optional scope description (e.g. a milestone label or chapter scope), and
 * times. There are deliberately no fields for private notes, annotation text,
 * or per-reader reading pace, so nothing sensitive can leak into a calendar
 * subscription by accident.
 *
 * Semantics:
 * - The builder stamps every event with the single `nowUtcMs` snapshot passed
 *   in options (DTSTAMP), so output is deterministic given inputs + now.
 *   Events are emitted in input order; duplicate UIDs are rejected.
 * - All-day events use `DTSTART;VALUE=DATE` with `DTEND` the following day
 *   (exclusive, per RFC 5545). Timed events use UTC `...Z` form.
 * - Reschedule keeps the UID stable and increments SEQUENCE.
 * - Cancel keeps the event with `STATUS:CANCELLED` and increments SEQUENCE
 *   (the iTIP convention). To remove an event from a calendar instead, filter
 *   it out before building — see `withoutCancelled`.
 */

import { addDaysCivil, formatCivilDate, parseCivilDate } from './civilDate';
import type { Milestone } from './readingPlan';

export type CalendarEventStatus = 'CONFIRMED' | 'TENTATIVE' | 'CANCELLED';

export type IcsEventTime =
  | { kind: 'all-day'; date: string }
  | { kind: 'timed'; startUtcMs: number; endUtcMs: number };

export interface CalendarEventInput {
  /** Stable event identity. Derived deterministically from summary+time when omitted. */
  uid?: string;
  summary: string;
  /** Scope text only (titles/chapters). Never private notes. */
  description?: string;
  time: IcsEventTime;
  sequence?: number;
  status?: CalendarEventStatus;
}

/** A fully-normalized event, as returned by the parser and reschedule/cancel helpers. */
export interface CalendarEvent {
  uid: string;
  summary: string;
  description?: string;
  time: IcsEventTime;
  sequence: number;
  status: CalendarEventStatus;
  dtstampUtcMs: number;
}

export interface BuildCalendarOptions {
  /** Snapshot stamped as DTSTAMP on every event (truncated to whole seconds). */
  nowUtcMs: number;
  prodId?: string;
  calendarName?: string;
}

const CRLF = '\r\n';
const MAX_OCTETS = 75;
const encoder = new TextEncoder();

function fnv1aHex(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Deterministic UID for an event without one: hash of summary + time window. */
export function deriveEventUid(input: { summary: string; time: IcsEventTime }): string {
  const timePart =
    input.time.kind === 'all-day'
      ? ['date', input.time.date]
      : ['timed', input.time.startUtcMs, input.time.endUtcMs];
  return `${fnv1aHex(JSON.stringify([input.summary, timePart]))}@marge.circles`;
}

function checkSummary(summary: string): string {
  if (typeof summary !== 'string' || summary.trim() === '') {
    throw new RangeError('Calendar event summary must be a non-empty string.');
  }
  return summary;
}

function checkUid(uid: string): string {
  if (typeof uid !== 'string' || uid.trim() === '' || /[\u0000-\u0020\u007f]/.test(uid)) {
    throw new RangeError(`Invalid calendar event UID: ${String(uid)}`);
  }
  return uid;
}

function checkSequence(sequence: number | undefined): number {
  const seq = sequence ?? 0;
  if (!Number.isInteger(seq) || seq < 0) {
    throw new RangeError(`SEQUENCE must be a non-negative integer, got ${sequence}.`);
  }
  return seq;
}

function checkStatus(status: CalendarEventStatus | undefined): CalendarEventStatus {
  const value = status ?? 'CONFIRMED';
  if (value !== 'CONFIRMED' && value !== 'TENTATIVE' && value !== 'CANCELLED') {
    throw new RangeError(`Invalid STATUS: ${String(value)}`);
  }
  return value;
}

function checkTime(time: IcsEventTime): IcsEventTime {
  if (!time || typeof time !== 'object') {
    throw new RangeError('Calendar event time is required.');
  }
  if (time.kind === 'all-day') {
    // formatCivilDate(parseCivilDate(...)) validates and normalizes.
    return { kind: 'all-day', date: formatCivilDate(parseCivilDate(time.date)) };
  }
  if (time.kind === 'timed') {
    if (!Number.isFinite(time.startUtcMs) || !Number.isFinite(time.endUtcMs)) {
      throw new RangeError('Timed events need finite UTC start/end instants (epoch ms).');
    }
    if (time.endUtcMs <= time.startUtcMs) {
      throw new RangeError('Timed event end must be after its start.');
    }
    return { kind: 'timed', startUtcMs: time.startUtcMs, endUtcMs: time.endUtcMs };
  }
  throw new RangeError(`Unknown event time kind: ${String((time as { kind?: unknown }).kind)}`);
}

function normalizeInput(input: CalendarEventInput, dtstampUtcMs: number): CalendarEvent {
  if (!input || typeof input !== 'object') {
    throw new RangeError('Calendar event input is required.');
  }
  const summary = checkSummary(input.summary);
  const time = checkTime(input.time);
  const uid = input.uid !== undefined ? checkUid(input.uid) : deriveEventUid({ summary, time });
  return {
    uid,
    summary,
    ...(input.description !== undefined ? { description: input.description } : {}),
    time,
    sequence: checkSequence(input.sequence),
    status: checkStatus(input.status),
    dtstampUtcMs,
  };
}

/** Escapes a TEXT value per RFC 5545 §3.3.11. Other C0 controls become spaces. */
export function escapeIcsText(value: string): string {
  const cleaned = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ');
  return cleaned.replace(/\\|;|,|\r\n|\r|\n/g, (ch) => {
    switch (ch) {
      case '\\': return '\\\\';
      case ';': return '\\;';
      case ',': return '\\,';
      default: return '\\n';
    }
  });
}

/** Reverses {@link escapeIcsText}. Unknown escapes drop the backslash. */
export function unescapeIcsText(value: string): string {
  return value.replace(/\\([\\,;nN])/g, (_m, ch: string) => (ch === 'n' || ch === 'N' ? '\n' : ch));
}

/**
 * Folds one logical line to at most 75 octets per physical line (RFC 5545
 * §3.1), joining continuations with CRLF + a single space. Multi-byte UTF-8
 * characters are never split.
 */
export function foldIcsLine(line: string): string {
  if (encoder.encode(line).length <= MAX_OCTETS) return line;
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  let limit = MAX_OCTETS;
  for (const ch of line) {
    const bytes = encoder.encode(ch).length;
    if (currentBytes + bytes > limit) {
      chunks.push(current);
      current = ch;
      currentBytes = bytes;
      limit = MAX_OCTETS - 1; // continuation lines spend one octet on the leading space
    } else {
      current += ch;
      currentBytes += bytes;
    }
  }
  if (current !== '') chunks.push(current);
  return chunks.join(`${CRLF} `);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Formats epoch ms as RFC 5545 UTC time `YYYYMMDDTHHMMSSZ` (sub-second truncated). */
export function formatIcsUtc(utcMs: number): string {
  if (!Number.isFinite(utcMs)) {
    throw new RangeError(`UTC instant must be finite epoch ms, got ${utcMs}.`);
  }
  const d = new Date(utcMs);
  const year = d.getUTCFullYear();
  if (year < 0 || year > 9999) {
    throw new RangeError(`UTC instant out of representable range: ${utcMs}.`);
  }
  return (
    `${String(year).padStart(4, '0')}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
  );
}

const ICS_DATE_RE = /^(\d{4})(\d{2})(\d{2})$/;
const ICS_UTC_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;

/** Parses `YYYYMMDD` into a normalized civil date string. */
export function parseIcsDate(value: string): string {
  const m = ICS_DATE_RE.exec(value);
  if (!m) throw new RangeError(`Invalid iCalendar DATE value: ${value}`);
  return formatCivilDate(parseCivilDate(`${m[1]}-${m[2]}-${m[3]}`));
}

/** Parses `YYYYMMDDTHHMMSSZ` into epoch ms, rejecting impossible components. */
export function parseIcsUtc(value: string): number {
  const m = ICS_UTC_RE.exec(value);
  if (!m) throw new RangeError(`Invalid iCalendar UTC DATE-TIME value: ${value}`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  // Real-calendar validation (leap years, month lengths) via civil dates.
  parseCivilDate(`${m[1]}-${m[2]}-${m[3]}`);
  if (hour > 23 || minute > 59 || second > 60) {
    throw new RangeError(`Invalid iCalendar UTC DATE-TIME value: ${value}`);
  }
  const d = new Date(Date.UTC(2000, month - 1, day, hour, minute, Math.min(second, 59)));
  d.setUTCFullYear(year);
  return d.getTime();
}

function dateToIcsDate(civilDate: string): string {
  const { year, month, day } = parseCivilDate(civilDate);
  return `${String(year).padStart(4, '0')}${pad2(month)}${pad2(day)}`;
}

function eventLines(event: CalendarEvent): string[] {
  const lines: string[] = [
    'BEGIN:VEVENT',
    `UID:${event.uid}`,
    `DTSTAMP:${formatIcsUtc(event.dtstampUtcMs)}`,
  ];
  if (event.time.kind === 'all-day') {
    const start = dateToIcsDate(event.time.date);
    // DTEND is exclusive: the day after the all-day date. At the final
    // representable civil date (9999-12-31) the next day needs a 5-digit year
    // that RFC 5545 DATE cannot encode; omit DTEND instead of throwing so a
    // single max-date milestone never turns the whole feed into a 500. Per
    // RFC 5545, a DATE DTSTART without DTEND is a one-day event.
    lines.push(`DTSTART;VALUE=DATE:${start}`);
    let end: string | null = null;
    try {
      end = dateToIcsDate(addDaysCivil(event.time.date, 1));
    } catch {
      end = null;
    }
    if (end !== null) lines.push(`DTEND;VALUE=DATE:${end}`);
  } else {
    lines.push(`DTSTART:${formatIcsUtc(event.time.startUtcMs)}`);
    lines.push(`DTEND:${formatIcsUtc(event.time.endUtcMs)}`);
  }
  lines.push(`SUMMARY:${escapeIcsText(event.summary)}`);
  if (event.description !== undefined) {
    lines.push(`DESCRIPTION:${escapeIcsText(event.description)}`);
  }
  lines.push(`SEQUENCE:${event.sequence}`);
  lines.push(`STATUS:${event.status}`);
  lines.push('END:VEVENT');
  return lines;
}

export function buildIcsCalendar(
  events: readonly CalendarEventInput[],
  options: BuildCalendarOptions,
): string {
  if (!options || !Number.isFinite(options.nowUtcMs)) {
    throw new RangeError('buildIcsCalendar needs a finite options.nowUtcMs.');
  }
  const prodIdRaw = options.prodId ?? '-//Marge//Circles//EN';
  if (typeof prodIdRaw !== 'string' || prodIdRaw.trim() === '') {
    throw new RangeError('buildIcsCalendar prodId must be a non-empty string.');
  }
  const prodId = escapeIcsText(prodIdRaw);
  const normalized = events.map((e) => normalizeInput(e, options.nowUtcMs));
  const seenUids = new Set<string>();
  for (const e of normalized) {
    if (seenUids.has(e.uid)) {
      throw new RangeError(
        `Duplicate calendar event UID "${e.uid}". Reschedule by replacing the event, not appending a copy.`,
      );
    }
    seenUids.add(e.uid);
  }

  const logicalLines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${prodId}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
  ];
  if (options.calendarName !== undefined) {
    logicalLines.push(`X-WR-CALNAME:${escapeIcsText(options.calendarName)}`);
  }
  for (const event of normalized) {
    logicalLines.push(...eventLines(event));
  }
  logicalLines.push('END:VCALENDAR');
  return logicalLines.map((line) => foldIcsLine(line)).join(CRLF) + CRLF;
}

interface RawProperty {
  name: string;
  params: string;
  value: string;
}

function unfoldLines(text: string): string[] {
  const physical = text.replace(/\r\n|\r/g, '\n').split('\n');
  const logical: string[] = [];
  for (const line of physical) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && logical.length > 0) {
      logical[logical.length - 1] += line.slice(1);
    } else {
      logical.push(line);
    }
  }
  return logical.filter((line) => line !== '');
}

function parsePropertyLine(line: string): RawProperty {
  const colon = line.indexOf(':');
  if (colon < 0) {
    throw new Error(`Malformed iCalendar line (no value separator): ${line}`);
  }
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const semi = head.indexOf(';');
  return {
    name: (semi < 0 ? head : head.slice(0, semi)).toUpperCase(),
    params: semi < 0 ? '' : head.slice(semi + 1).toUpperCase(),
    value,
  };
}

function eventFromProperties(props: RawProperty[]): CalendarEvent {
  const byName = new Map<string, RawProperty>();
  for (const p of props) {
    if (byName.has(p.name)) {
      throw new Error(`Duplicate iCalendar property ${p.name} in VEVENT.`);
    }
    byName.set(p.name, p);
  }

  const uidProp = byName.get('UID');
  if (!uidProp || uidProp.value === '') {
    throw new Error('iCalendar VEVENT is missing UID.');
  }
  const dtstampProp = byName.get('DTSTAMP');
  if (!dtstampProp) {
    throw new Error(`iCalendar VEVENT ${uidProp.value} is missing DTSTAMP.`);
  }
  const dtstartProp = byName.get('DTSTART');
  if (!dtstartProp) {
    throw new Error(`iCalendar VEVENT ${uidProp.value} is missing DTSTART.`);
  }

  let time: IcsEventTime;
  const isDateValue = dtstartProp.params.includes('VALUE=DATE') || ICS_DATE_RE.test(dtstartProp.value);
  if (isDateValue) {
    time = { kind: 'all-day', date: parseIcsDate(dtstartProp.value) };
  } else {
    const startUtcMs = parseIcsUtc(dtstartProp.value);
    const dtendProp = byName.get('DTEND');
    if (!dtendProp) {
      throw new Error(`Timed iCalendar VEVENT ${uidProp.value} is missing DTEND.`);
    }
    const endUtcMs = parseIcsUtc(dtendProp.value);
    time = { kind: 'timed', startUtcMs, endUtcMs };
  }

  const summaryProp = byName.get('SUMMARY');
  if (!summaryProp) {
    throw new Error(`iCalendar VEVENT ${uidProp.value} is missing SUMMARY.`);
  }

  const seqProp = byName.get('SEQUENCE');
  const sequence = seqProp ? Number(seqProp.value) : 0;
  if (!Number.isInteger(sequence) || sequence < 0) {
    throw new Error(`iCalendar VEVENT ${uidProp.value} has an invalid SEQUENCE: ${seqProp?.value}`);
  }

  const statusProp = byName.get('STATUS');
  const statusRaw = (statusProp?.value ?? 'CONFIRMED').toUpperCase();
  if (statusRaw !== 'CONFIRMED' && statusRaw !== 'TENTATIVE' && statusRaw !== 'CANCELLED') {
    throw new Error(`iCalendar VEVENT ${uidProp.value} has an unknown STATUS: ${statusRaw}`);
  }

  const descriptionProp = byName.get('DESCRIPTION');
  return {
    uid: uidProp.value,
    summary: unescapeIcsText(summaryProp.value),
    ...(descriptionProp ? { description: unescapeIcsText(descriptionProp.value) } : {}),
    time,
    sequence,
    status: statusRaw,
    dtstampUtcMs: parseIcsUtc(dtstampProp.value),
  };
}

/**
 * Internal parser sufficient for round-trip tests: unfolds lines, unescapes
 * TEXT values, and parses each VEVENT's UID/DTSTAMP/DTSTART/DTEND/SUMMARY/
 * DESCRIPTION/SEQUENCE/STATUS. Violations of the subset the builder emits
 * throw an `Error` naming the event.
 */
export function parseIcsCalendar(text: string): CalendarEvent[] {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new Error('iCalendar text is empty.');
  }
  const lines = unfoldLines(text);
  if (lines[0]?.toUpperCase() !== 'BEGIN:VCALENDAR' || lines[lines.length - 1]?.toUpperCase() !== 'END:VCALENDAR') {
    throw new Error('iCalendar text must start with BEGIN:VCALENDAR and end with END:VCALENDAR.');
  }
  const events: CalendarEvent[] = [];
  const seenUids = new Set<string>();
  let current: RawProperty[] | null = null;
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      if (current) throw new Error('Nested BEGIN:VEVENT in iCalendar text.');
      current = [];
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (!current) throw new Error('END:VEVENT without BEGIN:VEVENT in iCalendar text.');
      const event = eventFromProperties(current);
      if (seenUids.has(event.uid)) {
        throw new Error(`Duplicate UID ${event.uid} in iCalendar text.`);
      }
      seenUids.add(event.uid);
      events.push(event);
      current = null;
      continue;
    }
    if (current) {
      current.push(parsePropertyLine(line));
    }
  }
  if (current) throw new Error('Unterminated VEVENT in iCalendar text.');
  return events;
}

/**
 * Returns a copy of `event` at `newTime` with the same UID and SEQUENCE + 1.
 * `options.nowUtcMs`, when given, becomes the new DTSTAMP; otherwise the
 * original stamp is preserved (pass `now` in production code paths).
 */
export function rescheduleCalendarEvent(
  event: CalendarEvent,
  newTime: IcsEventTime,
  options: { nowUtcMs?: number; summary?: string; description?: string } = {},
): CalendarEvent {
  return normalizeInput(
    {
      uid: checkUid(event.uid),
      summary: options.summary ?? event.summary,
      ...(options.description !== undefined
        ? { description: options.description }
        : event.description !== undefined
          ? { description: event.description }
          : {}),
      time: newTime,
      sequence: event.sequence + 1,
      status: event.status,
    },
    options.nowUtcMs ?? event.dtstampUtcMs,
  );
}

/**
 * Returns a copy of `event` marked `STATUS:CANCELLED` with SEQUENCE + 1 and
 * the same UID. Build calendars from the returned event to publish the
 * cancellation, or drop it with `withoutCancelled` to remove it entirely.
 */
export function cancelCalendarEvent(
  event: CalendarEvent,
  options: { nowUtcMs?: number } = {},
): CalendarEvent {
  return normalizeInput(
    {
      uid: checkUid(event.uid),
      summary: event.summary,
      ...(event.description !== undefined ? { description: event.description } : {}),
      time: event.time,
      sequence: event.sequence + 1,
      status: 'CANCELLED',
    },
    options.nowUtcMs ?? event.dtstampUtcMs,
  );
}

/** Filters out cancelled events (the "remove" alternative to STATUS:CANCELLED). */
export function withoutCancelled<T extends { status: CalendarEventStatus }>(events: readonly T[]): T[] {
  return events.filter((e) => e.status !== 'CANCELLED');
}

/** All-day calendar input for a dated milestone deadline. */
export function milestoneToCalendarEvent(
  milestone: Pick<Milestone, 'label' | 'dueDate'>,
  options: { uid?: string; summary?: string; description?: string; sequence?: number; status?: CalendarEventStatus } = {},
): CalendarEventInput {
  if (!milestone.dueDate) {
    throw new RangeError(`Milestone "${milestone.label}" has no due date to calendar.`);
  }
  return {
    ...(options.uid !== undefined ? { uid: options.uid } : {}),
    summary: options.summary ?? milestone.label,
    ...(options.description !== undefined ? { description: options.description } : {}),
    time: { kind: 'all-day', date: milestone.dueDate },
    ...(options.sequence !== undefined ? { sequence: options.sequence } : {}),
    ...(options.status !== undefined ? { status: options.status } : {}),
  };
}

/** Timed calendar input for a live session. `scopeLabel` is chapter scope only. */
export function liveSessionToCalendarEvent(input: {
  uid?: string;
  title: string;
  scopeLabel?: string;
  startUtcMs: number;
  endUtcMs: number;
  sequence?: number;
  status?: CalendarEventStatus;
}): CalendarEventInput {
  return {
    ...(input.uid !== undefined ? { uid: input.uid } : {}),
    summary: input.title,
    ...(input.scopeLabel !== undefined ? { description: input.scopeLabel } : {}),
    time: { kind: 'timed', startUtcMs: input.startUtcMs, endUtcMs: input.endUtcMs },
    ...(input.sequence !== undefined ? { sequence: input.sequence } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
  };
}