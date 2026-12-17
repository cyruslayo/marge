import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PBT_OPTIONS } from '../../test/pbt';
import {
  buildIcsCalendar,
  cancelCalendarEvent,
  escapeIcsText,
  foldIcsLine,
  liveSessionToCalendarEvent,
  milestoneToCalendarEvent,
  parseIcsCalendar,
  rescheduleCalendarEvent,
  unescapeIcsText,
  withoutCancelled,
  type CalendarEvent,
  type CalendarEventInput,
} from './calendar';
import { addDaysCivil } from './civilDate';
import { generateReadingPlan } from './readingPlan';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const encoder = new TextEncoder();
const byteLength = (s: string): number => encoder.encode(s).length;

describe('buildIcsCalendar examples', () => {
  it('builds an all-day milestone deadline with CRLF and exclusive DTEND', () => {
    const plan = generateReadingPlan({
      units: [
        { title: 'Chapter 1', weight: 100 },
        { title: 'Chapter 2', weight: 100 },
      ],
      startDate: '2026-01-05',
      targetDate: '2026-01-18',
    });
    const first = plan.milestones[0];
    const ics = buildIcsCalendar(
      [milestoneToCalendarEvent(first, { uid: 'm1@circles.test' })],
      { nowUtcMs: NOW },
    );
    expect(ics).toContain('BEGIN:VCALENDAR');
    expect(ics).toContain('UID:m1@circles.test');
    expect(ics).toContain('DTSTAMP:20260101T120000Z');
    expect(ics).toContain(`DTSTART;VALUE=DATE:${(first.dueDate as string).replaceAll('-', '')}`);
    expect(ics).toContain(
      `DTEND;VALUE=DATE:${addDaysCivil(first.dueDate as string, 1).replaceAll('-', '')}`,
    );
    expect(ics).toContain('SEQUENCE:0');
    expect(ics).toContain('STATUS:CONFIRMED');
    expect(ics.endsWith('\r\n')).toBe(true);
    expect(ics.replaceAll('\r\n', '')).not.toContain('\n');
    expect(ics.replaceAll('\r\n', '')).not.toContain('\r');
  });

  it('renders a max-date 9999-12-31 all-day deadline without overflowing exclusive DTEND', () => {
    const ics = buildIcsCalendar(
      [milestoneToCalendarEvent({ label: 'Last representable day', dueDate: '9999-12-31' }, { uid: 'max@test' })],
      { nowUtcMs: NOW },
    );
    expect(ics).toContain('DTSTART;VALUE=DATE:99991231');
    expect(ics).not.toContain('DTEND;VALUE=DATE:10000');
    const parsed = parseIcsCalendar(ics);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].time).toEqual({ kind: 'all-day', date: '9999-12-31' });
  });

  it('builds timed live sessions in UTC and round-trips them', () => {
    const start = Date.UTC(2026, 2, 8, 15, 0, 0);
    const end = Date.UTC(2026, 2, 8, 16, 0, 0);
    const ics = buildIcsCalendar(
      [
        liveSessionToCalendarEvent({
          uid: 'session-1@circles.test',
          title: 'Sunday discussion',
          scopeLabel: 'Chapters 3-4',
          startUtcMs: start,
          endUtcMs: end,
        }),
      ],
      { nowUtcMs: NOW },
    );
    expect(ics).toContain('DTSTART:20260308T150000Z');
    expect(ics).toContain('DTEND:20260308T160000Z');
    const parsed = parseIcsCalendar(ics);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].time).toEqual({ kind: 'timed', startUtcMs: start, endUtcMs: end });
    expect(parsed[0].description).toBe('Chapters 3-4');
    expect(parsed[0].dtstampUtcMs).toBe(NOW);
  });

  it('escapes TEXT specials and parses them back', () => {
    const summary = 'Meet, read; discuss \\ Chapter 3\nBring notes';
    expect(escapeIcsText(summary)).toBe('Meet\\, read\\; discuss \\\\ Chapter 3\\nBring notes');
    expect(unescapeIcsText(escapeIcsText(summary))).toBe(summary);
    const ics = buildIcsCalendar(
      [{ uid: 'esc@test', summary, time: { kind: 'all-day', date: '2026-02-01' } }],
      { nowUtcMs: NOW },
    );
    expect(parseIcsCalendar(ics)[0].summary).toBe(summary);
  });

  it('folds long Unicode lines to at most 75 octets without splitting characters', () => {
    const summary = `${'x'.repeat(120)}${'é'.repeat(30)}${'📚'.repeat(10)}`;
    const ics = buildIcsCalendar(
      [{ uid: 'long@test', summary, time: { kind: 'timed', startUtcMs: NOW, endUtcMs: NOW + 3_600_000 } }],
      { nowUtcMs: NOW },
    );
    for (const line of ics.split('\r\n')) {
      expect(byteLength(line)).toBeLessThanOrEqual(75);
    }
    expect(parseIcsCalendar(ics)[0].summary).toBe(summary);
    expect(foldIcsLine('short')).toBe('short');
  });

  it('is deterministic given inputs and now', () => {
    const events: CalendarEventInput[] = [
      { uid: 'a@test', summary: 'A', time: { kind: 'all-day', date: '2026-02-01' } },
    ];
    expect(buildIcsCalendar(events, { nowUtcMs: NOW })).toBe(
      buildIcsCalendar(events, { nowUtcMs: NOW }),
    );
  });

  it('rejects duplicate UIDs and malformed text', () => {
    const event: CalendarEventInput = {
      uid: 'dup@test',
      summary: 'One',
      time: { kind: 'all-day', date: '2026-02-01' },
    };
    expect(() => buildIcsCalendar([event, event], { nowUtcMs: NOW })).toThrow(/Duplicate/);
    expect(() => parseIcsCalendar('not a calendar')).toThrow(Error);
    expect(() =>
      buildIcsCalendar(
        [{ uid: 'bad@test', summary: 'Bad', time: { kind: 'timed', startUtcMs: NOW, endUtcMs: NOW } }],
        { nowUtcMs: NOW },
      ),
    ).toThrow(RangeError);
  });
});

