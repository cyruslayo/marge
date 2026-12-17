/**
 * Reminder planner for live sessions.
 *
 * For each member and session, a reminder fires `leadMinutes` before the
 * session starts. Occurrences inside the member's quiet hours are skipped.
 * The plan is a pure function: re-running it, or replaying a request with
 * duplicate sessions/members (retries), yields exactly the same occurrences,
 * each identified by an idempotent dedupe key (a length-prefixed tuple
 * encoding of eventUid, sequence, userId, and leadMinutes — see
 * reminderDedupeKey).
 *
 * Timezone handling is explicit: quiet hours are a local civil window
 * (minutes after local midnight, possibly wrapping past midnight), and the
 * member supplies either a fixed `utcOffsetMinutes` or an
 * `offsetMinutesAt(utcMs)` resolver for DST-aware callers. A fixed offset
 * does not model DST transitions by itself — re-derive preferences when the
 * offset changes, or supply the resolver. Outputs carry ids and times only:
 * no titles, notes, or other content that could leak into a push payload.
 */

export interface ScheduledSession {
  /** Event UID (also accepted as `eventUid` for callers using that name). */
  uid?: string;
  eventUid?: string;
  /** Event SEQUENCE; defaults to 0. Part of the dedupe key. */
  sequence?: number;
  /** Session start as a UTC instant (epoch ms). */
  startUtcMs: number;
}

export interface QuietHours {
  /** Local minute of day the window starts, 0-1439. Inclusive. */
  startMinuteOfDay: number;
  /** Local minute of day the window ends, 0-1439. Exclusive. */
  endMinuteOfDay: number;
}

export interface MemberReminderPrefs {
  userId: string;
  /** Lead minutes before session start, e.g. [1440, 60]. Duplicates are collapsed. */
  leadMinutes: readonly number[];
  /** Local quiet window; `start === end` means no quiet hours. Null/omitted = none. */
  quietHours?: QuietHours | null;
  /** Fixed offset: local time = UTC + offset. Range -720..840. Default 0. */
  utcOffsetMinutes?: number;
  /** DST-aware alternative to `utcOffsetMinutes`; takes precedence when given. */
  offsetMinutesAt?: (utcMs: number) => number;
}

export interface ReminderWindow {
  /** Earliest fire time (inclusive). Defaults to `nowUtcMs`. */
  fromUtcMs?: number | null;
  /** Latest fire time (exclusive). Defaults to unbounded. */
  toUtcMs?: number | null;
}

export interface ReminderPlannerInput {
  sessions: readonly ScheduledSession[];
  members: readonly MemberReminderPrefs[];
  /** Planning instant (epoch ms). Reminders are never scheduled before it. */
  nowUtcMs: number;
  window?: ReminderWindow | null;
}

