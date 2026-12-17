import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { PBT_OPTIONS } from '../../test/pbt';
import {
  RESURFACE_CONFIG,
  RESURFACE_PUSH_PAYLOAD,
  addCivilDays,
  buildResurfacePushPayload,
  civilFromEpochMs,
  computeResurfaceWeight,
  createMulberry32,
  currentSlotId,
  epochMsFromCivil,
  isResurfaceEligible,
  isResurfaceSlotDue,
  isWithinQuietHours,
  mergeResurfaceHistoryEntry,
  nextSlotId,
  normalizeCivilDateTime,
  normalizeResurfaceHistory,
  weekdayForCivilDate,
  pruneHistory,
  resolveResurfacePreferences,
  selectResurfaceItems,
  type ResurfaceHistoryEntry,
  type ResurfacePreferences,
} from './resurface';
import type { RecallItem } from './types';

const NOW = epochMsFromCivil({ year: 2026, month: 12, day: 17, hour: 10, minute: 0 }, 0);
const DAY_MS = 24 * 60 * 60 * 1000;
const DAILY: ResurfacePreferences = { enabled: true, cadence: 'daily' };

function makeItem(id: string, overrides: Partial<RecallItem> = {}): RecallItem {
  return { id, kind: 'highlight', text: `saved words for ${id}`, createdAt: NOW - 30 * DAY_MS, ...overrides };
}

function select(
  items: readonly RecallItem[],
  overrides: Partial<Parameters<typeof selectResurfaceItems>[1]> = {},
): RecallItem[] {
  return selectResurfaceItems(items, {
    prefs: DAILY,
    now: NOW,
    slotId: 'daily:2026-12-17T09:00',
    seed: 42,
    limit: 3,
    ...overrides,
  });
}

describe('civil time helpers', () => {
  it('round-trips epoch <-> civil at any injected offset without host timezone', () => {
    fc.assert(
      fc.property(
        fc
          .integer({ min: Date.UTC(2000, 0, 1) / 1000, max: Date.UTC(2035, 11, 31) / 1000 })
          .map((seconds) => seconds * 1000),
        fc.constantFrom(-720, -300, 0, 330, 345, 570, 840),
        (epochMs, offset) => {
          expect(epochMsFromCivil(civilFromEpochMs(epochMs, offset), offset)).toBe(epochMs);
        },
      ),
      PBT_OPTIONS,
    );
  });

  it('computes known weekdays purely from the date', () => {
    const at = (year: number, month: number, day: number) =>
      civilFromEpochMs(epochMsFromCivil({ year, month, day, hour: 12 }, 0), 0).weekday;
    expect(at(1970, 1, 1)).toBe(4); // Thursday
    expect(at(2024, 2, 29)).toBe(4); // Thursday (leap day)
    expect(at(2026, 12, 17)).toBe(4); // Thursday
    expect(at(2026, 12, 20)).toBe(0); // Sunday
  });

  it('adds civil days across month, year, and leap boundaries', () => {
    expect(addCivilDays({ year: 2024, month: 2, day: 28 }, 1)).toEqual({ year: 2024, month: 2, day: 29 });
    expect(addCivilDays({ year: 2024, month: 2, day: 29 }, 1)).toEqual({ year: 2024, month: 3, day: 1 });
    expect(addCivilDays({ year: 2026, month: 12, day: 31 }, 1)).toEqual({ year: 2027, month: 1, day: 1 });
    expect(addCivilDays({ year: 2026, month: 1, day: 1 }, -1)).toEqual({ year: 2025, month: 12, day: 31 });
  });
});

