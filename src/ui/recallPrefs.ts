/**
 * Local-only preferences for Recall search and "From your margins"
 * resurfacing. Everything lives in this browser profile (localStorage,
 * with an in-memory fallback when storage is unavailable/private-mode);
 * nothing is synced or sent anywhere.
 *
 * Resurfacing defaults OFF. These are quiet in-app moments: opening
 * Marge shows due passages when the reader asks. No background push is
 * claimed here — `buildResurfacePushPayload` (core) is deliberately
 * generic and text-free for a future scheduling layer.
 */

import {
  RESURFACE_CONFIG,
  mergeResurfaceHistoryEntry,
  resolveResurfacePreferences,
  type ResurfaceHistoryEntry,
  type ResurfacePreferences,
  type ResurfaceRunRecord,
} from '../core/recall/resurface';

export const RECALL_SMART_PREFS_KEY = 'marge:recall:smart:v1';
export const RESURFACE_PREFS_KEY = 'marge:resurface:v1';
export const SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

export interface KeyValueStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const memoryFallback = new Map<string, string>();

export function defaultStorage(): KeyValueStorageLike {
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    if (storage) {
      const probeKey = 'marge:storage-probe';
      storage.setItem(probeKey, '1');
      storage.removeItem(probeKey);
      return storage;
    }
  } catch {
    // Private mode / unavailable: fall through to memory.
  }
  return {
    getItem: (key) => memoryFallback.get(key) ?? null,
    setItem: (key, value) => {
      memoryFallback.set(key, value);
    },
    removeItem: (key) => {
      memoryFallback.delete(key);
    },
  };
}