export interface ReminderOccurrence {
  dedupeKey: string;
  eventUid: string;
  sequence: number;
  userId: string;
  leadMinutes: number;
  fireAtUtcMs: number;
  sessionStartUtcMs: number;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MIN_OFFSET_MINUTES = -720;
const MAX_OFFSET_MINUTES = 840;

/** Length-prefixed tuple encoding: unambiguous for arbitrary string parts (colons, digits, separators). */
function lengthPrefixedTuple(parts: readonly string[]): string {
  return parts.map((part) => `${part.length}:${part}`).join('|');
}

/**
 * Canonical dedupe key for one (eventUid, sequence, userId, leadMinutes)
 * tuple, encoded length-prefixed so distinct tuples never collide even
 * when ids contain ':' or digits (plain colon-joining is ambiguous:
 * ('a:1', 2, 'u', 3) and ('a', 1, '2:u', 3) would join identically).
 * Format: v1|<len>:<eventUid>|<len>:<sequence>|<len>:<userId>|<len>:<leadMinutes>
 * Deterministic and serializable; treat the key as opaque.
 */
export function reminderDedupeKey(
  eventUid: string,
  sequence: number,
  userId: string,
  leadMinutes: number,
): string {
  return `v1|${lengthPrefixedTuple([eventUid, String(sequence), userId, String(leadMinutes)])}`;
}

/** Internal collapse key for duplicate sessions (same unambiguous encoding). */
function sessionTupleKey(eventUid: string, sequence: number): string {
  return lengthPrefixedTuple([eventUid, String(sequence)]);
}

function checkOffsetMinutes(offset: number, label: string): number {
  if (!Number.isInteger(offset) || offset < MIN_OFFSET_MINUTES || offset > MAX_OFFSET_MINUTES) {
    throw new RangeError(
      `${label} must be an integer offset in [${MIN_OFFSET_MINUTES}, ${MAX_OFFSET_MINUTES}] minutes, got ${offset}.`,
    );
  }
  return offset;
}

function resolveOffset(prefs: MemberReminderPrefs, utcMs: number): number {
  if (prefs.offsetMinutesAt !== undefined) {
    if (typeof prefs.offsetMinutesAt !== 'function') {
      throw new RangeError(`Member ${prefs.userId} offsetMinutesAt must be a function.`);
    }
    return checkOffsetMinutes(prefs.offsetMinutesAt(utcMs), `Member ${prefs.userId} offsetMinutesAt result`);
  }
  return checkOffsetMinutes(prefs.utcOffsetMinutes ?? 0, `Member ${prefs.userId} utcOffsetMinutes`);
}

/** Local minute of day (0-1439) for a UTC instant under a fixed offset (minutes). */
export function localMinuteOfDay(utcMs: number, utcOffsetMinutes: number): number {
  if (!Number.isFinite(utcMs)) {
    throw new RangeError(`Instant must be finite epoch ms, got ${utcMs}.`);
  }
  checkOffsetMinutes(utcOffsetMinutes, 'utcOffsetMinutes');
  const localMs = utcMs + utcOffsetMinutes * MINUTE_MS;
  const msIntoDay = ((localMs % DAY_MS) + DAY_MS) % DAY_MS;
  return Math.floor(msIntoDay / MINUTE_MS);
}

/**
 * Whether `utcMs` falls inside a local quiet window. The window is
 * `[start, end)` in local minutes; when `start > end` it wraps midnight
 * (e.g. 22:00-07:00). `start === end` is an empty window: never quiet.
 */
export function isInQuietHours(
  utcMs: number,
  quietHours: QuietHours,
  utcOffsetMinutes: number,
): boolean {
  const { startMinuteOfDay, endMinuteOfDay } = quietHours;
  for (const [label, minute] of [['startMinuteOfDay', startMinuteOfDay], ['endMinuteOfDay', endMinuteOfDay]] as const) {
    if (!Number.isInteger(minute) || minute < 0 || minute > 1439) {
      throw new RangeError(`quietHours.${label} must be an integer 0-1439, got ${minute}.`);
    }
  }
  if (startMinuteOfDay === endMinuteOfDay) return false;
  const minute = localMinuteOfDay(utcMs, utcOffsetMinutes);
  return startMinuteOfDay < endMinuteOfDay
    ? minute >= startMinuteOfDay && minute < endMinuteOfDay
    : minute >= startMinuteOfDay || minute < endMinuteOfDay;
}

function sessionUid(session: ScheduledSession): string {
  const uid = session.eventUid ?? session.uid;
  if (typeof uid !== 'string' || uid === '') {
    throw new RangeError('Scheduled session needs a non-empty uid/eventUid.');
  }
  return uid;
}

function sessionSequence(session: ScheduledSession): number {
  const sequence = session.sequence ?? 0;
  if (!Number.isInteger(sequence) || sequence < 0) {
    throw new RangeError(`Session sequence must be a non-negative integer, got ${session.sequence}.`);
  }
  return sequence;
}

function checkedLeads(prefs: MemberReminderPrefs): number[] {
  if (!Array.isArray(prefs.leadMinutes)) {
    throw new RangeError(`Member ${prefs.userId} leadMinutes must be an array.`);
  }
  const leads = new Set<number>();
  for (const lead of prefs.leadMinutes) {
    if (!Number.isInteger(lead) || lead < 0) {
      throw new RangeError(
        `Member ${prefs.userId} leadMinutes entries must be non-negative integers, got ${lead}.`,
      );
    }
    leads.add(lead);
  }
  return [...leads].sort((a, b) => a - b);
}

function compareOccurrences(a: ReminderOccurrence, b: ReminderOccurrence): number {
  if (a.fireAtUtcMs !== b.fireAtUtcMs) return a.fireAtUtcMs - b.fireAtUtcMs;
  return a.dedupeKey < b.dedupeKey ? -1 : a.dedupeKey > b.dedupeKey ? 1 : 0;
}

/**
 * Plans reminder occurrences. Pure and idempotent: duplicate sessions or
 * members in the input (e.g. a retried request) never duplicate output, and
 * at most one occurrence is emitted per (event, sequence, member, lead).
 * Occurrences fire at or after `nowUtcMs` (and the optional window) and
 * never inside quiet hours.
 */
export function planReminders(input: ReminderPlannerInput): ReminderOccurrence[] {
  if (!input || typeof input !== 'object') {
    throw new RangeError('Reminder planner input is required.');
  }
  if (!Number.isFinite(input.nowUtcMs)) {
    throw new RangeError(`nowUtcMs must be finite epoch ms, got ${input.nowUtcMs}.`);
  }
  if (!Array.isArray(input.sessions) || !Array.isArray(input.members)) {
    throw new RangeError('sessions and members must be arrays.');
  }

  const windowFrom = input.window?.fromUtcMs ?? null;
  const windowTo = input.window?.toUtcMs ?? null;
  if (windowFrom !== null && !Number.isFinite(windowFrom)) {
    throw new RangeError(`window.fromUtcMs must be finite epoch ms, got ${windowFrom}.`);
  }
  if (windowTo !== null && !Number.isFinite(windowTo)) {
    throw new RangeError(`window.toUtcMs must be finite epoch ms, got ${windowTo}.`);
  }
  if (windowFrom !== null && windowTo !== null && windowTo <= windowFrom) {
    throw new RangeError('window.toUtcMs must be after window.fromUtcMs.');
  }
  const lowerBound = Math.max(input.nowUtcMs, windowFrom ?? Number.NEGATIVE_INFINITY);
  const upperBound = windowTo ?? Number.POSITIVE_INFINITY;

  // Collapse duplicate sessions (retries/replays) by uid+sequence, keeping the
  // earliest start deterministically regardless of input order.
  const sessionsByKey = new Map<string, { eventUid: string; sequence: number; startUtcMs: number }>();
  for (const session of input.sessions) {
    const eventUid = sessionUid(session);
    const sequence = sessionSequence(session);
    if (!Number.isFinite(session.startUtcMs)) {
      throw new RangeError(`Session ${eventUid} needs a finite startUtcMs, got ${session.startUtcMs}.`);
    }
    const key = sessionTupleKey(eventUid, sequence);
    const existing = sessionsByKey.get(key);
    if (!existing || session.startUtcMs < existing.startUtcMs) {
      sessionsByKey.set(key, { eventUid, sequence, startUtcMs: session.startUtcMs });
    }
  }
  const sessions = [...sessionsByKey.values()].sort((a, b) =>
    a.eventUid === b.eventUid ? a.sequence - b.sequence : a.eventUid < b.eventUid ? -1 : 1,
  );

  // Validate members up front (even with no sessions) so bad prefs surface.
  const members = input.members.map((prefs) => {
    if (!prefs || typeof prefs.userId !== 'string' || prefs.userId === '') {
      throw new RangeError('Each member needs a non-empty userId.');
    }
    const leads = checkedLeads(prefs);
    if (prefs.utcOffsetMinutes !== undefined) {
      checkOffsetMinutes(prefs.utcOffsetMinutes, `Member ${prefs.userId} utcOffsetMinutes`);
    }
    if (prefs.quietHours) {
      // Range-check via isInQuietHours against a probe instant.
      isInQuietHours(0, prefs.quietHours, resolveOffset(prefs, 0));
    }
    return { prefs, leads };
  });

  const byKey = new Map<string, ReminderOccurrence>();
  for (const { prefs, leads } of members) {
    for (const session of sessions) {
      for (const lead of leads) {
        const fireAtUtcMs = session.startUtcMs - lead * MINUTE_MS;
        if (fireAtUtcMs < lowerBound || fireAtUtcMs >= upperBound) continue;
        if (prefs.quietHours && isInQuietHours(fireAtUtcMs, prefs.quietHours, resolveOffset(prefs, fireAtUtcMs))) {
          continue;
        }
        const dedupeKey = reminderDedupeKey(session.eventUid, session.sequence, prefs.userId, lead);
        if (!byKey.has(dedupeKey)) {
          byKey.set(dedupeKey, {
            dedupeKey,
            eventUid: session.eventUid,
            sequence: session.sequence,
            userId: prefs.userId,
            leadMinutes: lead,
            fireAtUtcMs,
            sessionStartUtcMs: session.startUtcMs,
          });
        }
      }
    }
  }
  return [...byKey.values()].sort(compareOccurrences);
}

/**
 * Unions two occurrence lists by dedupe key (first list wins on conflict),
 * sorted by fire time then key. Use when merging a freshly planned batch
 * with one already persisted from an earlier attempt.
 */
export function mergeReminderOccurrences(
  existing: readonly ReminderOccurrence[],
  incoming: readonly ReminderOccurrence[],
): ReminderOccurrence[] {
  const byKey = new Map<string, ReminderOccurrence>();
  for (const occurrence of [...existing, ...incoming]) {
    if (occurrence && typeof occurrence.dedupeKey === 'string' && !byKey.has(occurrence.dedupeKey)) {
      byKey.set(occurrence.dedupeKey, occurrence);
    }
  }
  return [...byKey.values()].sort(compareOccurrences);
}