describe('quiet hours', () => {
  const quiet: ResurfacePreferences = {
    enabled: true,
    cadence: 'daily',
    quietHours: { startMinute: 22 * 60, endMinute: 7 * 60 },
  };

  it('wraps midnight with [start, end) semantics', () => {
    const at = (hour: number, minute = 0) =>
      epochMsFromCivil({ year: 2026, month: 12, day: 17, hour, minute }, 0);
    expect(isWithinQuietHours(at(21, 59), quiet)).toBe(false);
    expect(isWithinQuietHours(at(22, 0), quiet)).toBe(true);
    expect(isWithinQuietHours(at(23, 30), quiet)).toBe(true);
    expect(isWithinQuietHours(at(0, 0), quiet)).toBe(true);
    expect(isWithinQuietHours(at(6, 59), quiet)).toBe(true);
    expect(isWithinQuietHours(at(7, 0), quiet)).toBe(false);
    expect(isWithinQuietHours(at(12, 0), quiet)).toBe(false);
  });

  it('supports non-wrapping windows and treats start==end as no window', () => {
    const lunch: ResurfacePreferences = {
      enabled: true,
      cadence: 'daily',
      quietHours: { startMinute: 12 * 60, endMinute: 13 * 60 },
    };
    const at = (hour: number) => epochMsFromCivil({ year: 2026, month: 12, day: 17, hour }, 0);
    expect(isWithinQuietHours(at(12), lunch)).toBe(true);
    expect(isWithinQuietHours(at(13), lunch)).toBe(false);
    const empty: ResurfacePreferences = {
      enabled: true,
      cadence: 'daily',
      quietHours: { startMinute: 600, endMinute: 600 },
    };
    expect(isWithinQuietHours(at(10), empty)).toBe(false);
    expect(isWithinQuietHours(at(10), DAILY)).toBe(false);
  });

  it('matches an independent interval reference for arbitrary windows', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1439 }),
        fc.integer({ min: 0, max: 1439 }),
        fc.integer({ min: 0, max: 1439 }),
        (start, end, minute) => {
          const prefs: ResurfacePreferences = {
            enabled: true,
            cadence: 'daily',
            quietHours: { startMinute: start, endMinute: end },
          };
          const expected =
            start === end
              ? false
              : start < end
                ? minute >= start && minute < end
                : minute >= start || minute < end;
          expect(isWithinQuietHours({ year: 2026, month: 12, day: 17, hour: Math.floor(minute / 60), minute: minute % 60, second: 0, weekday: 4 }, prefs)).toBe(expected);
        },
      ),
      PBT_OPTIONS,
    );
  });
});

