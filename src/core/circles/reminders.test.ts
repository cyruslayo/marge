import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PBT_OPTIONS } from '../../test/pbt';
import {
  isInQuietHours,
  mergeReminderOccurrences,
  planReminders,
  reminderDedupeKey,
  type MemberReminderPrefs,
  type ScheduledSession,
} from './reminders';

const MINUTE = 60_000;
// Thursday 2026-01-08 23:00 UTC as a session start.
const SESSION_START = Date.UTC(2026, 0, 8, 23, 0, 0);
const NOW = Date.UTC(2026, 0, 1, 0, 0, 0);

describe('planReminders examples', () => {
  it('skips occurrences inside wrapping quiet hours', () => {
    const occurrences = planReminders({
      sessions: [{ uid: 's1@test', startUtcMs: SESSION_START }],
      members: [
        {
          userId: 'u1',
          leadMinutes: [180, 60],
          quietHours: { startMinuteOfDay: 22 * 60, endMinuteOfDay: 7 * 60 },
          utcOffsetMinutes: 0,
        },
      ],
      nowUtcMs: NOW,
    });
    // 180m before = 20:00 (allowed); 60m before = 22:00 (quiet start, skipped).
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0].leadMinutes).toBe(180);
    expect(occurrences[0].dedupeKey).toBe('v1|7:s1@test|1:0|2:u1|3:180');
    expect(occurrences[0].fireAtUtcMs).toBe(SESSION_START - 180 * MINUTE);
  });

  it('allows a fire time exactly at the end of quiet hours', () => {
    const occurrences = planReminders({
      sessions: [{ uid: 's1@test', startUtcMs: Date.UTC(2026, 0, 8, 8, 0, 0) }],
      members: [
        {
          userId: 'u1',
          leadMinutes: [60],
          quietHours: { startMinuteOfDay: 22 * 60, endMinuteOfDay: 7 * 60 },
          utcOffsetMinutes: 0,
        },
      ],
      nowUtcMs: NOW,
    });
    expect(occurrences).toHaveLength(1); // fires 07:00, quiet ends 07:00
  });

  it('applies the member UTC offset to quiet hours', () => {
    const quiet = { startMinuteOfDay: 0, endMinuteOfDay: 6 * 60 };
    // Fire at 03:00 UTC = 05:00 at UTC+2 (quiet); at 05:00 UTC = 07:00 (allowed).
    const skipped = planReminders({
      sessions: [{ uid: 's1@test', startUtcMs: Date.UTC(2026, 0, 8, 4, 0, 0) }],
      members: [{ userId: 'u1', leadMinutes: [60], quietHours: quiet, utcOffsetMinutes: 120 }],
      nowUtcMs: NOW,
    });
    expect(skipped).toHaveLength(0);
    const allowed = planReminders({
      sessions: [{ uid: 's1@test', startUtcMs: Date.UTC(2026, 0, 8, 6, 0, 0) }],
      members: [{ userId: 'u1', leadMinutes: [60], quietHours: quiet, utcOffsetMinutes: 120 }],
      nowUtcMs: NOW,
    });
    expect(allowed).toHaveLength(1);
  });

  it('never schedules before now or outside the window', () => {
    const past = planReminders({
      sessions: [{ uid: 's1@test', startUtcMs: SESSION_START }],
      members: [{ userId: 'u1', leadMinutes: [60] }],
      nowUtcMs: SESSION_START - 30 * MINUTE,
    });
    expect(past).toHaveLength(0); // fire time is already past
    const windowed = planReminders({
      sessions: [{ uid: 's1@test', startUtcMs: SESSION_START }],
      members: [{ userId: 'u1', leadMinutes: [60, 600] }],
      nowUtcMs: NOW,
      window: { toUtcMs: SESSION_START - 300 * MINUTE },
    });
    expect(windowed.map((o) => o.leadMinutes)).toEqual([600]);
  });

  it('is idempotent under duplicate sessions and members (retries)', () => {
    const session: ScheduledSession = { uid: 's1@test', sequence: 2, startUtcMs: SESSION_START };
    const member: MemberReminderPrefs = { userId: 'u1', leadMinutes: [60, 1440, 60] };
    const once = planReminders({ sessions: [session], members: [member], nowUtcMs: NOW });
    const replayed = planReminders({
      sessions: [session, { ...session }, { ...session }],
      members: [member, { ...member }],
      nowUtcMs: NOW,
    });
    expect(replayed).toEqual(once);
    expect(once).toHaveLength(2);
    expect(reminderDedupeKey('s1@test', 2, 'u1', 60)).toBe('v1|7:s1@test|1:2|2:u1|2:60');
  });


  it('dedupe keys do not collide for colon-bearing ids (regression)', () => {
    // Plain colon-joining made these two tuples identical.
    expect(reminderDedupeKey('a:1', 2, 'u', 3)).not.toBe(
      reminderDedupeKey('a', 1, '2:u', 3),
    );
    const occurrences = planReminders({
      sessions: [
        { uid: 'a:1', sequence: 2, startUtcMs: SESSION_START },
        { uid: 'a', sequence: 1, startUtcMs: SESSION_START },
      ],
      members: [
        { userId: 'u', leadMinutes: [3] },
        { userId: '2:u', leadMinutes: [3] },
      ],
      nowUtcMs: NOW,
    });
    expect(occurrences).toHaveLength(4);
    expect(new Set(occurrences.map((o) => o.dedupeKey)).size).toBe(4);
    expect(occurrences.map((o) => o.eventUid).sort()).toEqual(['a', 'a', 'a:1', 'a:1']);
  });

  it('dedupe keys are injective for colon-bearing tuples (property)', () => {
    const colonTextArb = fc
      .array(fc.constantFrom('a', 'b', '1', '2', ':', '::', 'u', ''), {
        minLength: 0,
        maxLength: 6,
      })
      .map((parts) => parts.join(''));
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            uid: colonTextArb,
            sequence: fc.integer({ min: 0, max: 3 }),
            user: colonTextArb,
            lead: fc.integer({ min: 0, max: 240 }),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        (tuples) => {
          const keys = tuples.map((t) => reminderDedupeKey(t.uid, t.sequence, t.user, t.lead));
          const distinctTuples = new Set(
            tuples.map((t) => JSON.stringify([t.uid, t.sequence, t.user, t.lead])),
          );
          expect(new Set(keys).size).toBe(distinctTuples.size);
        },
      ),
      PBT_OPTIONS,
    );
  });
  it('merges occurrence batches by dedupe key', () => {
    const planned = planReminders({
      sessions: [{ uid: 's1@test', startUtcMs: SESSION_START }],
      members: [{ userId: 'u1', leadMinutes: [60, 180] }],
      nowUtcMs: NOW,
    });
    const merged = mergeReminderOccurrences(planned, planned);
    expect(merged).toEqual(planned);
    expect(mergeReminderOccurrences([], planned)).toEqual(planned);
  });

  it('rejects invalid preferences and sessions', () => {
    expect(() =>
      planReminders({
        sessions: [{ uid: 's@test', startUtcMs: SESSION_START }],
        members: [{ userId: 'u1', leadMinutes: [-5] }],
        nowUtcMs: NOW,
      }),
    ).toThrow(RangeError);
    expect(() =>
      planReminders({
        sessions: [{ startUtcMs: SESSION_START } as ScheduledSession],
        members: [{ userId: 'u1', leadMinutes: [60] }],
        nowUtcMs: NOW,
      }),
    ).toThrow(RangeError);
    expect(() =>
      isInQuietHours(0, { startMinuteOfDay: 1440, endMinuteOfDay: 60 }, 0),
    ).toThrow(RangeError);
  });

  it('carries no session or member content into occurrences', () => {
    const session = {
      uid: 's1@test',
      startUtcMs: SESSION_START,
      title: 'SECRET-TITLE',
      notes: 'SECRET-NOTES',
    } as unknown as ScheduledSession;
    const member = {
      userId: 'u1',
      leadMinutes: [60],
      displayName: 'SECRET-NAME',
    } as unknown as MemberReminderPrefs;
    const occurrences = planReminders({
      sessions: [session],
      members: [member],
      nowUtcMs: NOW,
    });
    const serialized = JSON.stringify(occurrences);
    expect(serialized).not.toContain('SECRET');
    expect(Object.keys(occurrences[0]).sort()).toEqual(
      ['dedupeKey', 'eventUid', 'fireAtUtcMs', 'leadMinutes', 'sequence', 'sessionStartUtcMs', 'userId'].sort(),
    );
  });
});