describe('prodId escaping and conservative parsing', () => {
  it('escapes PRODID text', () => {
    const ics = buildIcsCalendar([], {
      nowUtcMs: NOW,
      prodId: 'My App, Inc; v1\n2',
    });
    expect(ics).toContain('PRODID:My App\\, Inc\\; v1\\n2');
  });

  it('parser rejects duplicate UIDs', () => {
    const block = [
      'BEGIN:VEVENT',
      'UID:dup@test',
      'DTSTAMP:20260101T120000Z',
      'DTSTART;VALUE=DATE:20260201',
      'DTEND;VALUE=DATE:20260202',
      'SUMMARY:One',
      'SEQUENCE:0',
      'STATUS:CONFIRMED',
      'END:VEVENT',
    ].join('\r\n');
    const dupUid = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Marge//Circles//EN', block, block, 'END:VCALENDAR'].join(
      '\r\n',
    ) + '\r\n';
    expect(() => parseIcsCalendar(dupUid)).toThrow(/Duplicate UID/);
  });

  it('parser rejects duplicate properties within an event', () => {
    const block = [
      'BEGIN:VEVENT',
      'UID:dup-prop@test',
      'DTSTAMP:20260101T120000Z',
      'DTSTART;VALUE=DATE:20260201',
      'DTEND;VALUE=DATE:20260202',
      'SUMMARY:One',
      'SUMMARY:Two',
      'SEQUENCE:0',
      'STATUS:CONFIRMED',
      'END:VEVENT',
    ].join('\r\n');
    const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Marge//Circles//EN', block, 'END:VCALENDAR'].join(
      '\r\n',
    ) + '\r\n';
    expect(() => parseIcsCalendar(ics)).toThrow(/Duplicate iCalendar property SUMMARY/);
  });
});
describe('reschedule and cancel', () => {
  function sampleEvent(): CalendarEvent {
    const ics = buildIcsCalendar(
      [
        {
          uid: 'evt@test',
          summary: 'Live session',
          time: { kind: 'timed', startUtcMs: Date.UTC(2026, 0, 8, 15), endUtcMs: Date.UTC(2026, 0, 8, 16) },
        },
      ],
      { nowUtcMs: NOW },
    );
    return parseIcsCalendar(ics)[0];
  }

  it('reschedule keeps UID and increments SEQUENCE', () => {
    const event = sampleEvent();
    const moved = rescheduleCalendarEvent(
      event,
      { kind: 'timed', startUtcMs: Date.UTC(2026, 0, 9, 15), endUtcMs: Date.UTC(2026, 0, 9, 16) },
      { nowUtcMs: NOW + 1000 },
    );
    expect(moved.uid).toBe(event.uid);
    expect(moved.sequence).toBe(event.sequence + 1);
    expect(moved.dtstampUtcMs).toBe(NOW + 1000);
    const ics = buildIcsCalendar([moved], { nowUtcMs: moved.dtstampUtcMs });
    expect(ics).toContain('SEQUENCE:1');
    expect(parseIcsCalendar(ics)[0].time).toEqual(moved.time);
  });

  it('cancel marks STATUS:CANCELLED; withoutCancelled removes it', () => {
    const event = sampleEvent();
    const cancelled = cancelCalendarEvent(event, { nowUtcMs: NOW + 2000 });
    expect(cancelled.uid).toBe(event.uid);
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.sequence).toBe(1);
    expect(withoutCancelled([event, cancelled])).toEqual([event]);
    const ics = buildIcsCalendar([cancelled], { nowUtcMs: NOW + 2000 });
    expect(ics).toContain('STATUS:CANCELLED');
    expect(parseIcsCalendar(ics)[0].status).toBe('CANCELLED');
  });
});