describe('slot identity and due-ness', () => {
  it('formats slot ids and rolls daily slots at the slot minute', () => {
    const before = epochMsFromCivil({ year: 2026, month: 12, day: 17, hour: 8, minute: 59 }, 0);
    const atSlot = epochMsFromCivil({ year: 2026, month: 12, day: 17, hour: 9, minute: 0 }, 0);
    expect(currentSlotId(before, DAILY)).toBe('daily:2026-12-16T09:00');
    expect(currentSlotId(atSlot, DAILY)).toBe('daily:2026-12-17T09:00');
    expect(nextSlotId(before, DAILY)).toBe('daily:2026-12-17T09:00');
    expect(nextSlotId(atSlot, DAILY)).toBe('daily:2026-12-18T09:00');
  });

  it('schedules weekly slots on the configured civil weekday', () => {
    const weekly: ResurfacePreferences = { enabled: true, cadence: 'weekly', weekday: 1, slotTimeMinutes: 600 };
    // Wed 2026-12-16 12:00 UTC: most recent Monday slot was 2026-12-14 10:00.
    const wednesday = epochMsFromCivil({ year: 2026, month: 12, day: 16, hour: 12 }, 0);
    expect(currentSlotId(wednesday, weekly)).toBe('weekly:2026-12-14T10:00');
    expect(nextSlotId(wednesday, weekly)).toBe('weekly:2026-12-21T10:00');
    const mondayBefore = epochMsFromCivil({ year: 2026, month: 12, day: 21, hour: 9 }, 0);
    expect(nextSlotId(mondayBefore, weekly)).toBe('weekly:2026-12-21T10:00');
    expect(currentSlotId(mondayBefore, weekly)).toBe('weekly:2026-12-14T10:00');
  });

  it('is due only after the slot minute, once per slot, and can catch up', () => {
    const done = { slotId: 'daily:2026-12-16T09:00', runAtMs: epochMsFromCivil({ year: 2026, month: 12, day: 16, hour: 9, minute: 5 }, 0) };
    const beforeSlot = epochMsFromCivil({ year: 2026, month: 12, day: 17, hour: 8, minute: 59 }, 0);
    const atSlot = epochMsFromCivil({ year: 2026, month: 12, day: 17, hour: 9, minute: 0 }, 0);
    expect(isResurfaceSlotDue(DAILY, done, beforeSlot)).toBe(false);
    expect(isResurfaceSlotDue(DAILY, done, atSlot)).toBe(true);
    // Already ran today's slot: not due again (idempotent retry guard).
    expect(isResurfaceSlotDue(DAILY, { slotId: 'daily:2026-12-17T09:00', runAtMs: atSlot }, atSlot)).toBe(false);
    // Never ran: due at/after the slot, not before today's first slot rolls over from yesterday's.
    expect(isResurfaceSlotDue(DAILY, null, atSlot)).toBe(true);
    // Disabled preferences are never due.
    expect(isResurfaceSlotDue({ enabled: false, cadence: 'daily' }, null, atSlot)).toBe(false);
    // Bare epoch lastRun works: yesterday morning's run does not block today.
    expect(isResurfaceSlotDue(DAILY, done.runAtMs, atSlot)).toBe(true);
    expect(isResurfaceSlotDue(DAILY, done.runAtMs, beforeSlot)).toBe(false);
  });

  it('defers a quiet-hours slot to the first non-quiet check instead of skipping it', () => {
    const prefs: ResurfacePreferences = {
      enabled: true,
      cadence: 'daily',
      slotTimeMinutes: 6 * 60,
      quietHours: { startMinute: 22 * 60, endMinute: 7 * 60 },
    };
    const last = { slotId: 'daily:2026-12-16T06:00', runAtMs: epochMsFromCivil({ year: 2026, month: 12, day: 16, hour: 6, minute: 1 }, 0) };
    const inQuiet = epochMsFromCivil({ year: 2026, month: 12, day: 17, hour: 6, minute: 30 }, 0);
    const quietEnds = epochMsFromCivil({ year: 2026, month: 12, day: 17, hour: 7, minute: 0 }, 0);
    expect(isResurfaceSlotDue(prefs, last, inQuiet)).toBe(false);
    expect(isResurfaceSlotDue(prefs, last, quietEnds)).toBe(true);
  });

  it('stays correct across DST offset changes (spring forward and fall back, US 2026)', () => {
    // Spring forward: Sun 2026-03-08, offset -300 (EST) -> -240 (EDT).
    const before = epochMsFromCivil({ year: 2026, month: 3, day: 8, hour: 8, minute: 59 }, -240);
    const atSlot = epochMsFromCivil({ year: 2026, month: 3, day: 8, hour: 9, minute: 0 }, -240);
    const lastSpring = { slotId: 'daily:2026-03-07T09:00', runAtMs: epochMsFromCivil({ year: 2026, month: 3, day: 7, hour: 9, minute: 2 }, -300) };
    expect(currentSlotId(atSlot, DAILY, -240)).toBe('daily:2026-03-08T09:00');
    expect(isResurfaceSlotDue(DAILY, lastSpring, before, -240)).toBe(false);
    expect(isResurfaceSlotDue(DAILY, lastSpring, atSlot, -240)).toBe(true);

    // Fall back: Sun 2026-11-01, offset -240 (EDT) -> -300 (EST).
    const fallAtSlot = epochMsFromCivil({ year: 2026, month: 11, day: 1, hour: 9, minute: 0 }, -300);
    const lastFall = { slotId: 'daily:2026-10-31T09:00', runAtMs: epochMsFromCivil({ year: 2026, month: 10, day: 31, hour: 9, minute: 2 }, -240) };
    expect(currentSlotId(fallAtSlot, DAILY, -300)).toBe('daily:2026-11-01T09:00');
    expect(isResurfaceSlotDue(DAILY, lastFall, fallAtSlot, -300)).toBe(true);
    expect(isResurfaceSlotDue(DAILY, { slotId: 'daily:2026-11-01T09:00', runAtMs: fallAtSlot }, fallAtSlot, -300)).toBe(false);
  });
});

  it('rejects non-finite slot instants instead of minting NaN slot ids', () => {
    const quiet: ResurfacePreferences = {
      enabled: true,
      cadence: 'daily',
      quietHours: { startMinute: 22 * 60, endMinute: 7 * 60 },
    };
    expect(isResurfaceSlotDue(DAILY, null, Number.NaN)).toBe(false);
    expect(isResurfaceSlotDue(DAILY, null, Number.POSITIVE_INFINITY)).toBe(false);
    expect(isResurfaceSlotDue(DAILY, null, NOW, Number.NaN)).toBe(false);
    expect(() => currentSlotId(Number.NaN, DAILY)).toThrow(RangeError);
    expect(() => nextSlotId(Number.POSITIVE_INFINITY, DAILY)).toThrow(RangeError);
    expect(() => currentSlotId(NOW, DAILY, Number.NaN)).toThrow(RangeError);
    expect(isWithinQuietHours(Number.NaN, quiet)).toBe(false);
    expect(isWithinQuietHours(Number.POSITIVE_INFINITY, quiet)).toBe(false);
  });

  it('derives weekday from the civil date; a hand-built wrong weekday is ignored', () => {
    expect(weekdayForCivilDate({ year: 2026, month: 12, day: 17 })).toBe(4); // Thursday
    expect(weekdayForCivilDate({ year: 1970, month: 1, day: 1 })).toBe(4); // Thursday
    const wrongWeekday = {
      year: 2026,
      month: 12,
      day: 17,
      hour: 23,
      minute: 0,
      second: 0,
      weekday: 0, // says Sunday; 2026-12-17 is a Thursday
    };
    expect(normalizeCivilDateTime(wrongWeekday).weekday).toBe(4);
    const quiet: ResurfacePreferences = {
      enabled: true,
      cadence: 'daily',
      quietHours: { startMinute: 22 * 60, endMinute: 7 * 60 },
    };
    // 23:00 is inside the 22:00-07:00 window regardless of the weekday field.
    expect(isWithinQuietHours(wrongWeekday, quiet)).toBe(true);
  });