const sessionSpecArb = fc.record({
  startOffsetMinutes: fc.integer({ min: 0, max: 60 * 24 * 14 }),
  sequence: fc.integer({ min: 0, max: 3 }),
});
const memberSpecArb = fc.record({
  leads: fc.subarray([0, 15, 60, 240, 1440], { minLength: 1 }),
  quiet: fc.option(
    fc.record({
      startMinuteOfDay: fc.integer({ min: 0, max: 1439 }),
      endMinuteOfDay: fc.integer({ min: 0, max: 1439 }),
    }),
    { nil: null },
  ),
  utcOffsetMinutes: fc.integer({ min: -720, max: 840 }),
  windowMinutes: fc.integer({ min: 1, max: 60 * 24 * 21 }),
});

describe('reminder properties', () => {
  it('never fires in quiet hours, never duplicates a key, and replays identically', () => {
    fc.assert(
      fc.property(
        fc.array(sessionSpecArb, { minLength: 1, maxLength: 4 }),
        fc.array(memberSpecArb, { minLength: 1, maxLength: 3 }),
        fc.boolean(),
        (sessionSpecs, memberSpecs, useWindow) => {
          const sessions: ScheduledSession[] = sessionSpecs.map((spec, i) => {
            const base: ScheduledSession = {
              uid: `evt-${i}@test`,
              sequence: spec.sequence,
              startUtcMs: NOW + spec.startOffsetMinutes * MINUTE,
            };
            // Extra content fields must never leak into output.
            return Object.assign(base, { title: 'SECRET-TITLE', notes: 'SECRET-NOTES' });
          });
          const members: MemberReminderPrefs[] = memberSpecs.map((spec, i) => ({
            userId: `user-${i}`,
            leadMinutes: spec.leads,
            ...(spec.quiet ? { quietHours: spec.quiet } : {}),
            utcOffsetMinutes: spec.utcOffsetMinutes,
          }));
          const windowTo = NOW + Math.max(...memberSpecs.map((s) => s.windowMinutes)) * MINUTE;
          const input = {
            sessions,
            members,
            nowUtcMs: NOW,
            ...(useWindow ? { window: { toUtcMs: windowTo } } : {}),
          };
          const occurrences = planReminders(input);

          const keys = occurrences.map((o) => o.dedupeKey);
          expect(new Set(keys).size).toBe(keys.length);

          const sessionByKey = new Map(
            sessions.map((s) => [`${s.uid}:${s.sequence ?? 0}`, s] as const),
          );
          const memberById = new Map(members.map((m) => [m.userId, m] as const));
          for (const occurrence of occurrences) {
            const session = sessionByKey.get(`${occurrence.eventUid}:${occurrence.sequence}`);
            expect(session).toBeDefined();
            expect(occurrence.fireAtUtcMs).toBe(
              (session as ScheduledSession).startUtcMs - occurrence.leadMinutes * MINUTE,
            );
            expect(occurrence.fireAtUtcMs).toBeGreaterThanOrEqual(NOW);
            if (useWindow) expect(occurrence.fireAtUtcMs).toBeLessThan(windowTo);
            const member = memberById.get(occurrence.userId) as MemberReminderPrefs;
            if (member.quietHours) {
              expect(
                isInQuietHours(
                  occurrence.fireAtUtcMs,
                  member.quietHours,
                  member.utcOffsetMinutes ?? 0,
                ),
              ).toBe(false);
            }
          }

          // Retry/replay: duplicated inputs produce byte-identical output.
          const replayed = planReminders({
            ...input,
            sessions: [...sessions, ...sessions],
            members: [...members, ...members],
          });
          expect(replayed).toEqual(occurrences);
          expect(JSON.stringify(occurrences)).not.toContain('SECRET');
        },
      ),
      PBT_OPTIONS,
    );
  });
});