const textFragmentArb = fc.constantFrom(
  'a', 'B', ' ', 'é', '📚', ',', ';', '\\', '—', 'Chapter 3', '\n', '2026',
);
const textArb = fc
  .array(textFragmentArb, { minLength: 1, maxLength: 40 })
  .map((parts) => parts.join(''))
  .filter((s) => s.trim() !== '');

const eventSpecArb = fc.record({
  summary: textArb,
  description: fc.option(textArb, { nil: undefined }),
  allDayOffset: fc.integer({ min: 0, max: 1200 }),
  timedOffsetMinutes: fc.integer({ min: 0, max: 500000 }),
  durationMinutes: fc.integer({ min: 1, max: 600 }),
  sequence: fc.integer({ min: 0, max: 9 }),
  status: fc.constantFrom(undefined, 'CONFIRMED', 'TENTATIVE', 'CANCELLED') as fc.Arbitrary<
    CalendarEventInput['status']
  >,
});

describe('iCalendar round-trip property', () => {
  it('generated calendars parse back to the same events and instants', () => {
    fc.assert(
      fc.property(fc.array(eventSpecArb, { minLength: 1, maxLength: 4 }), (specs) => {
        const inputs: CalendarEventInput[] = specs.map((spec, i) => ({
          uid: `evt-${i}@circles.test`,
          summary: spec.summary,
          ...(spec.description !== undefined ? { description: spec.description } : {}),
          time:
            i % 2 === 0
              ? { kind: 'all-day', date: addDaysCivil('2026-01-01', spec.allDayOffset) }
              : {
                  kind: 'timed' as const,
                  startUtcMs: NOW + spec.timedOffsetMinutes * 60_000,
                  endUtcMs: NOW + (spec.timedOffsetMinutes + spec.durationMinutes) * 60_000,
                },
          sequence: spec.sequence,
          ...(spec.status !== undefined ? { status: spec.status } : {}),
        }));
        const ics = buildIcsCalendar(inputs, { nowUtcMs: NOW });
        for (const line of ics.split('\r\n')) {
          expect(byteLength(line)).toBeLessThanOrEqual(75);
        }
        expect(buildIcsCalendar(inputs, { nowUtcMs: NOW })).toBe(ics);
        const parsed = parseIcsCalendar(ics);
        const expected: CalendarEvent[] = inputs.map((input) => ({
          uid: input.uid as string,
          summary: input.summary,
          ...(input.description !== undefined ? { description: input.description } : {}),
          time: input.time,
          sequence: input.sequence ?? 0,
          status: input.status ?? 'CONFIRMED',
          dtstampUtcMs: NOW,
        }));
        expect(parsed).toEqual(expected);
      }),
      PBT_OPTIONS,
    );
  });
});