describe('eligibility', () => {
  const prefs = resolveResurfacePreferences(DAILY);

  it('excludes deleted, tombstoned, hidden, blank, and other owners items', () => {
    const opts = { now: NOW, prefs, currentUserId: 'me' };
    expect(isResurfaceEligible(makeItem('own'), opts)).toBe(true);
    expect(isResurfaceEligible(makeItem('no-owner'), opts)).toBe(true);
    expect(isResurfaceEligible(makeItem('theirs', { ownerId: 'someone-else' }), opts)).toBe(false);
    expect(isResurfaceEligible(makeItem('mine', { ownerId: 'me' }), opts)).toBe(true);
    expect(isResurfaceEligible(makeItem('del', { deleted: true }), opts)).toBe(false);
    expect(isResurfaceEligible(makeItem('tomb', { tombstoned: true }), opts)).toBe(false);
    expect(isResurfaceEligible(makeItem('hid', { visibility: 'hidden' }), opts)).toBe(false);
    expect(isResurfaceEligible(makeItem('blank', { text: '  ' }), opts)).toBe(false);
  });

  it('excludes companion items unless opted in', () => {
    const item = makeItem('companion', { companion: true });
    expect(isResurfaceEligible(item, { now: NOW, prefs })).toBe(false);
    const optedIn = resolveResurfacePreferences({ ...DAILY, includeCompanion: true });
    expect(isResurfaceEligible(item, { now: NOW, prefs: optedIn })).toBe(true);
  });

  it('enforces dismissal (permanent), snooze (until), and cooldown (boundary-inclusive)', () => {
    const item = makeItem('x');
    const withHistory = (entry: ResurfaceHistoryEntry) => ({ now: NOW, prefs, history: [entry] });
    expect(isResurfaceEligible(item, withHistory({ itemId: 'x', dismissedAt: NOW - 365 * DAY_MS }))).toBe(false);
    expect(isResurfaceEligible(item, withHistory({ itemId: 'x', snoozedUntil: NOW + 1000 }))).toBe(false);
    expect(isResurfaceEligible(item, withHistory({ itemId: 'x', snoozedUntil: NOW }))).toBe(true);
    const cooldown = RESURFACE_CONFIG.defaultCooldownMs;
    expect(isResurfaceEligible(item, withHistory({ itemId: 'x', lastSeenAt: NOW - cooldown + 1 }))).toBe(false);
    expect(isResurfaceEligible(item, withHistory({ itemId: 'x', lastSeenAt: NOW - cooldown }))).toBe(true);
    // Clock-skew future sightings are inside cooldown, hence ineligible.
    expect(isResurfaceEligible(item, withHistory({ itemId: 'x', lastSeenAt: NOW + 60_000 }))).toBe(false);
  });
});

