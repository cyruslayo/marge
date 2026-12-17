import { describe, expect, it } from 'vitest';
import { buildResurfacePushPayload, selectResurfaceItems, isResurfaceSlotDue } from '../core/recall/resurface';
import type { RecallItem } from '../core/recall/types';
import {
  applyResurfaceAction,
  loadResurfaceState,
  loadSmartSearchPrefs,
  saveResurfaceState,
  saveSmartSearchPrefs,
  type KeyValueStorageLike,
} from './recallPrefs';

function memoryStorage(): KeyValueStorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
  };
}

function item(patch: Partial<RecallItem> = {}): RecallItem {
  return {
    id: 'item-1',
    kind: 'highlight',
    text: 'a saved passage about winter light',
    createdAt: 1_000_000,
    ...patch,
  };
}

const NOW = 1_750_000_000_000;

describe('recall prefs persistence', () => {
  it('defaults resurfacing OFF and smart search off', () => {
    const storage = memoryStorage();
    expect(loadResurfaceState(storage).prefs.enabled).toBe(false);
    expect(loadResurfaceState(storage).prefs.includeCompanion).toBe(false);
    expect(loadSmartSearchPrefs(storage).enabled).toBe(false);
  });

  it('round-trips prefs, history, seed and last run', () => {
    const storage = memoryStorage();
    const state = loadResurfaceState(storage);
    state.prefs = { ...state.prefs, enabled: true, cadence: 'weekly', weekday: 3, slotTimeMinutes: 480, includeCompanion: true, quietHours: { startMinute: 1320, endMinute: 420 } };
    state.history = [{ itemId: 'item-1', seenCount: 2, lastSeenAt: NOW }];
    state.lastRun = { slotId: 'daily:2025-01-01T09:00', runAtMs: NOW };
    expect(saveResurfaceState(state, storage)).toBe(true);
    const loaded = loadResurfaceState(storage);
    expect(loaded.seed).toBe(state.seed);
    expect(loaded.prefs).toMatchObject({ enabled: true, cadence: 'weekly', weekday: 3, slotTimeMinutes: 480, includeCompanion: true });
    expect(loaded.prefs.quietHours).toEqual({ startMinute: 1320, endMinute: 420 });
    expect(loaded.history).toEqual(state.history);
    expect(loaded.lastRun).toEqual(state.lastRun);

    saveSmartSearchPrefs({ enabled: true, consentedAt: NOW }, storage);
    expect(loadSmartSearchPrefs(storage)).toEqual({ enabled: true, consentedAt: NOW });
  });

  it('keeps a stable per-install seed across loads', () => {
    const storage = memoryStorage();
    const first = loadResurfaceState(storage);
    saveResurfaceState(first, storage);
    expect(loadResurfaceState(storage).seed).toBe(first.seed);
  });
});

describe('resurface history actions', () => {
  it('seen records lastSeenAt and count, dismiss is permanent, snooze is 7 days', () => {
    const seen = applyResurfaceAction([], 'item-1', 'seen', NOW);
    expect(seen[0]).toMatchObject({ itemId: 'item-1', lastSeenAt: NOW, seenCount: 1 });
    const seenTwice = applyResurfaceAction(seen, 'item-1', 'seen', NOW + 1000);
    expect(seenTwice[0]!.seenCount).toBe(2);

    const dismissed = applyResurfaceAction([], 'item-1', 'dismiss', NOW);
    expect(dismissed[0]!.dismissedAt).toBe(NOW);

    const snoozed = applyResurfaceAction([], 'item-1', 'snooze', NOW);
    expect(snoozed[0]!.snoozedUntil).toBe(NOW + 7 * 24 * 60 * 60 * 1000);
  });
});

describe('selection respects eligibility via core helpers', () => {
  const basePrefs = { enabled: true, cadence: 'daily' as const };

  it('excludes dismissed, snoozed and cooldown items; seen re-selection rotates', () => {
    const items = [item({ id: 'a' }), item({ id: 'b' }), item({ id: 'c' })];
    const history = applyResurfaceAction([], 'a', 'dismiss', NOW);
    const picked = selectResurfaceItems(items, { prefs: basePrefs, history, now: NOW, slotId: 'daily:x', seed: 7, limit: 3 });
    expect(picked.map((i) => i.id)).not.toContain('a');

    const snoozed = applyResurfaceAction([], 'b', 'snooze', NOW);
    const picked2 = selectResurfaceItems(items, { prefs: basePrefs, history: snoozed, now: NOW, slotId: 'daily:x', seed: 7, limit: 3 });
    expect(picked2.map((i) => i.id)).not.toContain('b');

    const seen = applyResurfaceAction([], 'c', 'seen', NOW);
    const picked3 = selectResurfaceItems(items, { prefs: basePrefs, history: seen, now: NOW, slotId: 'daily:x', seed: 7, limit: 3 });
    expect(picked3.map((i) => i.id)).not.toContain('c');
    // After cooldown passes the seen item is eligible again.
    const later = NOW + 8 * 24 * 60 * 60 * 1000;
    const picked4 = selectResurfaceItems(items, { prefs: basePrefs, history: seen, now: later, slotId: 'daily:y', seed: 7, limit: 3 });
    expect(picked4.map((i) => i.id)).toContain('c');
  });

  it('excludes companion items unless opted in', () => {
    const items = [item({ id: 'own' }), item({ id: 'companion-1', companion: true })];
    const without = selectResurfaceItems(items, { prefs: basePrefs, now: NOW, slotId: 's', seed: 1, limit: 3 });
    expect(without.map((i) => i.id)).toEqual(['own']);
    const withCompanion = selectResurfaceItems(items, {
      prefs: { ...basePrefs, includeCompanion: true },
      now: NOW, slotId: 's', seed: 1, limit: 3,
    });
    expect(withCompanion.map((i) => i.id).sort()).toEqual(['companion-1', 'own']);
  });

  it('returns nothing when disabled (manual “show now” re-enables for selection)', () => {
    const items = [item()];
    expect(selectResurfaceItems(items, { prefs: { enabled: false, cadence: 'daily' }, now: NOW, slotId: 's' })).toEqual([]);
    expect(selectResurfaceItems(items, { prefs: { enabled: true, cadence: 'daily' }, now: NOW, slotId: 's' })).toHaveLength(1);
  });

  it('quiet hours defer slot due-ness', () => {
    // 2025-06-15T02:00:00Z — inside a 22:00–07:00 UTC quiet window.
    const quietNow = Date.UTC(2025, 5, 15, 2, 0);
    const prefs = { enabled: true, cadence: 'daily' as const, slotTimeMinutes: 540, quietHours: { startMinute: 1320, endMinute: 420 } };
    expect(isResurfaceSlotDue(prefs, null, quietNow, 0)).toBe(false);
    // 08:00 UTC is after quiet start-of-day slot (09:00 not reached, but
    // yesterday's slot becomes due after quiet ends at 07:00).
    const afterQuiet = Date.UTC(2025, 5, 15, 8, 0);
    expect(isResurfaceSlotDue(prefs, null, afterQuiet, 0)).toBe(true);
  });

  it('push payload carries no item text, titles or ids', () => {
    const payload = buildResurfacePushPayload();
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('winter light');
    expect(serialized).not.toContain('item-1');
    expect(payload.data).toEqual({ type: 'resurface' });
  });
});