function readJson(storage: KeyValueStorageLike, key: string): Record<string, unknown> | null {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function writeJson(storage: KeyValueStorageLike, key: string, value: unknown): boolean {
  try {
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Smart-search consent

export interface SmartSearchPrefs {
  /** Reader explicitly consented to the on-device model download + index build. */
  enabled: boolean;
  consentedAt?: number;
}

export const DEFAULT_SMART_SEARCH_PREFS: SmartSearchPrefs = Object.freeze({ enabled: false });

export function loadSmartSearchPrefs(
  storage: KeyValueStorageLike = defaultStorage()
): SmartSearchPrefs {
  const raw = readJson(storage, RECALL_SMART_PREFS_KEY);
  if (!raw || raw.enabled !== true) return { ...DEFAULT_SMART_SEARCH_PREFS };
  const consentedAt =
    typeof raw.consentedAt === 'number' && Number.isFinite(raw.consentedAt)
      ? raw.consentedAt
      : undefined;
  return { enabled: true, ...(consentedAt !== undefined ? { consentedAt } : {}) };
}

export function saveSmartSearchPrefs(
  prefs: SmartSearchPrefs,
  storage: KeyValueStorageLike = defaultStorage()
): boolean {
  return writeJson(storage, RECALL_SMART_PREFS_KEY, prefs);
}

// ---------------------------------------------------------------------------
// Resurface preferences, history, seed, last run

export interface ResurfaceUiState {
  prefs: ResurfacePreferences;
  history: ResurfaceHistoryEntry[];
  /** Per-install selection seed; persisted so a slot draws consistently. */
  seed: number;
  lastRun: ResurfaceRunRecord | null;
}

export const DEFAULT_RESURFACE_PREFS: ResurfacePreferences = Object.freeze({
  enabled: false,
  cadence: 'daily',
  slotTimeMinutes: RESURFACE_CONFIG.defaultSlotTimeMinutes,
  weekday: RESURFACE_CONFIG.defaultWeekday,
  quietHours: null,
  includeCompanion: false,
});

function sanitizeSeed(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) >>> 0 : undefined;
}

export function generateResurfaceSeed(): number {
  try {
    const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
    if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
      const bytes = new Uint32Array(1);
      cryptoObj.getRandomValues(bytes);
      return bytes[0] >>> 0;
    }
  } catch {
    // Fall through.
  }
  return (Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0;
}

function sanitizeHistory(value: unknown): ResurfaceHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  const byId = new Map<string, ResurfaceHistoryEntry>();
  for (const row of value as unknown[]) {
    if (row === null || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    if (typeof record.itemId !== 'string' || record.itemId === '') continue;
    const entry: ResurfaceHistoryEntry = { itemId: record.itemId };
    for (const field of ['lastSeenAt', 'dismissedAt', 'snoozedUntil', 'seenCount'] as const) {
      const v = record[field];
      if (typeof v === 'number' && Number.isFinite(v)) entry[field] = v;
    }
    const current = byId.get(entry.itemId);
    byId.set(entry.itemId, current ? mergeResurfaceHistoryEntry(current, entry) : entry);
  }
  return [...byId.values()].sort((a, b) => (a.itemId < b.itemId ? -1 : 1));
}

function sanitizePrefs(value: Record<string, unknown> | null): ResurfacePreferences {
  if (!value) return { quietHours: null, ...DEFAULT_RESURFACE_PREFS };
  const quietRaw = value.quietHours;
  let quietHours: ResurfacePreferences['quietHours'] = null;
  if (quietRaw !== null && typeof quietRaw === 'object') {
    const q = quietRaw as Record<string, unknown>;
    const startMinute = typeof q.startMinute === 'number' ? q.startMinute : undefined;
    const endMinute = typeof q.endMinute === 'number' ? q.endMinute : undefined;
    if (startMinute !== undefined && endMinute !== undefined) {
      quietHours = { startMinute, endMinute };
    }
  }
  const prefs: ResurfacePreferences = {
    enabled: value.enabled === true,
    cadence: value.cadence === 'weekly' ? 'weekly' : 'daily',
    quietHours,
    includeCompanion: value.includeCompanion === true,
    ...(typeof value.slotTimeMinutes === 'number' ? { slotTimeMinutes: value.slotTimeMinutes } : {}),
    ...(typeof value.weekday === 'number' ? { weekday: value.weekday } : {}),
    ...(typeof value.cooldownMs === 'number' ? { cooldownMs: value.cooldownMs } : {}),
  };
  // Normalize through core so stored values can never be out of range.
  const resolved = resolveResurfacePreferences(prefs);
  return { ...prefs, ...resolved, quietHours: resolved.quietHours };
}

export function defaultResurfaceState(seed: number = generateResurfaceSeed()): ResurfaceUiState {
  return {
    prefs: { quietHours: null, ...DEFAULT_RESURFACE_PREFS },
    history: [],
    seed,
    lastRun: null,
  };
}

export function loadResurfaceState(
  storage: KeyValueStorageLike = defaultStorage()
): ResurfaceUiState {
  const raw = readJson(storage, RESURFACE_PREFS_KEY);
  if (!raw) return defaultResurfaceState();
  const seed = sanitizeSeed(raw.seed) ?? generateResurfaceSeed();
  const lastRunRaw = raw.lastRun;
  let lastRun: ResurfaceRunRecord | null = null;
  if (
    lastRunRaw !== null &&
    typeof lastRunRaw === 'object' &&
    typeof (lastRunRaw as Record<string, unknown>).slotId === 'string' &&
    typeof (lastRunRaw as Record<string, unknown>).runAtMs === 'number'
  ) {
    const record = lastRunRaw as Record<string, unknown>;
    lastRun = {
      slotId: record.slotId as string,
      runAtMs: record.runAtMs as number,
    };
  }
  return {
    prefs: sanitizePrefs(isRecord(raw.prefs) ? (raw.prefs as Record<string, unknown>) : null),
    history: sanitizeHistory(raw.history),
    seed,
    lastRun,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function saveResurfaceState(
  state: ResurfaceUiState,
  storage: KeyValueStorageLike = defaultStorage()
): boolean {
  return writeJson(storage, RESURFACE_PREFS_KEY, state);
}

// ---------------------------------------------------------------------------
// History actions (pure)

export type ResurfaceAction = 'seen' | 'dismiss' | 'snooze';

export function applyResurfaceAction(
  history: readonly ResurfaceHistoryEntry[],
  itemId: string,
  action: ResurfaceAction,
  now: number
): ResurfaceHistoryEntry[] {
  const existing = history.find((e) => e.itemId === itemId);
  const next: ResurfaceHistoryEntry = { itemId };
  if (action === 'seen') {
    next.lastSeenAt = now;
    next.seenCount = (existing?.seenCount ?? 0) + 1;
    if (existing?.dismissedAt !== undefined) next.dismissedAt = existing.dismissedAt;
  } else if (action === 'dismiss') {
    next.dismissedAt = existing?.dismissedAt ?? now;
    if (existing?.lastSeenAt !== undefined) next.lastSeenAt = existing.lastSeenAt;
    if (existing?.seenCount !== undefined) next.seenCount = existing.seenCount;
  } else {
    next.snoozedUntil = now + SNOOZE_MS;
    if (existing?.lastSeenAt !== undefined) next.lastSeenAt = existing.lastSeenAt;
    if (existing?.seenCount !== undefined) next.seenCount = existing.seenCount;
    if (existing?.dismissedAt !== undefined) next.dismissedAt = existing.dismissedAt;
  }
  const merged = existing ? mergeResurfaceHistoryEntry(existing, next) : next;
  // A fresh "seen" clears an expired snooze so the entry does not carry a
  // stale snooze into merge maxima on later writes.
  if (action === 'seen' && (merged.snoozedUntil ?? 0) <= now) {
    delete merged.snoozedUntil;
  }
  const rest = history.filter((e) => e.itemId !== itemId);
  return [...rest, merged].sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
}

/** Minutes east of UTC for a Date (the sign core civil helpers expect). */
export function utcOffsetMinutesOf(date: Date): number {
  return -date.getTimezoneOffset();
}

export function minutesToTimeInput(minutes: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.floor(minutes)));
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`;
}

export function timeInputToMinutes(value: string): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined;
  return hour * 60 + minute;
}

export const RESURFACE_WEEKDAYS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: 'Sunday' },
  { value: 1, label: 'Monday' },
  { value: 2, label: 'Tuesday' },
  { value: 3, label: 'Wednesday' },
  { value: 4, label: 'Thursday' },
  { value: 5, label: 'Friday' },
  { value: 6, label: 'Saturday' },
];