describe('selection', () => {
  it('returns [] when disabled, when the pool is empty, and for limit 0', () => {
    const items = [makeItem('a')];
    expect(select(items, { prefs: { enabled: false, cadence: 'daily' } })).toEqual([]);
    expect(select([])).toEqual([]);
    expect(select(items, { limit: 0 })).toEqual([]);
  });

  it('weights unseen and older items higher, with a bounded 4x ratio', () => {
    const unseenNew = makeItem('n', { createdAt: NOW });
    const unseenOld = makeItem('o', { createdAt: NOW - 365 * DAY_MS });
    const seenOld = makeItem('s', { createdAt: NOW - 365 * DAY_MS });
    const seenEntry: ResurfaceHistoryEntry = { itemId: 's', lastSeenAt: NOW - 30 * DAY_MS };
    expect(computeResurfaceWeight(unseenOld, undefined, NOW)).toBeCloseTo(4, 10);
    expect(computeResurfaceWeight(unseenNew, undefined, NOW)).toBeCloseTo(2, 10);
    expect(computeResurfaceWeight(seenOld, seenEntry, NOW)).toBeCloseTo(2, 10);
    expect(computeResurfaceWeight(unseenOld, undefined, NOW) / computeResurfaceWeight(unseenNew, undefined, NOW)).toBeLessThanOrEqual(4);
  });

  it('prefers older unseen items in aggregate without ever starving new ones', () => {
    const oldItem = makeItem('old', { createdAt: NOW - 365 * DAY_MS });
    const newItem = makeItem('new', { createdAt: NOW });
    const pool = [oldItem, newItem];
    let oldWins = 0;
    let newWins = 0;
    for (let seed = 0; seed < 200; seed++) {
      const [top] = select(pool, { seed, limit: 1 });
      if (top.id === 'old') oldWins++;
      else newWins++;
    }
    expect(oldWins).toBeGreaterThan(newWins);
    expect(newWins).toBeGreaterThan(10);
  });

  it('merges duplicate history entries canonically regardless of order', () => {
    const dismissed: ResurfaceHistoryEntry = { itemId: 'x', dismissedAt: NOW - 10 * DAY_MS };
    const bare: ResurfaceHistoryEntry = { itemId: 'x' };
    for (const order of [
      [dismissed, bare],
      [bare, dismissed],
    ]) {
      expect(normalizeResurfaceHistory(order).get('x')?.dismissedAt).toBe(NOW - 10 * DAY_MS);
      expect(select([makeItem('x')], { history: order })).toEqual([]);
    }
    const entries: ResurfaceHistoryEntry[] = [
      {
        itemId: 'y',
        lastSeenAt: NOW - 30 * DAY_MS,
        snoozedUntil: NOW - 5 * DAY_MS,
        seenCount: 2,
      },
      {
        itemId: 'y',
        lastSeenAt: NOW - 1 * DAY_MS,
        snoozedUntil: NOW + 5 * DAY_MS,
        seenCount: 5,
        dismissedAt: NOW - 2 * DAY_MS,
      },
    ];
    const forward = normalizeResurfaceHistory(entries).get('y');
    const reversed = normalizeResurfaceHistory([...entries].reverse()).get('y');
    expect(forward).toEqual(reversed);
    expect(forward).toEqual({
      itemId: 'y',
      lastSeenAt: NOW - 1 * DAY_MS,
      dismissedAt: NOW - 2 * DAY_MS,
      snoozedUntil: NOW + 5 * DAY_MS,
      seenCount: 5,
    });
    expect(mergeResurfaceHistoryEntry(entries[0], entries[1])).toEqual(forward);
    // Non-finite fields are dropped, not merged into NaN-poisoned entries.
    const nanEntry = normalizeResurfaceHistory([
      { itemId: 'z', lastSeenAt: Number.NaN, dismissedAt: Number.POSITIVE_INFINITY },
    ]).get('z');
    expect(nanEntry).toEqual({ itemId: 'z' });
  });

  it('never resurrects an id with a suppressed duplicate copy (both orders)', () => {
    const live = makeItem('dup');
    const variants: RecallItem[] = [
      makeItem('dup', { tombstoned: true }),
      makeItem('dup', { deleted: true }),
      makeItem('dup', { visibility: 'hidden' }),
    ];
    for (const suppressed of variants) {
      expect(select([live, suppressed], { limit: 10 }).map((i) => i.id)).toEqual([]);
      expect(select([suppressed, live], { limit: 10 }).map((i) => i.id)).toEqual([]);
    }
  });

  it('preserves hostile ids through selection and prune record output', () => {
    const hostile = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
    const items = hostile.map((id) => makeItem(id));
    const chosen = select(items, { limit: 10 }).map((i) => i.id).sort();
    expect(chosen).toEqual([...hostile].sort());

    const dismissedHostile: ResurfaceHistoryEntry[] = [
      { itemId: '__proto__', dismissedAt: NOW - DAY_MS },
    ];
    expect(select(items, { history: dismissedHostile, limit: 10 }).map((i) => i.id)).not.toContain(
      '__proto__',
    );

    const recordIn = Object.create(null) as Record<string, ResurfaceHistoryEntry>;
    recordIn['__proto__'] = { itemId: '__proto__', lastSeenAt: NOW - DAY_MS };
    recordIn['plain'] = { itemId: 'plain', lastSeenAt: NOW - DAY_MS };
    const pruned = pruneHistory(recordIn, { now: NOW, maxEntries: 10 });
    expect(Object.keys(pruned).sort()).toEqual(['__proto__', 'plain']);
    expect(pruned['__proto__'].itemId).toBe('__proto__');
    expect(Object.getPrototypeOf(pruned)).toBeNull();
  });

  it('is deterministic for the same seed/slot and rotates with the slot', () => {
    const items = ['a', 'b', 'c', 'd', 'e'].map((id) => makeItem(id));
    const first = select(items).map((i) => i.id);
    expect(select(items).map((i) => i.id)).toEqual(first);
    expect(select([...items].reverse()).map((i) => i.id)).toEqual(first);
    // A retry of the same slot after recording history excludes the seen
    // picks via cooldown — the reason callers key runs by slot id.
    const history: ResurfaceHistoryEntry[] = first.map((itemId) => ({ itemId, lastSeenAt: NOW }));
    const retry = select(items, { history });
    expect(retry.map((i) => i.id).some((id) => first.includes(id))).toBe(false);
  });
});

describe('push payload', () => {
  it('contains only generic static text — never item or book content', () => {
    const secretItem = makeItem('SECRET-ITEM-ID', {
      text: 'SECRET-ITEM-TEXT-XYZ',
      bookTitle: 'SECRET-BOOK-TITLE',
      chapter: 'SECRET-CHAPTER',
    });
    void secretItem;
    const payload = buildResurfacePushPayload();
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('SECRET-ITEM-ID');
    expect(serialized).not.toContain('SECRET-ITEM-TEXT-XYZ');
    expect(serialized).not.toContain('SECRET-BOOK-TITLE');
    expect(payload).toEqual({
      title: RESURFACE_PUSH_PAYLOAD.title,
      body: RESURFACE_PUSH_PAYLOAD.body,
      tag: 'marge-resurface',
      data: { type: 'resurface' },
    });
    // Fresh object each call: mutating one payload cannot poison the next.
    payload.title = 'mutated';
    expect(buildResurfacePushPayload().title).toBe(RESURFACE_PUSH_PAYLOAD.title);
  });
});

describe('pruneHistory', () => {
  it('drops aged-out entries, bounds size by recency, and preserves shape', () => {
    const history: Record<string, ResurfaceHistoryEntry> = {
      fresh: { itemId: 'fresh', lastSeenAt: NOW - DAY_MS },
      ancient: { itemId: 'ancient', lastSeenAt: NOW - 400 * DAY_MS },
      mid1: { itemId: 'mid1', lastSeenAt: NOW - 10 * DAY_MS },
      mid2: { itemId: 'mid2', lastSeenAt: NOW - 20 * DAY_MS },
    };
    const pruned = pruneHistory(history, { now: NOW, maxEntries: 2 });
    expect(Object.keys(pruned).sort()).toEqual(['fresh', 'mid1']);
    const asArray = pruneHistory(Object.values(history), { now: NOW, maxEntries: 10 });
    expect(Array.isArray(asArray)).toBe(true);
    expect(asArray.map((e) => e.itemId)).toEqual(['fresh', 'mid1', 'mid2']);
    // Input untouched.
    expect(Object.keys(history)).toHaveLength(4);
  });
});

describe('createMulberry32', () => {
  it('is deterministic, in [0,1), and seed-sensitive', () => {
    const draw = (seed: number) => {
      const rng = createMulberry32(seed);
      return Array.from({ length: 5 }, () => rng());
    };
    expect(draw(7)).toEqual(draw(7));
    expect(draw(7)).not.toEqual(draw(8));
    expect(draw(0).every((v) => v >= 0 && v < 1)).toBe(true);
  });
});

// --- Property tests ---

const candidateArb = fc.record({
  text: fc.constantFrom('alpha words here', 'beta notes saved', '', '   '),
  deleted: fc.constantFrom(false, false, false, false, false, true),
  tombstoned: fc.constantFrom(false, false, false, false, false, false, true),
  visibility: fc.constantFrom(undefined, 'private', 'shared', 'hidden') as fc.Arbitrary<
    RecallItem['visibility'] | undefined
  >,
  companion: fc.boolean(),
  ownerId: fc.constantFrom(undefined, 'me', 'other') as fc.Arbitrary<string | undefined>,
  ageDays: fc.integer({ min: 0, max: 400 }),
});

const historySeedArb = fc.record({
  lastSeenAgoMs: fc.integer({ min: -DAY_MS, max: 40 * DAY_MS }),
  dismissed: fc.boolean(),
  snoozed: fc.constantFrom('none', 'past', 'future') as fc.Arbitrary<'none' | 'past' | 'future'>,
});

function shuffleWith<T>(arr: readonly T[], seed: number): T[] {
  const rng = createMulberry32(seed);
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

describe('resurface property tests', () => {
  it('only ever selects eligible, unique items within the limit', () => {
    fc.assert(
      fc.property(
        fc.array(candidateArb, { minLength: 0, maxLength: 10 }),
        fc.array(historySeedArb, { minLength: 10, maxLength: 10 }),
        fc.constantFrom(7 * DAY_MS, 0, 30 * DAY_MS),
        fc.boolean(),
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 1, max: 6 }),
        (partials, histSeeds, cooldownMs, includeCompanion, limit, seedExtra) => {
          const items: RecallItem[] = partials.map((p, i) => ({
            id: `cand-${i}`,
            kind: 'capture',
            text: p.text,
            deleted: p.deleted,
            tombstoned: p.tombstoned,
            visibility: p.visibility,
            companion: p.companion,
            ownerId: p.ownerId,
            createdAt: NOW - p.ageDays * DAY_MS,
          }));
          const history: ResurfaceHistoryEntry[] = histSeeds.map((h, i) => ({
            itemId: `cand-${i}`,
            lastSeenAt: NOW - h.lastSeenAgoMs,
            dismissedAt: h.dismissed ? NOW - 90 * DAY_MS : undefined,
            snoozedUntil: h.snoozed === 'past' ? NOW - 1000 : h.snoozed === 'future' ? NOW + 1000 : undefined,
          }));
          const prefs: ResurfacePreferences = {
            enabled: true,
            cadence: 'daily',
            cooldownMs,
            includeCompanion,
          };
          const chosen = select(items, {
            prefs,
            history,
            now: NOW,
            slotId: 'daily:2026-12-17T09:00',
            seed: seedExtra,
            limit,
            currentUserId: 'me',
          });
          expect(chosen.length).toBeLessThanOrEqual(limit);
          const ids = chosen.map((i) => i.id);
          expect(new Set(ids).size).toBe(ids.length);
          // Independent eligibility oracle, written from the spec.
          const histById = new Map(history.map((h) => [h.itemId, h]));
          for (const chosenItem of chosen) {
            expect(items).toContainEqual(chosenItem);
            expect(chosenItem.deleted).not.toBe(true);
            expect(chosenItem.tombstoned).not.toBe(true);
            expect(chosenItem.visibility).not.toBe('hidden');
            expect(chosenItem.text.trim()).not.toBe('');
            if (chosenItem.companion) expect(includeCompanion).toBe(true);
            if (chosenItem.ownerId !== undefined) expect(chosenItem.ownerId).toBe('me');
            const h = histById.get(chosenItem.id);
            if (h) {
              expect(h.dismissedAt).toBeUndefined();
              if (h.snoozedUntil !== undefined) expect(h.snoozedUntil).toBeLessThanOrEqual(NOW);
              if (h.lastSeenAt !== undefined) expect(NOW - h.lastSeenAt).toBeGreaterThanOrEqual(cooldownMs);
            }
          }
        },
      ),
      PBT_OPTIONS,
    );
  });

  it('is deterministic and independent of candidate/history permutation', () => {
    fc.assert(
      fc.property(
        fc.array(candidateArb, { minLength: 0, maxLength: 10 }),
        fc.array(historySeedArb, { minLength: 10, maxLength: 10 }),
        fc.integer({ min: 0, max: 100000 }),
        fc.integer({ min: 1, max: 6 }),
        (partials, histSeeds, shuffleSeed, limit) => {
          const items: RecallItem[] = partials.map((p, i) => ({
            id: `cand-${i}`,
            kind: 'note',
            text: p.text === '' ? 'fallback words' : p.text,
            deleted: p.deleted,
            companion: p.companion,
            createdAt: NOW - p.ageDays * DAY_MS,
          }));
          const history: ResurfaceHistoryEntry[] = histSeeds.map((h, i) => ({
            itemId: `cand-${i}`,
            lastSeenAt: NOW - h.lastSeenAgoMs,
            dismissedAt: h.dismissed ? NOW - 90 * DAY_MS : undefined,
          }));
          const options = {
            prefs: DAILY,
            now: NOW,
            slotId: 'daily:2026-12-17T09:00',
            seed: shuffleSeed,
            limit,
          };
          const base = selectResurfaceItems(items, { ...options, history }).map((i) => i.id);
          const repeat = selectResurfaceItems(items, { ...options, history }).map((i) => i.id);
          expect(repeat).toEqual(base);
          const shuffledItems = shuffleWith(items, shuffleSeed + 1);
          const shuffledHistory = shuffleWith(history, shuffleSeed + 2);
          const permuted = selectResurfaceItems(shuffledItems, { ...options, history: shuffledHistory }).map(
            (i) => i.id,
          );
          expect(permuted).toEqual(base);
        },
      ),
      PBT_OPTIONS,
    );
  });

  it('a slot already run is not due again; the next slot is (idempotency law)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2026, 11, 31) }),
        fc.constantFrom(-300, 0, 330),
        (epochMs, offset) => {
          const slot = currentSlotId(epochMs, DAILY, offset);
          expect(isResurfaceSlotDue(DAILY, { slotId: slot, runAtMs: epochMs }, epochMs, offset)).toBe(false);
          const next = nextSlotId(epochMs, DAILY, offset);
          expect(next).not.toBe(slot);
          // One civil day later the previous slot must be due even from a
          // bare epoch lastRun (same offset, so no DST ambiguity here).
          const tomorrow = epochMs + DAY_MS;
          expect(isResurfaceSlotDue(DAILY, epochMs, tomorrow, offset)).toBe(true);
        },
      ),
      PBT_OPTIONS,
    );
  });

  it('merges duplicate history entries canonically and permutation-independently', () => {
    const dupHistArb = fc.record({
      itemId: fc.constantFrom('hx', 'hy', 'hz'),
      lastSeenAt: fc.option(fc.integer({ min: NOW - 40 * DAY_MS, max: NOW + DAY_MS }), {
        nil: undefined,
      }),
      dismissedAt: fc.option(fc.integer({ min: NOW - 90 * DAY_MS, max: NOW }), {
        nil: undefined,
      }),
      snoozedUntil: fc.option(fc.integer({ min: NOW - DAY_MS, max: NOW + DAY_MS }), {
        nil: undefined,
      }),
      seenCount: fc.option(fc.integer({ min: 0, max: 9 }), { nil: undefined }),
    });
    fc.assert(
      fc.property(fc.array(dupHistArb, { minLength: 0, maxLength: 12 }), (entries) => {
        const merged = normalizeResurfaceHistory(entries);
        const shuffled = normalizeResurfaceHistory(shuffleWith(entries, 4242));
        const sortedValues = (m: Map<string, ResurfaceHistoryEntry>) =>
          Array.from(m.values()).sort((a, b) => (a.itemId < b.itemId ? -1 : 1));
        expect(sortedValues(shuffled)).toEqual(sortedValues(merged));
        // Independent oracle for the documented merge: earliest dismissal,
        // maxima for lastSeen/snooze/seenCount, per finite field present.
        for (const id of ['hx', 'hy', 'hz']) {
          const group = entries.filter((e) => e.itemId === id);
          const actual = merged.get(id);
          if (group.length === 0) {
            expect(actual).toBeUndefined();
            continue;
          }
          const expectedEntry: ResurfaceHistoryEntry = { itemId: id };
          const lasts = group.map((e) => e.lastSeenAt).filter((v): v is number => v !== undefined);
          if (lasts.length > 0) expectedEntry.lastSeenAt = Math.max(...lasts);
          const dismissed = group
            .map((e) => e.dismissedAt)
            .filter((v): v is number => v !== undefined);
          if (dismissed.length > 0) expectedEntry.dismissedAt = Math.min(...dismissed);
          const snoozes = group
            .map((e) => e.snoozedUntil)
            .filter((v): v is number => v !== undefined);
          if (snoozes.length > 0) expectedEntry.snoozedUntil = Math.max(...snoozes);
          const counts = group.map((e) => e.seenCount).filter((v): v is number => v !== undefined);
          if (counts.length > 0) expectedEntry.seenCount = Math.max(...counts);
          expect(actual).toEqual(expectedEntry);
        }
        // Selection with duplicated history is permutation-independent too.
        const candidates = ['hx', 'hy', 'hz'].map((id) => makeItem(id));
        const base = select(candidates, { history: entries, limit: 3 }).map((i) => i.id);
        const permuted = select(candidates, {
          history: shuffleWith(entries, 777),
          limit: 3,
        }).map((i) => i.id);
        expect(permuted).toEqual(base);
      }),
      PBT_OPTIONS,
    );
  });

  it('pruneHistory is bounded, deterministic, and keeps only input ids', () => {
    fc.assert(
      fc.property(
        fc.array(historySeedArb, { minLength: 0, maxLength: 30 }),
        fc.integer({ min: 0, max: 10 }),
        (seeds, maxEntries) => {
          const history: ResurfaceHistoryEntry[] = seeds.map((h, i) => ({
            itemId: `h-${i}`,
            lastSeenAt: NOW - h.lastSeenAgoMs,
            dismissedAt: h.dismissed ? NOW - 90 * DAY_MS : undefined,
            snoozedUntil: h.snoozed === 'future' ? NOW + 1000 : undefined,
          }));
          const once = pruneHistory(history, { now: NOW, maxEntries });
          const twice = pruneHistory(history, { now: NOW, maxEntries });
          expect(twice).toEqual(once);
          expect(once.length).toBeLessThanOrEqual(maxEntries);
          const inputIds = new Set(history.map((h) => h.itemId));
          for (const entry of once) expect(inputIds.has(entry.itemId)).toBe(true);
          const ids = once.map((e) => e.itemId);
          expect(ids).toEqual([...ids].sort());
        },
      ),
      PBT_OPTIONS,
    );
  });
});